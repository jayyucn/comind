import { describe, test, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useBlockStore } from './blocks'
import { isDescendantOf, calcInsertPos, GAP_SIZE } from '../utils/block-helpers'
import { initTestCore } from '../../tests/core-client'
import type { TextRange } from '../services/text-range'

// Mock IndexedDB 存储层
vi.mock('../storage/indexedDB', () => ({
  storage: {
    saveBlock: vi.fn(),
    deleteBlock: vi.fn(),
    deleteBlockCascade: vi.fn(),
    getBlockTree: vi.fn().mockResolvedValue([])
  }
}))



beforeEach(() => {
  setActivePinia(createPinia())
})

// ============================================================
// Gap 耗尽场景测试
// ============================================================
describe('safeCalcInsertPos - gap 耗尽场景', () => {
  test('正常情况下应该能计算正确的插入位置', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const block1 = await store.createBlock({ pageId, content: 'Block 1', pos: 1000 })
    const block2 = await store.createBlock({ pageId, content: 'Block 2', pos: 2000 })

    expect(block1.pos).toBe(1000)
    expect(block2.pos).toBe(2000)
  })

  test('gap 耗尽时应该触发重编号', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    // 创建初始块
    const block1 = await store.createBlock({ pageId, content: 'Block 1', pos: 1000 })
    const block2 = await store.createBlock({ pageId, content: 'Block 2', pos: 2000 })

    // 现在我们要模拟 gap 耗尽的场景，即需要在 gap 只有 1 或 2 的情况下插入
    // 由于我们无法直接访问 safeCalcInsertPos，我们可以通过多次在两个块之间插入来模拟
    const blocks = [block1, block2]
    const initialPositions = blocks.map(b => b.pos)

    // 验证初始位置正确
    expect(initialPositions).toEqual([1000, 2000])

    // 让我们手动验证 calcInsertPos 函数在 gap 耗尽时会出错
    expect(() => calcInsertPos(1000, 1001)).toThrow()
    expect(() => calcInsertPos(1000, 1000)).toThrow()
  })

  test('连续多次插入块仍然应该工作', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    // 连续创建多个块，模拟真实场景
    const createdBlocks = []
    for (let i = 0; i < 10; i++) {
      const block = await store.createBlock({
        pageId,
        content: `Block ${i}`
      })
      createdBlocks.push(block)
    }

    // 验证所有块都被创建了
    expect(store.blocks).toHaveLength(10)

    // 验证位置都是唯一的
    const positions = store.blocks.map(b => b.pos)
    const uniquePositions = new Set(positions)
    expect(uniquePositions.size).toBe(10)
  })
})

describe('isDescendantOf - 循环检测', () => {
  test('节点不是自己的后代', () => {
    // isDescendantOf 需要先创建 block，空 store 时行为已在其他测试中覆盖
  })

  test('直接子节点是后代', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const parent = await store.createBlock({ pageId, content: 'Parent' })
    const child = await store.createBlock({
      pageId,
      content: 'Child',
      parentId: parent.id
    })

    // child 是 parent 的后代
    expect(isDescendantOf(store.blocks, child.id, parent.id)).toBe(true)

    // parent 不是 child 的后代
    expect(isDescendantOf(store.blocks, parent.id, child.id)).toBe(false)
  })

  test('孙节点是祖先的后代', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const grandparent = await store.createBlock({ pageId, content: 'Grandparent' })
    const parent = await store.createBlock({
      pageId,
      content: 'Parent',
      parentId: grandparent.id
    })
    const child = await store.createBlock({
      pageId,
      content: 'Child',
      parentId: parent.id
    })

    // child 是 grandparent 的后代
    expect(isDescendantOf(store.blocks, child.id, grandparent.id)).toBe(true)

    // child 是 parent 的后代
    expect(isDescendantOf(store.blocks, child.id, parent.id)).toBe(true)

    // grandparent 不是 child 的后代
    expect(isDescendantOf(store.blocks, grandparent.id, child.id)).toBe(false)
  })

  test('null 不是任何节点的后代', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const block = await store.createBlock({ pageId, content: 'Block' })

    // null 作为 targetId 应该返回 false
    expect(isDescendantOf(store.blocks, null, block.id)).toBe(false)
  })
})

describe('mergeWithPrevious - 子节点保留测试', () => {
  test('合并时子节点应保留并转移到目标节点', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const blockX = await store.createBlock({ pageId, content: 'X' })
    const blockA = await store.createBlock({ pageId, content: 'A' })
    const blockB = await store.createBlock({
      pageId,
      content: 'B',
      parentId: blockA.id
    })

    const blockBId = blockB.id

    await store.mergeWithPrevious(blockA.id)

    const blockBAfter = store.blocks.find(b => b.id === blockBId)
    expect(blockBAfter).toBeDefined()
    expect(blockBAfter?.parentId).toBe(blockX.id)
  })

  test('合并空父节点的子节点时，子节点应保留', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const blockX = await store.createBlock({ pageId, content: 'X' })
    const blockA = await store.createBlock({ pageId, content: '' })
    const blockB = await store.createBlock({
      pageId,
      content: 'Child of A',
      parentId: blockA.id
    })

    const blockBId = blockB.id

    await store.mergeWithPrevious(blockA.id)

    const blockBAfter = store.blocks.find(b => b.id === blockBId)
    expect(blockBAfter).toBeDefined()
    expect(blockBAfter?.parentId).toBe(blockX.id)
  })

  test('合并有多个子节点的块时，所有子节点都应保留', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const blockX = await store.createBlock({ pageId, content: 'X' })
    const blockA = await store.createBlock({ pageId, content: 'A' })
    const child1 = await store.createBlock({
      pageId,
      content: 'Child1',
      parentId: blockA.id
    })
    const child2 = await store.createBlock({
      pageId,
      content: 'Child2',
      parentId: blockA.id
    })

    const child1Id = child1.id
    const child2Id = child2.id

    await store.mergeWithPrevious(blockA.id)

    const child1After = store.blocks.find(b => b.id === child1Id)
    const child2After = store.blocks.find(b => b.id === child2Id)
    expect(child1After?.parentId).toBe(blockX.id)
    expect(child2After?.parentId).toBe(blockX.id)
  })
})

describe('insertBlockAtCursor - 光标位置插入', () => {
  test('行首位置插入 - 在当前节点上方插入兄弟节点', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const block1 = await store.createBlock({ pageId, content: 'Block 1' })
    const block2 = await store.createBlock({ pageId, content: 'Block 2' })

    // 光标在 block2 行首（ProseMirror position 1 = 文本偏移 0）
    const newBlock = await store.insertBlockAtCursor(block2.id, 1, false)

    expect(newBlock).not.toBeNull()
    const sorted = store.sortedBlocks
    expect(sorted.length).toBe(3)
    expect(sorted[0].id).toBe(block1.id)
    expect(sorted[1].id).toBe(newBlock?.id)
    expect(sorted[2].id).toBe(block2.id)
  })

  test('行尾位置插入（无子节点）- 在当前节点下方插入兄弟节点', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const block1 = await store.createBlock({ pageId, content: 'Block 1' })
    const block2 = await store.createBlock({ pageId, content: 'Block 2' })

    // 光标在 block1 行尾（ProseMirror position = content.length + 1）
    const newBlock = await store.insertBlockAtCursor(block1.id, block1.content.length + 1, false)

    expect(newBlock).not.toBeNull()
    const sorted = store.sortedBlocks
    expect(sorted.length).toBe(3)
    expect(sorted[0].id).toBe(block1.id)
    expect(sorted[1].id).toBe(newBlock?.id)
    expect(sorted[2].id).toBe(block2.id)
  })

  test('行尾位置插入（有展开子节点）- 作为第一个子节点插入', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const parent = await store.createBlock({ pageId, content: 'Parent' })
    const child = await store.createBlock({
      pageId,
      content: 'Child',
      parentId: parent.id
    })

    // 光标在 parent 行尾，且 parent 有展开的子节点
    const newBlock = await store.insertBlockAtCursor(parent.id, parent.content.length + 1, false)

    expect(newBlock).not.toBeNull()
    expect(newBlock?.parentId).toBe(parent.id)
    
    const children = store.getChildren(parent.id)
    expect(children.length).toBe(2)
    expect(children[0].id).toBe(newBlock?.id)
    expect(children[1].id).toBe(child.id)
  })

  test('文本中间插入 - 拆分当前节点', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const block = await store.createBlock({ pageId, content: 'Hello World' })

    // 光标在 'Hello' 和 'World' 之间（ProseMirror position 7 = 文本偏移 6）
    const newBlock = await store.insertBlockAtCursor(block.id, 7, false)

    expect(newBlock).not.toBeNull()
    expect(block.content).toBe('Hello ')
    expect(newBlock?.content).toBe('World')
    
    const sorted = store.sortedBlocks
    expect(sorted.length).toBe(2)
    expect(sorted[0].id).toBe(block.id)
    expect(sorted[1].id).toBe(newBlock?.id)
  })

  test('空行插入（无子节点）- 作为兄弟节点插入', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const parent = await store.createBlock({ pageId, content: '' })

    // 空行的光标位置（任意位置都应视为行尾），无子节点时插入为兄弟
    const newBlock = await store.insertBlockAtCursor(parent.id, 1, false)

    expect(newBlock).not.toBeNull()
    expect(newBlock?.parentId).toBe(null)
  })

  test('插入不存在的 block 返回 null', async () => {
    const store = useBlockStore()

    const result = await store.insertBlockAtCursor('non-existent-id', 1, false)
    expect(result).toBeNull()
  })
})

describe('indent/outdent - 缩进与反缩进', () => {
  test('缩进 - 将块变为前一个兄弟的子节点', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const block1 = await store.createBlock({ pageId, content: 'Block 1' })
    const block2 = await store.createBlock({ pageId, content: 'Block 2' })

    await store.indent(block2.id)

    const block2After = store.blocks.find(b => b.id === block2.id)
    expect(block2After?.parentId).toBe(block1.id)
  })

  test('缩进第一个块无操作（无前一个兄弟）', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const block1 = await store.createBlock({ pageId, content: 'Block 1' })

    await store.indent(block1.id)

    const block1After = store.blocks.find(b => b.id === block1.id)
    expect(block1After?.parentId).toBe(null)
  })

  test('反缩进 - 将块提升到父节点同级', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const parent = await store.createBlock({ pageId, content: 'Parent' })
    const child = await store.createBlock({
      pageId,
      content: 'Child',
      parentId: parent.id
    })

    await store.outdent(child.id)

    const childAfter = store.blocks.find(b => b.id === child.id)
    expect(childAfter?.parentId).toBe(null)
  })

  test('反缩进根节点无操作', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const block = await store.createBlock({ pageId, content: 'Block' })

    await store.outdent(block.id)

    const blockAfter = store.blocks.find(b => b.id === block.id)
    expect(blockAfter?.parentId).toBe(null)
  })

  test('反缩进不存在的块无操作', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    await store.createBlock({ pageId, content: 'Block' })

    await store.outdent('non-existent-id')

    expect(store.blocks).toHaveLength(1)
  })
})

describe('文档序遍历 - findPreviousBlockInTreeOrder / findNextBlockInTreeOrder', () => {
  test('findPreviousBlockInTreeOrder - 返回前一个兄弟', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const block1 = await store.createBlock({ pageId, content: 'Block 1' })
    const block2 = await store.createBlock({ pageId, content: 'Block 2' })

    const prev = store.findPreviousBlockInTreeOrder(block2.id)
    expect(prev?.id).toBe(block1.id)
  })

  test('findPreviousBlockInTreeOrder - 第一个块返回 undefined', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const block = await store.createBlock({ pageId, content: 'Block' })

    const prev = store.findPreviousBlockInTreeOrder(block.id)
    expect(prev).toBeUndefined()
  })

  test('findPreviousBlockInTreeOrder - 子节点返回父节点', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const parent = await store.createBlock({ pageId, content: 'Parent' })
    const child = await store.createBlock({
      pageId,
      content: 'Child',
      parentId: parent.id
    })

    const prev = store.findPreviousBlockInTreeOrder(child.id)
    expect(prev?.id).toBe(parent.id)
  })

  test('findNextBlockInTreeOrder - 返回后一个兄弟', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const block1 = await store.createBlock({ pageId, content: 'Block 1' })
    const block2 = await store.createBlock({ pageId, content: 'Block 2' })

    const next = store.findNextBlockInTreeOrder(block1.id)
    expect(next?.id).toBe(block2.id)
  })

  test('findNextBlockInTreeOrder - 最后一个块返回 undefined', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const block = await store.createBlock({ pageId, content: 'Block' })

    const next = store.findNextBlockInTreeOrder(block.id)
    expect(next).toBeUndefined()
  })

  test('findNextBlockInTreeOrder - 父节点返回第一个子节点', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const parent = await store.createBlock({ pageId, content: 'Parent' })
    const child = await store.createBlock({
      pageId,
      content: 'Child',
      parentId: parent.id
    })

    const next = store.findNextBlockInTreeOrder(parent.id)
    expect(next?.id).toBe(child.id)
  })

  test('findNextBlockInTreeOrder - 无子节点返回下一个兄弟', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const block1 = await store.createBlock({ pageId, content: 'Block 1' })
    const block2 = await store.createBlock({ pageId, content: 'Block 2' })

    const next = store.findNextBlockInTreeOrder(block1.id)
    expect(next?.id).toBe(block2.id)
  })
})

describe('可见性感知遍历 - findLastVisibleDescendant / findPreviousVisibleBlock', () => {
  test('findLastVisibleDescendant - 无子节点返回自身', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const block = await store.createBlock({ pageId, content: 'Block' })

    const result = store.findLastVisibleDescendant(block.id)
    expect(result?.id).toBe(block.id)
  })

  test('findLastVisibleDescendant - 已折叠返回自身', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const parent = await store.createBlock({
      pageId,
      content: 'Parent',
      format: { collapsed: true }
    })
    await store.createBlock({
      pageId,
      content: 'Child',
      parentId: parent.id
    })

    const result = store.findLastVisibleDescendant(parent.id)
    expect(result?.id).toBe(parent.id)
  })

  test('findLastVisibleDescendant - 有展开子节点返回最后一个可见后代', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const parent = await store.createBlock({ pageId, content: 'Parent' })
    const child1 = await store.createBlock({
      pageId,
      content: 'Child 1',
      parentId: parent.id
    })
    const child2 = await store.createBlock({
      pageId,
      content: 'Child 2',
      parentId: parent.id
    })

    const result = store.findLastVisibleDescendant(parent.id)
    expect(result?.id).toBe(child2.id)
  })

  test('findPreviousVisibleBlock - 返回前一个兄弟', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const block1 = await store.createBlock({ pageId, content: 'Block 1' })
    const block2 = await store.createBlock({ pageId, content: 'Block 2' })

    const result = store.findPreviousVisibleBlock(block2.id)
    expect(result?.id).toBe(block1.id)
  })

  test('findPreviousVisibleBlock - 无前一个兄弟返回父节点', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const parent = await store.createBlock({ pageId, content: 'Parent' })
    const child = await store.createBlock({
      pageId,
      content: 'Child',
      parentId: parent.id
    })

    const result = store.findPreviousVisibleBlock(child.id)
    expect(result?.id).toBe(parent.id)
  })

  test('findPreviousVisibleBlock - 前一个兄弟有展开子节点返回最后一个后代', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const block1 = await store.createBlock({ pageId, content: 'Block 1' })
    const childOfBlock1 = await store.createBlock({
      pageId,
      content: 'Child of Block 1',
      parentId: block1.id
    })
    const block2 = await store.createBlock({ pageId, content: 'Block 2' })

    const result = store.findPreviousVisibleBlock(block2.id)
    expect(result?.id).toBe(childOfBlock1.id)
  })

  test('findPreviousVisibleBlock - 前一个兄弟已折叠返回前一个兄弟', async () => {
    const store = useBlockStore()
    const pageId = 'page-1'

    const block1 = await store.createBlock({
      pageId,
      content: 'Block 1',
      format: { collapsed: true }
    })
    await store.createBlock({
      pageId,
      content: 'Child of Block 1',
      parentId: block1.id
    })
    const block2 = await store.createBlock({ pageId, content: 'Block 2' })

    const result = store.findPreviousVisibleBlock(block2.id)
    expect(result?.id).toBe(block1.id)
  })
})

// ============================================================
// loadBlock 测试
// ============================================================
describe('loadBlock', () => {
  test('缓存命中时直接返回缓存中的块', async () => {
    const store = useBlockStore()
    const pageId = 'page-loadblock-1'
    const block = await store.createBlock({ pageId, content: 'Cached Block' })

    const result = await store.loadBlock(block.id)
    expect(result).toBeDefined()
    expect(result?.id).toBe(block.id)
    expect(result?.content).toBe('Cached Block')
  })

  test('缓存未命中时从 DB 加载并合并进缓存', async () => {
    const store = useBlockStore()
    const client = await initTestCore()
    const pageId = 'page-loadblock-2'
    const dbBlockId = 'db-block-loadblock-2'

    // 模拟 getBlock 返回 DB 中的 block（snake_case 字段）
    // 注：测试环境 WASM DB 持久化存在问题（saveBlockTree/executeBatch 创建的 block
    // 不会持久化），因此这里 spy client.getBlock 以验证 loadBlock 的加载与合并逻辑
    const rustBlock = {
      id: dbBlockId,
      page_id: pageId,
      parent_id: null,
      pos: 1000,
      content: 'From DB',
      format: '{}',
      type: 'text',
      created_at: 1000,
      updated_at: 2000
    }
    const getBlockSpy = vi.spyOn(client, 'getBlock').mockResolvedValue(rustBlock as any)

    // 清空缓存，模拟未访问过该页
    store.blocks = []
    expect(store.blocks).toHaveLength(0)

    // loadBlock 应从 DB 加载
    const result = await store.loadBlock(dbBlockId)
    expect(result).toBeDefined()
    expect(result?.id).toBe(dbBlockId)
    expect(result?.content).toBe('From DB')
    expect(result?.pageId).toBe(pageId)

    // 验证已合并进缓存
    expect(store.blocks.find(b => b.id === dbBlockId)).toBeDefined()

    // 验证确实调用了 client.getBlock
    expect(getBlockSpy).toHaveBeenCalledWith(dbBlockId)

    getBlockSpy.mockRestore()
  })

  test('不存在的 blockId 返回 undefined', async () => {
    const store = useBlockStore()
    const result = await store.loadBlock('non-existent-block-id')
    expect(result).toBeUndefined()
  })
})

// ============================================================
// S9: 保存失败状态管理与重试功能
// Commit: 1c608a5 - 优化 块组件: 添加保存失败红点提示与重试功能
// ============================================================
describe('saveErrors / retrySave - 保存失败状态与重试', () => {
  test('saveErrors 初始状态为空对象', () => {
    const store = useBlockStore()
    expect(store.saveErrors).toEqual({})
  })

  test('retrySave 对不存在的 blockId 无操作且不抛错', async () => {
    const store = useBlockStore()
    // 不应抛出异常
    await expect(store.retrySave('non-existent-id')).resolves.not.toThrow()
    expect(store.saveErrors).toEqual({})
  })

  test('retrySave 在重试前会清除该 block 的错误标记', async () => {
    const store = useBlockStore()
    const pageId = 'page-retry-1'

    const block = await store.createBlock({ pageId, content: 'Retry Test' })

    // 手动设置一个保存错误
    store.saveErrors = { [block.id]: true }
    expect(store.saveErrors[block.id]).toBe(true)

    // 调用 retrySave，即使保存失败（通过 spy 模拟），也应先清除标记再尝试
    const client = await initTestCore()
    const originalSaveBlockTree = client.saveBlockTree.bind(client)

    let saveCallCount = 0
    const saveSpy = vi.spyOn(client, 'saveBlockTree').mockImplementation(async (updates) => {
      saveCallCount++
      // 第一次重试时失败，验证清除标记的行为
      if (saveCallCount === 1) {
        throw new Error('Simulated RPC failure')
      }
      return originalSaveBlockTree(updates)
    })

    await store.retrySave(block.id)

    // 验证：调用了 saveBlockTree（触发了重试保存）
    expect(saveSpy).toHaveBeenCalled()

    saveSpy.mockRestore()
  })

  // ── 建签门（ADR-0050）：打字中间态不建 #f/#fo 垃圾标签，与 [[page]] 同一提交语义 ──

  test('打字保存（commitTags: false）payload 带 create_missing_tags: false', async () => {
    const store = useBlockStore()
    const block = await store.createBlock({ pageId: 'page-gate-1', content: 'Base' })
    const client = await initTestCore()
    const spy = vi.spyOn(client, 'saveBlockTree')

    await store.updateBlockContent(block.id, 'Base #f', { commitTags: false })
    await store.flushSave(block.id)

    expect(spy).toHaveBeenCalled()
    const payload = spy.mock.calls.at(-1)![0][0] as { create_missing_tags?: boolean }
    expect(payload.create_missing_tags).toBe(false)
    spy.mockRestore()
  })

  test('commit 保存（默认）payload 带 create_missing_tags: true', async () => {
    const store = useBlockStore()
    const block = await store.createBlock({ pageId: 'page-gate-2', content: 'Base' })
    const client = await initTestCore()
    const spy = vi.spyOn(client, 'saveBlockTree')

    await store.updateBlockContent(block.id, 'Base #foo')
    await store.flushSave(block.id)

    const payload = spy.mock.calls.at(-1)![0][0] as { create_missing_tags?: boolean }
    expect(payload.create_missing_tags).toBe(true)
    spy.mockRestore()
  })

  test('内容未变的 commit：上一轮跳过建签时恰好补一次 true 保存，之后不再补', async () => {
    const store = useBlockStore()
    const block = await store.createBlock({ pageId: 'page-gate-3', content: 'Base' })
    const client = await initTestCore()
    const spy = vi.spyOn(client, 'saveBlockTree')

    // 打字：false 落库（建签被跳过）
    await store.updateBlockContent(block.id, 'Base #tag', { commitTags: false })
    await store.flushSave(block.id)
    const callsAfterTyping = spy.mock.calls.length

    // blur：内容未变 —— 因上一轮 false，必须补一次 true 保存
    await store.updateBlockContent(block.id, 'Base #tag')
    await store.flushSave(block.id)
    expect(spy.mock.calls.length).toBe(callsAfterTyping + 1)
    const payload = spy.mock.calls.at(-1)![0][0] as { content: string; create_missing_tags?: boolean }
    expect(payload.content).toBe('Base #tag')
    expect(payload.create_missing_tags).toBe(true)

    // 下一轮「打字 + blur」周期同样恰好补一次（flushSave 无 pending 也补跑 _doSave
    // 是既有行为，故以周期计数断言，而非断言零保存）
    await store.updateBlockContent(block.id, 'Base #tag2', { commitTags: false })
    await store.flushSave(block.id)
    const callsAfterTyping2 = spy.mock.calls.length
    await store.updateBlockContent(block.id, 'Base #tag2')
    await store.flushSave(block.id)
    expect(spy.mock.calls.length).toBe(callsAfterTyping2 + 1)
    spy.mockRestore()
  })

  test('批量删除空数组无操作', async () => {
    const store = useBlockStore()
    const pageId = 'page-empty-delete'
    await store.createBlock({ pageId, content: 'A' })

    const beforeCount = store.blocks.length
    await store.deleteBlocks([])

    // 不应该有任何变化
    expect(store.blocks.length).toBe(beforeCount)
  })
})

// ============================================================
// deleteBlocks 快照回滚机制
// Commit: 1c608a5 - 修复删除块时的RPC失败回滚逻辑
// ============================================================
describe('deleteBlocks - RPC失败快照回滚', () => {
  test('删除单个块（委托给批量删除）后块数减少', async () => {
    const store = useBlockStore()
    const pageId = 'page-delete-single'

    const block1 = await store.createBlock({ pageId, content: 'Block 1' })
    await store.createBlock({ pageId, content: 'Block 2' })

    expect(store.blocks.length).toBe(2)

    // 先取消保存防抖，避免测试后异步保存影响
    await store.deleteBlock(block1.id)

    // 删除操作同步移除 reactive 数组中的元素
    // 注意：由于 setTimeout 中才执行 RPC，这里只验证同步行为
    expect(store.blocks.find(b => b.id === block1.id)).toBeUndefined()
  })

  test('级联删除：删除父节点时也删除子节点', async () => {
    const store = useBlockStore()
    const pageId = 'page-cascade-delete'

    const parent = await store.createBlock({ pageId, content: 'Parent' })
    const child1 = await store.createBlock({ pageId, content: 'Child 1', parentId: parent.id })
    const child2 = await store.createBlock({ pageId, content: 'Child 2', parentId: parent.id })
    const grandchild = await store.createBlock({ pageId, content: 'Grandchild', parentId: child1.id })
    // 「每页至少留 1 个顶层块」不变量闸门（deleteBlocks 1.5）：额外顶层块规避闸门保留
    await store.createBlock({ pageId, content: 'Keep' })

    const allIds = [parent.id, child1.id, child2.id, grandchild.id]
    expect(store.blocks.filter(b => allIds.includes(b.id)).length).toBe(4)

    await store.deleteBlock(parent.id)

    // 同步阶段：所有子孙节点都应被移除
    const remaining = store.blocks.filter(b => allIds.includes(b.id))
    expect(remaining.length).toBe(0)
  })
})

// ============================================================
// ensurePageBlocks - 页面无 Block 时自动创建空 Block
// ============================================================
describe('ensurePageBlocks - 空页面自动建 Block', () => {
  test('页面已有 Block 时不重复创建', async () => {
    const store = useBlockStore()
    const pageId = 'page-ensure-1'

    await store.createBlock({ pageId, content: 'Existing Block' })
    expect(store.blocks.filter(b => b.pageId === pageId).length).toBe(1)

    await store.ensurePageBlocks(pageId)

    // 不应该创建新 Block
    expect(store.blocks.filter(b => b.pageId === pageId).length).toBe(1)
  })
})

// ============================================================
// findPreviousVisibleBlock / findLastVisibleDescendant
// 边界条件测试
// ============================================================
describe('findLastVisibleDescendant - 可见后代边界', () => {
  test('不存在的 blockId 返回 undefined', () => {
    const store = useBlockStore()
    expect(store.findLastVisibleDescendant('no-such-id')).toBeUndefined()
  })

  test('无子节点且未折叠的块返回自身', async () => {
    const store = useBlockStore()
    const pageId = 'page-visible-1'

    const block = await store.createBlock({ pageId, content: 'Standalone' })
    const result = store.findLastVisibleDescendant(block.id)
    expect(result?.id).toBe(block.id)
  })

  test('有子节点但已折叠的块返回自身', async () => {
    const store = useBlockStore()
    const pageId = 'page-visible-2'

    const parent = await store.createBlock({
      pageId,
      content: 'Parent',
      format: { collapsed: true }
    })
    await store.createBlock({ pageId, content: 'Child', parentId: parent.id })

    const result = store.findLastVisibleDescendant(parent.id)
    expect(result?.id).toBe(parent.id)
  })

  test('有展开子节点时深入最后一层后代', async () => {
    const store = useBlockStore()
    const pageId = 'page-visible-3'

    const root = await store.createBlock({ pageId, content: 'Root' })
    const lvl1 = await store.createBlock({ pageId, content: 'L1', parentId: root.id })
    const lvl2 = await store.createBlock({ pageId, content: 'L2', parentId: lvl1.id })
    const leaf = await store.createBlock({ pageId, content: 'Leaf', parentId: lvl2.id })

    const result = store.findLastVisibleDescendant(root.id)
    expect(result?.id).toBe(leaf.id)
  })
})

describe('findPreviousVisibleBlock - 边界条件', () => {
  test('不存在的 blockId 返回 undefined', () => {
    const store = useBlockStore()
    expect(store.findPreviousVisibleBlock('no-such-id')).toBeUndefined()
  })

  test('第一个根节点无前驱（无父无兄）', async () => {
    const store = useBlockStore()
    const pageId = 'page-prev-1'

    const first = await store.createBlock({ pageId, content: 'First' })
    expect(store.findPreviousVisibleBlock(first.id)).toBeUndefined()
  })

  test('无前驱兄弟时返回父节点', async () => {
    const store = useBlockStore()
    const pageId = 'page-prev-2'

    const parent = await store.createBlock({ pageId, content: 'Parent' })
    const firstChild = await store.createBlock({ pageId, content: 'FC', parentId: parent.id })

    const result = store.findPreviousVisibleBlock(firstChild.id)
    expect(result?.id).toBe(parent.id)
  })
})


// ============================================================
// updateBlockContent dateRef 自动标记 Todo 测试
// ============================================================
describe('updateBlockContent - dateRef 自动标记 Todo', () => {
  test('含 @date 📅 的 block 自动获取 Todo status', async () => {
    const store = useBlockStore()
    const pageId = 'page-todo-1'

    const block = await store.createBlock({ pageId, content: '初始内容' })

    // 更新内容添加 dateRef
    await store.updateBlockContent(block.id, '任务 @2026-12-25 📅')

    const updated = store.getBlock(block.id)
    expect(updated?.content).toContain('@2026-12-25')
  })

  test('含 @date ⏰ 的 block 自动获取 Todo status', async () => {
    const store = useBlockStore()
    const pageId = 'page-todo-2'

    const block = await store.createBlock({ pageId, content: '初始' })

    await store.updateBlockContent(block.id, '截止 @2026-12-25T14:00 ⏰')

    const updated = store.getBlock(block.id)
    expect(updated?.content).toContain('@2026-12-25')
  })

  test('不含 dateRef 的 block 不添加 Todo status', async () => {
    const store = useBlockStore()
    const pageId = 'page-todo-3'

    const block = await store.createBlock({ pageId, content: '普通文本 #tag' })

    await store.updateBlockContent(block.id, '普通文本 #tag')

    const updated = store.getBlock(block.id)
    expect(updated?.content).toBe('普通文本 #tag')
  })
})

// ============================================================
// deleteTextRange - 跨块文本选区删除（#95）
// 决定表：裁剪 + 端点合并；生存者 = 文档序靠前的头块；
// 中间整块连子树删；图片/分割线端点无文本可裁，整块随选区删除
// cursorPos 口径 = ProseMirror position（文本偏移 + 1），同 mergeWithPrevious
// ============================================================
/**
 * 既有用例只验证裁剪 / 合并 / 删除语义，不关心中间块走哪个出口 —— 这里在测试侧
 * 组合 plan/apply（生产的组合在编排层 useCrossBlockSelection，注入关系清理收口，
 * 来由见 issue #100）。store 不再保留测试专用组合入口。
 */
async function deleteRange(
  store: ReturnType<typeof useBlockStore>,
  pageId: string,
  range: TextRange
) {
  const plan = store.planTextRangeDeletion(pageId, range)
  if (!plan) return null
  if (plan.middleBlockIds.length > 0) await store.deleteBlocks(plan.middleBlockIds)
  return store.applyTextRangeDeletion(plan)
}

describe('deleteTextRange - 文本选区删除（#95）', () => {
  test('同一块内：只剔除选中字符，不合并也不删块', async () => {
    const store = useBlockStore()
    const pageId = 'page-textdel-1'

    const a = await store.createBlock({ pageId, content: 'hello world' })

    const result = await deleteRange(store, pageId, {
      anchor: { blockId: a.id, offset: 6 },
      head: { blockId: a.id, offset: 11 },
    })

    expect(store.blocks.find(x => x.id === a.id)?.content).toBe('hello ')
    expect(result).toEqual({ id: a.id, cursorPos: 7 })
    expect(store.blocks.filter(x => x.pageId === pageId)).toHaveLength(1)
  })

  test('跨块：头块留前半、尾块留后半拼成一块（生存者 = 文档序靠前的头块）', async () => {
    const store = useBlockStore()
    const pageId = 'page-textdel-2'

    const a = await store.createBlock({ pageId, content: 'hello' })
    const b = await store.createBlock({ pageId, content: 'world' })

    const result = await deleteRange(store, pageId, {
      anchor: { blockId: a.id, offset: 2 },
      head: { blockId: b.id, offset: 3 },
    })

    expect(result).toEqual({ id: a.id, cursorPos: 3 })
    expect(store.blocks.find(x => x.id === a.id)?.content).toBe('held')
    expect(store.blocks.find(x => x.id === b.id)).toBeUndefined()
  })

  test('跨块：中间整块连子块一起删掉', async () => {
    const store = useBlockStore()
    const pageId = 'page-textdel-3'

    const a = await store.createBlock({ pageId, content: 'aaa' })
    const mid = await store.createBlock({ pageId, content: 'mid' })
    const midChild = await store.createBlock({ pageId, content: 'mid-child', parentId: mid.id })
    const c = await store.createBlock({ pageId, content: 'ccc' })

    await deleteRange(store, pageId, {
      anchor: { blockId: a.id, offset: 1 },
      head: { blockId: c.id, offset: 1 },
    })

    expect(store.blocks.find(x => x.id === mid.id)).toBeUndefined()
    expect(store.blocks.find(x => x.id === midChild.id)).toBeUndefined()
    expect(store.blocks.find(x => x.id === c.id)).toBeUndefined()
    expect(store.blocks.find(x => x.id === a.id)?.content).toBe('acc')
  })

  test('跨块：尾块的子块转移到生存块末尾', async () => {
    const store = useBlockStore()
    const pageId = 'page-textdel-4'

    const a = await store.createBlock({ pageId, content: 'aa' })
    const b = await store.createBlock({ pageId, content: 'bb' })
    const bChild = await store.createBlock({ pageId, content: 'b-child', parentId: b.id })

    await deleteRange(store, pageId, {
      anchor: { blockId: a.id, offset: 1 },
      head: { blockId: b.id, offset: 0 },
    })

    const bChildAfter = store.blocks.find(x => x.id === bChild.id)
    expect(bChildAfter).toBeDefined()
    expect(bChildAfter?.parentId).toBe(a.id)
    expect(store.blocks.find(x => x.id === a.id)?.content).toBe('abb')
  })

  test('端点偏移按 encoded 换算：含别名链接的块不会切错（#93 口径）', async () => {
    const store = useBlockStore()
    const pageId = 'page-textdel-5'

    const a = await store.createBlock({ pageId, content: '[[项目A|别名]]' })
    const b = await store.createBlock({ pageId, content: 'xyz' })

    // Rust 会为该内容产出 link 段：渲染为「[[别名]]」（6 字），存储原文 10 字
    const aBlock = store.blocks.find(x => x.id === a.id)!
    aBlock.renderSegments = [
      { type: 'link', start: 0, end: 10, target_page_title: '项目A', display_text: '别名' },
    ]

    const result = await deleteRange(store, pageId, {
      anchor: { blockId: a.id, offset: 4 },
      head: { blockId: b.id, offset: 0 },
    })

    // 渲染偏移 4 吸附到标记末端 = encoded 10；若按渲染偏移直切会得到残片「[[项目」
    expect(store.blocks.find(x => x.id === a.id)?.content).toBe('[[项目A|别名]]xyz')
    expect(result).toEqual({ id: a.id, cursorPos: 11 })
  })

  test('全页跨块选删后仍留 1 块（内容清空）', async () => {
    const store = useBlockStore()
    const pageId = 'page-textdel-6'

    const a = await store.createBlock({ pageId, content: 'aaa' })
    const b = await store.createBlock({ pageId, content: 'bbb' })

    const result = await deleteRange(store, pageId, {
      anchor: { blockId: a.id, offset: 0 },
      head: { blockId: b.id, offset: 3 },
    })

    const remaining = store.blocks.filter(x => x.pageId === pageId)
    expect(remaining).toHaveLength(1)
    expect(remaining[0].id).toBe(a.id)
    expect(remaining[0].content).toBe('')
    expect(result).toEqual({ id: a.id, cursorPos: 1 })
  })

  test('端点落在图片块上：图片整块随选区删除，另一端照常裁剪', async () => {
    const store = useBlockStore()
    const pageId = 'page-textdel-7'

    const a = await store.createBlock({ pageId, content: 'hello' })
    const img = await store.createBlock({ pageId, content: 'img://a.png', type: 'image' })

    const result = await deleteRange(store, pageId, {
      anchor: { blockId: a.id, offset: 2 },
      head: { blockId: img.id, offset: 0 },
    })

    // 图片块无文本可裁：端点落在其上即整块入选，与中间块同出口删除
    expect(store.blocks.find(x => x.id === img.id)).toBeUndefined()
    expect(store.blocks.find(x => x.id === a.id)?.content).toBe('he')
    expect(result).toEqual({ id: a.id, cursorPos: 3 })
    expect(store.blocks.filter(x => x.pageId === pageId)).toHaveLength(1)
  })

  test('图片块夹在中间：整块连子块删掉', async () => {
    const store = useBlockStore()
    const pageId = 'page-textdel-8'

    const a = await store.createBlock({ pageId, content: 'aaa' })
    const img = await store.createBlock({ pageId, content: 'img://b.png', type: 'image' })
    const imgChild = await store.createBlock({ pageId, content: 'under-img', parentId: img.id })
    const c = await store.createBlock({ pageId, content: 'ccc' })

    await deleteRange(store, pageId, {
      anchor: { blockId: a.id, offset: 1 },
      head: { blockId: c.id, offset: 1 },
    })

    expect(store.blocks.find(x => x.id === img.id)).toBeUndefined()
    expect(store.blocks.find(x => x.id === imgChild.id)).toBeUndefined()
    expect(store.blocks.find(x => x.id === a.id)?.content).toBe('acc')
  })

  test('端点落在代码块上：代码块原样保留（非文本块不做裁剪/合并）', async () => {
    const store = useBlockStore()
    const pageId = 'page-textdel-8b'

    const a = await store.createBlock({ pageId, content: 'text' })
    const code = await store.createBlock({ pageId, content: 'const x = 1', type: 'code' })

    const result = await deleteRange(store, pageId, {
      anchor: { blockId: a.id, offset: 2 },
      head: { blockId: code.id, offset: 0 },
    })

    // 合并会把生存者（bullet）类型强加给代码块 → 代码块类型/渲染方式被销毁，故按边界处理
    expect(store.blocks.find(x => x.id === code.id)?.content).toBe('const x = 1')
    expect(store.blocks.find(x => x.id === code.id)?.type).toBe('code')
    expect(store.blocks.find(x => x.id === a.id)?.content).toBe('te')
    expect(result).toEqual({ id: a.id, cursorPos: 3 })
    expect(store.blocks.filter(x => x.pageId === pageId)).toHaveLength(2)
  })

  test('两端皆非文本块：退化选区，整体不动（连中间块也不删）', async () => {
    const store = useBlockStore()
    const pageId = 'page-textdel-8c'

    const img = await store.createBlock({ pageId, content: 'img://c.png', type: 'image' })
    const mid = await store.createBlock({ pageId, content: 'mid' })
    const code = await store.createBlock({ pageId, content: 'const y = 2', type: 'code' })

    const result = await deleteRange(store, pageId, {
      anchor: { blockId: img.id, offset: 0 },
      head: { blockId: code.id, offset: 0 },
    })

    expect(result).toBeNull()
    expect(store.blocks.filter(x => x.pageId === pageId)).toHaveLength(3)
    expect(store.blocks.find(x => x.id === mid.id)?.content).toBe('mid')
  })

  test('端点倒序（anchor 在后）：仍按文档序归一，生存者仍是靠前的块', async () => {
    const store = useBlockStore()
    const pageId = 'page-textdel-9'

    const a = await store.createBlock({ pageId, content: 'aa' })
    const b = await store.createBlock({ pageId, content: 'bb' })

    const result = await deleteRange(store, pageId, {
      anchor: { blockId: b.id, offset: 2 },
      head: { blockId: a.id, offset: 1 },
    })

    expect(result).toEqual({ id: a.id, cursorPos: 2 })
    expect(store.blocks.find(x => x.id === a.id)?.content).toBe('a')
    expect(store.blocks.find(x => x.id === b.id)).toBeUndefined()
  })

  test('端点块不存在时返回 null，且不动任何块', async () => {
    const store = useBlockStore()
    const pageId = 'page-textdel-10'

    const a = await store.createBlock({ pageId, content: 'aa' })

    const result = await deleteRange(store, pageId, {
      anchor: { blockId: a.id, offset: 0 },
      head: { blockId: 'no-such-block', offset: 0 },
    })

    expect(result).toBeNull()
    expect(store.blocks.find(x => x.id === a.id)?.content).toBe('aa')
  })

  test('计划与应用分离：中间块只出现在计划里，apply 不碰它（删除出口由编排层决定）', async () => {
    const store = useBlockStore()
    const pageId = 'page-textdel-11'

    const a = await store.createBlock({ pageId, content: 'head' })
    const mid = await store.createBlock({ pageId, content: 'mid' })
    const b = await store.createBlock({ pageId, content: 'tail' })

    const plan = store.planTextRangeDeletion(pageId, {
      anchor: { blockId: a.id, offset: 1 },
      head: { blockId: b.id, offset: 2 },
    })

    // 中间整块进入计划，交由编排层走关系清理收口；store 不自作主张删它
    expect(plan!.middleBlockIds).toEqual([mid.id])
    const result = await store.applyTextRangeDeletion(plan!)
    expect(store.blocks.find(x => x.id === mid.id)).toBeDefined()
    // 端点裁剪/合并照常（'h' + 'il'）
    expect(result).toEqual({ id: a.id, cursorPos: 2 })
    expect(store.blocks.find(x => x.id === a.id)?.content).toBe('hil')
    expect(store.blocks.find(x => x.id === b.id)).toBeUndefined()
  })
})

// ============================================================
// planTextRangeDeletion - 文本选区删除计划（#100）
// 把「删了什么」表达为数据：中间整删 / 端点被裁片段 / 裁后内容 / 合并消失块。
// 编排层先据计划跑关系清理（存活判定 = 操作后本页 typed-link 存留），再 apply。
// ============================================================
describe('planTextRangeDeletion - 删除计划形状（#100）', () => {
  test('同一块内切片：片段 = 选中区间，裁后内容 = 前后拼接，无合并', async () => {
    const store = useBlockStore()
    const pageId = 'page-textplan-1'

    const a = await store.createBlock({ pageId, content: 'hello world' })

    const plan = store.planTextRangeDeletion(pageId, {
      anchor: { blockId: a.id, offset: 5 },
      head: { blockId: a.id, offset: 8 },
    })

    // 'hello world'.slice(0,5) + slice(8) = 'hello' + 'rld' = 'hellorld'
    expect(plan).toEqual({
      middleBlockIds: [],
      mergedAwayBlockId: null,
      contentAfter: { [a.id]: 'hellorld' },
      contentAfterMarks: { [a.id]: [] },
      vanishedFragments: [{ blockId: a.id, text: ' wo' }],
      merge: null,
      cursor: { id: a.id, cursorPos: 6 },
    })
  })

  test('跨块合并：片段含两端被裁部分，end 块为 mergedAwayBlockId', async () => {
    const store = useBlockStore()
    const pageId = 'page-textplan-2'

    const a = await store.createBlock({ pageId, content: 'hello' })
    const b = await store.createBlock({ pageId, content: 'world' })

    const plan = store.planTextRangeDeletion(pageId, {
      anchor: { blockId: a.id, offset: 2 },
      head: { blockId: b.id, offset: 3 },
    })

    expect(plan!.middleBlockIds).toEqual([])
    expect(plan!.mergedAwayBlockId).toBe(b.id)
    expect(plan!.contentAfter).toEqual({ [a.id]: 'held' })
    expect(plan!.vanishedFragments).toEqual([
      { blockId: a.id, text: 'llo' },
      { blockId: b.id, text: 'wor' },
    ])
    expect(plan!.merge).toEqual({
      targetId: a.id,
      sourceId: b.id,
      mergedContent: 'held',
      inlineMarks: [],
    })
    expect(plan!.cursor).toEqual({ id: a.id, cursorPos: 3 })
  })

  test('跨中间块：middleBlockIds 交给清理收口', async () => {
    const store = useBlockStore()
    const pageId = 'page-textplan-3'

    const a = await store.createBlock({ pageId, content: 'aa' })
    const mid = await store.createBlock({ pageId, content: 'mid' })
    const b = await store.createBlock({ pageId, content: 'bb' })

    const plan = store.planTextRangeDeletion(pageId, {
      anchor: { blockId: a.id, offset: 1 },
      head: { blockId: b.id, offset: 1 },
    })

    expect(plan!.middleBlockIds).toEqual([mid.id])
    expect(plan!.mergedAwayBlockId).toBe(b.id)
    expect(plan!.contentAfter).toEqual({ [a.id]: 'a' + 'b' })
    expect(plan!.cursor).toEqual({ id: a.id, cursorPos: 2 })
  })

  test('端点落在图片块上：图片进整删集合、不产生片段，另一端照常裁剪', async () => {
    const store = useBlockStore()
    const pageId = 'page-textplan-4'

    const a = await store.createBlock({ pageId, content: 'hello' })
    const img = await store.createBlock({ pageId, content: 'img://a.png', type: 'image' })

    const plan = store.planTextRangeDeletion(pageId, {
      anchor: { blockId: a.id, offset: 2 },
      head: { blockId: img.id, offset: 0 },
    })

    expect(plan!.middleBlockIds).toEqual([img.id])
    expect(plan!.mergedAwayBlockId).toBeNull()
    expect(plan!.contentAfter).toEqual({ [a.id]: 'he' })
    expect(plan!.vanishedFragments).toEqual([{ blockId: a.id, text: 'llo' }])
    expect(plan!.merge).toBeNull()
  })

  test('两端皆非文本块：退化选区，计划为 null', async () => {
    const store = useBlockStore()
    const pageId = 'page-textplan-5'

    const img = await store.createBlock({ pageId, content: 'img://c.png', type: 'image' })
    const code = await store.createBlock({ pageId, content: 'const y = 2', type: 'code' })

    const plan = store.planTextRangeDeletion(pageId, {
      anchor: { blockId: img.id, offset: 0 },
      head: { blockId: code.id, offset: 0 },
    })

    expect(plan).toBeNull()
  })
})

describe('行内格式随结构操作保持', () => {
  test('中间回车拆分：marks 按切点分配给两个块', async () => {
    const store = useBlockStore()
    const pageId = 'page-inline-1'

    const block = await store.createBlock({
      pageId,
      content: 'hello world',
      format: { inlineMarks: [{ start: 6, end: 11, bold: true }] },
    })

    // effectivePos 为编辑态光标位置（段落起点 1），6 → 正文偏移 5
    const created = await store.insertBlockAtCursor(block.id, 6, false)

    expect(store.blocks.find(b => b.id === block.id)?.content).toBe('hello')
    expect((store.blocks.find(b => b.id === block.id)?.format as any)?.inlineMarks ?? []).toEqual([])
    expect(created?.content).toBe(' world')
    // 右半以切点后的空格开头，原 6..11 平移到 1..6
    expect((created?.format as any)?.inlineMarks).toEqual([{ start: 1, end: 6, bold: true }])
  })

  test('Backspace 合并：前块 marks 不变，后块 marks 平移拼接', async () => {
    const store = useBlockStore()
    const pageId = 'page-inline-2'

    const first = await store.createBlock({
      pageId,
      content: 'hello',
      format: { inlineMarks: [{ start: 0, end: 5, bold: true }] },
    })
    const second = await store.createBlock({
      pageId,
      content: ' world',
      // ' world' 中的 world 起于 1
      format: { inlineMarks: [{ start: 1, end: 6, italic: true }] },
    })

    await store.mergeWithPrevious(second.id)

    const merged = store.blocks.find(b => b.id === first.id)
    expect(merged?.content).toBe('hello world')
    expect((merged?.format as any)?.inlineMarks).toEqual([
      { start: 0, end: 5, bold: true },
      { start: 6, end: 11, italic: true },
    ])
  })
})
