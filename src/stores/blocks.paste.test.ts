import { describe, test, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import type { BlockClipPayload } from '../types/block'

// Mock WASM client（pasteBlocks 会 flushSave + setFieldValue，需完整 mock）
const {
  mockInitCoreClient,
  mockSaveBlockTree,
  mockSetProperty,
  mockGetProperties,
  mockCloneQueryViewNamespace,
} = vi.hoisted(() => ({
  mockInitCoreClient: vi.fn(),
  mockSaveBlockTree: vi.fn(),
  mockSetProperty: vi.fn(),
  mockGetProperties: vi.fn(),
  mockCloneQueryViewNamespace: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../services/query-view-namespace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/query-view-namespace')>()
  return { ...actual, cloneQueryViewNamespace: mockCloneQueryViewNamespace }
})

vi.mock('../wasm/client', () => ({
  initCoreClient: mockInitCoreClient,
  getCoreClient: vi.fn(),
  isTauriEnvironment: vi.fn(() => false),
}))

function payload(content: string, children: BlockClipPayload[] = [], extra: Partial<BlockClipPayload> = {}): BlockClipPayload {
  return { content, type: 'text', format: null, properties: null, children, ...extra }
}

describe('pasteBlocks（ADR-0025 D6/D7/D8/D11）', () => {
  let useBlockStore: typeof import('./blocks').useBlockStore

  beforeEach(async () => {
    vi.resetModules()
    setActivePinia(createPinia())
    vi.clearAllMocks()

    const mockClient = {
      saveBlockTree: mockSaveBlockTree,
      setFieldValue: mockSetProperty,
      getFieldValues: mockGetProperties,
      getPageWithBlocks: vi.fn().mockResolvedValue(null),
      getBlocksByPage: vi.fn().mockResolvedValue([]),
      getPage: vi.fn(),
    }

    mockSaveBlockTree.mockImplementation(async (updates: Array<{ id: string; content: string }>) => [
      { id: updates[0].id, block: { id: updates[0].id, content: updates[0].content }, render_segments: [] },
    ])
    mockSetProperty.mockImplementation(async (blockId: string, key: string, value: string, type: string) => ({
      id: `fv-${blockId}-${key}`,
      block_id: blockId,
      field_definition_id: `fd-${key}`,
      key,
      value_json: String(value),
      value_type: type,
      seq: 0,
      created_at: 0,
      updated_at: 0,
      version: 0,
      deleted_at: null,
    }))
    mockGetProperties.mockResolvedValue([])

    mockInitCoreClient.mockResolvedValue(mockClient)

    useBlockStore = (await import('./blocks')).useBlockStore
  })

  test('单块粘贴在锚点之后，id 重生成、内容/类型保真', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const a = await store.createBlock({ pageId, content: 'A' })
    const b = await store.createBlock({ pageId, content: 'B' })

    const created = await store.pasteBlocks(
      [payload('粘贴内容', [], { type: 'code' })],
      { pageId, anchorBlockId: b.id },
    )

    expect(created).toHaveLength(1)
    expect(created[0].id).not.toBe(b.id)
    expect(created[0].content).toBe('粘贴内容')
    expect(created[0].type).toBe('code')
    expect(created[0].parentId).toBe(b.parentId)
    // 插在 B 之后、且在 B 的后继之前
    expect(created[0].pos).toBeGreaterThan(b.pos)
    expect(a.pos).toBeLessThan(created[0].pos)
    // 落库被 flush（FK 前置条件）
    expect(mockSaveBlockTree).toHaveBeenCalled()
  })

  test('子树粘贴还原层级，format 保留，properties 逐条重建', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const anchor = await store.createBlock({ pageId, content: '锚点' })

    const created = await store.pasteBlocks(
      [
        payload('父块', [payload('子块')], {
          format: { type: 'heading', level: 2 },
          properties: { status: { value: 'Todo', type: 'string' }, priority: { value: 'high', type: 'string' } },
        }),
      ],
      { pageId, anchorBlockId: anchor.id },
    )

    expect(created).toHaveLength(2)
    const [parent, child] = created
    expect(child.parentId).toBe(parent.id)
    expect(parent.format).toEqual({ type: 'heading', level: 2 })
    expect(mockSetProperty).toHaveBeenCalledWith(parent.id, 'status', 'Todo', 'string')
    expect(mockSetProperty).toHaveBeenCalledWith(parent.id, 'priority', 'high', 'string')
  })

  test('无锚点时追加到 fallbackParentId 末尾', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const existing = await store.createBlock({ pageId, content: '已有', parentId: 'root-x' })

    const created = await store.pasteBlocks(
      [payload('新块1'), payload('新块2')],
      { pageId, fallbackParentId: 'root-x' },
    )

    expect(created).toHaveLength(2)
    expect(created.every(b => b.parentId === 'root-x')).toBe(true)
    expect(created[0].pos).toBeGreaterThan(existing.pos)
    expect(created[1].pos).toBeGreaterThan(created[0].pos)
  })

  test('多个顶层根按源顺序依次插入锚点后（sibling 组）', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const anchor = await store.createBlock({ pageId, content: '锚' })
    const c = await store.createBlock({ pageId, content: 'C' })

    const created = await store.pasteBlocks(
      [payload('根1'), payload('根2')],
      { pageId, anchorBlockId: anchor.id },
    )

    expect(created).toHaveLength(2)
    // 均插在锚点与 C 之间
    expect(created[0].pos).toBeGreaterThan(anchor.pos)
    expect(created[1].pos).toBeGreaterThan(created[0].pos)
    expect(created.every(b => b.pos < c.pos)).toBe(true)
    expect(created.every(b => b.parentId === anchor.parentId)).toBe(true)
  })

  test('子树内部自引用重映射到新 id，外部引用保持原样（D6）', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const anchor = await store.createBlock({ pageId, content: '锚' })

    const forest: BlockClipPayload[] = [{
      id: 'o1',
      content: '引用 o1 和 o2 与 ext-999',
      type: 'text',
      format: null,
      properties: null,
      children: [{ id: 'o2', content: '目标块', type: 'text', format: null, properties: null, children: [] }],
    }]

    const created = await store.pasteBlocks(forest, { pageId, anchorBlockId: anchor.id })

    const [parent, child] = created
    // 'o1'（自身旧 id）与 'o2'（子块旧 id）都被重映射
    expect(parent.content).toContain(child.id)
    expect(parent.content).not.toMatch(/\bo1\b/)
    expect(parent.content).not.toMatch(/\bo2\b/)
    // 外部引用不动
    expect(parent.content).toContain('ext-999')
    expect(parent.content).toContain('引用')
    expect(parent.content).toContain('与')
  })

  test('空森林直接返回空数组', async () => {
    const store = useBlockStore()
    const created = await store.pasteBlocks([], { pageId: 'page-1' })
    expect(created).toEqual([])
  })

  test('同一锚点反复粘贴触发 gap 耗尽后，新块仍紧邻锚点（不漂到块栈中部）', async () => {
    const store = useBlockStore()
    const pageId = 'page-gap-paste'

    // 锚点前必须存在更小的 pos：重编号按「全局（跨页）pos 排序后索引」重排，
    // 锚点不在全局首位时其新 pos 才会偏离旧值，陈旧快照才会真的算错。
    await store.createBlock({ pageId, content: 'pre1', pos: 100 })
    await store.createBlock({ pageId, content: 'pre2', pos: 500 })
    const anchor = await store.createBlock({ pageId, content: 'anchor', pos: 1000 })
    const tail = await store.createBlock({ pageId, content: 'tail', pos: 2000 })

    const trace: string[] = []
    // 反复粘贴到同一锚点后：pos 不断向 tail 逼近，必然触发 gap 耗尽 + 重编号恢复
    for (let i = 0; i < 14; i++) {
      const created = await store.pasteBlocks([payload(`pasted-${i}`)], {
        pageId,
        anchorBlockId: anchor.id,
      })
      expect(created).toHaveLength(1)

      const siblings = store.blocks
        .filter(b => b.pageId === pageId && b.parentId === null)
        .sort((a, b) => a.pos - b.pos)
      const anchorIdx = siblings.findIndex(b => b.id === anchor.id)
      const newIdx = siblings.findIndex(b => b.id === created[0].id)
      trace.push(`#${i + 1} pos=${created[0].pos} 落点=${newIdx} 期望=${anchorIdx + 1}`)

      expect(newIdx, `第 ${i + 1} 次粘贴落点错位\n${trace.join('\n')}`).toBe(anchorIdx + 1)
      expect(created[0].pos).toBeGreaterThan(anchor.pos)
      expect(created[0].pos).toBeLessThan(tail.pos)
    }
  })
})

describe('pasteBlocks — 查询块命名视图随行（copy 换 id）', () => {
  let useBlockStore: typeof import('./blocks').useBlockStore

  beforeEach(async () => {
    vi.resetModules()
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mockCloneQueryViewNamespace.mockResolvedValue(undefined)
    mockInitCoreClient.mockResolvedValue({
      saveBlockTree: mockSaveBlockTree,
      setFieldValue: mockSetProperty,
      getFieldValues: mockGetProperties,
      getPageWithBlocks: vi.fn().mockResolvedValue(null),
      getBlocksByPage: vi.fn().mockResolvedValue([]),
    })
    mockSaveBlockTree.mockImplementation(async (updates: Array<{ id: string; content: string }>) => [
      { id: updates[0].id, block: { id: updates[0].id, content: updates[0].content }, render_segments: [] },
    ])
    useBlockStore = (await import('./blocks')).useBlockStore
  })

  test('query 块副本把源命名空间克隆到新 id', async () => {
    const store = useBlockStore()
    const created = await store.pasteBlocks(
      [payload('', [], { id: 'old-query-id', type: 'query' })],
      { pageId: 'page-1' },
    )

    expect(created).toHaveLength(1)
    expect(created[0].id).not.toBe('old-query-id')
    expect(mockCloneQueryViewNamespace).toHaveBeenCalledWith('old-query-id', created[0].id)
  })

  test('非 query 块不触发克隆', async () => {
    const store = useBlockStore()
    await store.pasteBlocks(
      [payload('文本', [], { id: 'old-text-id', type: 'text' })],
      { pageId: 'page-1' },
    )

    expect(mockCloneQueryViewNamespace).not.toHaveBeenCalled()
  })
})

describe('resolveClipRefs — v3 引用载荷回库取块', () => {
  let useBlockStore: typeof import('./blocks').useBlockStore
  let mockClient: { getPageWithBlocks: ReturnType<typeof vi.fn>; getBlocksByPage: ReturnType<typeof vi.fn> }

  function refs(ids: string[], fromPageId: string | null = 'page-1') {
    return { version: 3 as const, kind: 'block-refs' as const, op: 'copy' as const, fromPageId, ids }
  }

  beforeEach(async () => {
    vi.resetModules()
    setActivePinia(createPinia())
    vi.clearAllMocks()

    mockClient = {
      getPageWithBlocks: vi.fn().mockResolvedValue(null),
      getBlocksByPage: vi.fn().mockResolvedValue([]),
    }
    mockInitCoreClient.mockResolvedValue({
      saveBlockTree: mockSaveBlockTree,
      setFieldValue: mockSetProperty,
      getFieldValues: mockGetProperties,
      getPageWithBlocks: mockClient.getPageWithBlocks,
      getBlocksByPage: mockClient.getBlocksByPage,
      getBlock: vi.fn(),
    })
    mockSaveBlockTree.mockImplementation(async (updates: Array<{ id: string; content: string }>) => [
      { id: updates[0].id, block: { id: updates[0].id, content: updates[0].content }, render_segments: [] },
    ])
    mockGetProperties.mockResolvedValue([])

    useBlockStore = (await import('./blocks')).useBlockStore
  })

  test('按 id 取块并按 parentId 重建层级：父不在列表里时子就是根', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'
    const parent = await store.createBlock({ pageId, content: '父' })
    const child1 = await store.createBlock({ pageId, content: '子一', parentId: parent.id })
    const child2 = await store.createBlock({ pageId, content: '子二', parentId: parent.id })

    // 只选两个子块（父不在选区）→ 各自成根，顺序沿用载荷
    const forest = await store.resolveClipRefs(refs([child2.id, child1.id]))

    expect(forest.map(b => b.content)).toEqual(['子二', '子一'])
    expect(forest.every(b => b.children.length === 0)).toBe(true)
  })

  test('选了父就带整棵子树（D10）：子不必在 ids 里', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'
    const parent = await store.createBlock({ pageId, content: '父' })
    await store.createBlock({ pageId, content: '子', parentId: parent.id })

    const forest = await store.resolveClipRefs(refs([parent.id]))

    expect(forest).toHaveLength(1)
    expect(forest[0]!.content).toBe('父')
    expect(forest[0]!.children.map(c => c.content)).toEqual(['子'])
    expect(forest[0]!.id).toBe(parent.id)
  })

  test('父子都在 ids 里时子不重复成根', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'
    const parent = await store.createBlock({ pageId, content: '父' })
    const child = await store.createBlock({ pageId, content: '子', parentId: parent.id })

    const forest = await store.resolveClipRefs(refs([parent.id, child.id]))

    expect(forest).toHaveLength(1)
    expect(forest[0]!.id).toBe(parent.id)
    expect(forest[0]!.children).toHaveLength(1)
  })

  test('源块已删/取不到 → 空数组（调用方提示，不粘残缺子树）', async () => {
    const store = useBlockStore()

    const forest = await store.resolveClipRefs(refs(['ghost-1', 'ghost-2']))

    expect(forest).toEqual([])
  })

  test('混合载荷（文本选区复制）：片段与整块引用按 items 顺序交织，引用回库取', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'
    const table = await store.createBlock({ pageId, content: '', type: 'table', format: { table: { rows: [['h']], header: true } } })
    const child = await store.createBlock({ pageId, content: '表下子块', parentId: table.id })
    const fragment = { content: '片段', type: 'text', format: {}, properties: null, children: [] }

    const forest = await store.resolveClipRefs({
      ...refs([table.id, child.id]),
      items: [fragment, table.id, fragment],
    })

    expect(forest.map(n => n.content)).toEqual(['片段', '', '片段'])
    expect(forest[0]).toBe(fragment)
    expect(forest[1]!.id).toBe(table.id)
    expect(forest[1]!.type).toBe('table')
    // 选父带整棵子树（D10）：子块的 id 出现在 items 里也不再单独成根
    expect(forest[1]!.children.map(c => c.content)).toEqual(['表下子块'])
    expect(forest).toHaveLength(3)
  })

  test('混合载荷：引用的源块已不在 → 该单元跳过，其余片段照常', async () => {
    const store = useBlockStore()
    const fragment = { content: '片段', type: 'text', format: {}, properties: null, children: [] }

    const forest = await store.resolveClipRefs({
      ...refs(['ghost-1', 'ghost-2']),
      items: [fragment, 'ghost-1', fragment],
    })

    // 所有引用都取不到 → 整份不粘（与纯引用载荷同口径，调用方提示）
    expect(forest).toEqual([])
  })

  test('属性取自 fieldValue store 的实时缓存', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'
    const block = await store.createBlock({ pageId, content: '带字段值' })
    const { useFieldValueStore } = await import('./fieldValue')
    useFieldValueStore().fieldValuesByBlock.set(block.id, [{
      id: 'p1', block_id: block.id, field_definition_id: 'fd-status', key: 'status',
      value_json: 'Todo', value_type: 'string', seq: 0,
      created_at: 0, updated_at: 0, version: 0, deleted_at: null,
    }])

    const forest = await store.resolveClipRefs(refs([block.id]))

    expect(forest[0]!.properties).toEqual({ status: { value: 'Todo', type: 'string' } })
  })
})
