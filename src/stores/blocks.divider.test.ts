import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Block } from '../types/block'
import { initCoreClient } from '../wasm/client'

vi.mock('../wasm/client', () => {
  const client = {
    executeBatch: vi.fn().mockResolvedValue(undefined),
    saveBlockTree: vi.fn().mockResolvedValue([]),
    getFieldValues: vi.fn().mockResolvedValue([]),
    setFieldValue: vi.fn().mockResolvedValue(undefined),
  }
  return {
    initCoreClient: vi.fn(async () => client),
    getCoreClient: vi.fn(() => client),
    getClient: vi.fn(async () => client),
    isTauriEnvironment: vi.fn(() => false),
  }
})

function mkBlock(over: Partial<Block> & { id: string }): Block {
  return {
    pageId: 'p1',
    parentId: null,
    pos: 1000,
    content: '',
    format: {},
    type: 'text',
    createdAt: 0,
    updatedAt: 0,
    ...over,
  }
}

describe('blocks store — 分割线（divider）', () => {
  let useBlockStore: typeof import('./blocks').useBlockStore

  beforeEach(async () => {
    vi.resetModules()
    setActivePinia(createPinia())
    ;({ useBlockStore } = await import('./blocks'))
  })

  it('isFirstDocumentBlock：根块与根块的第一个子块算首块，第二个不算', () => {
    const store = useBlockStore()
    store.blocks = [
      mkBlock({ id: 'root', parentId: null, pos: 0 }),
      mkBlock({ id: 'a', parentId: 'root', pos: 1000 }),
      mkBlock({ id: 'b', parentId: 'root', pos: 2000 }),
    ]

    // 根块不渲染（有可见子块时），可见首块是它的第一个子块
    expect(store.isFirstDocumentBlock('root')).toBe(false)
    expect(store.isFirstDocumentBlock('a')).toBe(true)
    expect(store.isFirstDocumentBlock('b')).toBe(false)
  })

  it('方向键导航跳过 divider（无光标叶块）', () => {
    const store = useBlockStore()
    store.blocks = [
      mkBlock({ id: 'root', parentId: null, pos: 0 }),
      mkBlock({ id: 'a', parentId: 'root', pos: 1000, content: '上' }),
      mkBlock({ id: 'd1', parentId: 'root', pos: 2000, type: 'divider' }),
      mkBlock({ id: 'd2', parentId: 'root', pos: 3000, type: 'divider' }),
      mkBlock({ id: 'b', parentId: 'root', pos: 4000, content: '下' }),
    ]

    expect(store.findNextFocusableBlock('a')?.id).toBe('b')
    expect(store.findPreviousFocusableBlock('b')?.id).toBe('a')
  })

  it('粘贴分割线：生成新 id、保留块类型并落在锚点之后（验收 6）', async () => {
    const store = useBlockStore()
    store.blocks = [
      mkBlock({ id: 'root', parentId: null, pos: 0 }),
      mkBlock({ id: 'a', parentId: 'root', pos: 1000, content: '上' }),
      mkBlock({ id: 'b', parentId: 'root', pos: 3000, content: '下' }),
    ]

    await initCoreClient()
    const [created] = await store.pasteBlocks(
      [{ id: 'copied-divider', content: '', type: 'divider', format: null, properties: null, children: [] }],
      { pageId: 'p1', anchorBlockId: 'a', fallbackParentId: 'root' },
    )

    expect(created.type).toBe('divider')
    expect(created.id).not.toBe('copied-divider')
    expect(created.parentId).toBe('root')
    const order = store.findNextVisibleBlock('a')
    expect(order?.id).toBe(created.id)
    expect(store.findNextVisibleBlock(created.id)?.id).toBe('b')
  })

  it('相邻分割线去重：保留先出现的一条', async () => {
    const store = useBlockStore()
    store.blocks = [
      mkBlock({ id: 'root', parentId: null, pos: 0 }),
      mkBlock({ id: 'a', parentId: 'root', pos: 1000, content: '上' }),
      mkBlock({ id: 'd1', parentId: 'root', pos: 2000, type: 'divider' }),
      mkBlock({ id: 'd2', parentId: 'root', pos: 3000, type: 'divider' }),
      mkBlock({ id: 'b', parentId: 'root', pos: 4000, content: '下' }),
    ]

    const deleted = await store.collapseAdjacentDividers('p1', ['root'])

    expect(deleted).toEqual(['d2'])
    expect(store.blocks.some(b => b.id === 'd2')).toBe(false)
    expect(store.blocks.some(b => b.id === 'd1')).toBe(true)
  })
})
