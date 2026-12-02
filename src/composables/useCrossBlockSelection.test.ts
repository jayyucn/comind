import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { computed } from 'vue'
import { setActivePinia, createPinia } from 'pinia'
import { useBlockStore } from '../stores/blocks'
import { useFieldValueStore } from '../stores/fieldValue'
import { useCrossBlockSelection } from './useCrossBlockSelection'
import { COMIND_CLIPBOARD_TYPE } from '../services/block-clipboard'
import { getCoreClient } from '../wasm/client'

vi.mock('../storage/indexedDB', () => ({
  storage: {
    saveBlock: vi.fn(),
    deleteBlock: vi.fn(),
    deleteBlockCascade: vi.fn(),
    updateBlock: vi.fn(),
    getBlockTree: vi.fn().mockResolvedValue([]),
    createPageWithRootBlock: vi.fn().mockImplementation(async (title: string, type: 'normal' | 'ideas' = 'normal') => ({
      id: `page-${title}-${Math.random().toString(36).slice(2)}`,
      title,
      type,
      icon: null,
      blockId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      isTrashed: false,
      trashedAt: null
    })),
    updatePage: vi.fn()
  }
}))

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('useCrossBlockSelection', () => {
  let blockStore: ReturnType<typeof useBlockStore>

  beforeEach(() => {
    blockStore = useBlockStore()
  })

  describe('clearSelection', () => {
    test('清除选区应清空 anchorIds 和 selectedIds', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block1 = await blockStore.createBlock({ pageId, content: 'Block 1' })
      const block2 = await blockStore.createBlock({ pageId, content: 'Block 2' })

      selection.startTracking(block1.id)
      selection.selectedIds.add(block1.id)
      selection.selectedIds.add(block2.id)

      selection.clearSelection()

      expect(selection.anchorIds.size).toBe(0)
      expect(selection.selectedIds.size).toBe(0)
    })
  })

  describe('clearTracking', () => {
    test('清除追踪应重置拖拽状态', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block = await blockStore.createBlock({ pageId, content: 'Block' })

      selection.startTracking(block.id)
      selection.isDragging.value = true
      selection.selectedIds.add(block.id)

      selection.clearTracking()

      expect(selection.dragStartBlockId.value).toBeNull()
      expect(selection.isDragging.value).toBe(false)
      expect(selection.selectedIds.size).toBe(0)
    })
  })

  describe('startTracking', () => {
    test('开始追踪应设置起始块ID', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block = await blockStore.createBlock({ pageId, content: 'Block' })

      selection.startTracking(block.id)

      expect(selection.dragStartBlockId.value).toBe(block.id)
    })

    test('已有 anchorIds 时开始追踪应先清除选区', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block1 = await blockStore.createBlock({ pageId, content: 'Block 1' })
      const block2 = await blockStore.createBlock({ pageId, content: 'Block 2' })

      selection.anchorIds.add(block1.id)

      selection.startTracking(block2.id)

      expect(selection.anchorIds.size).toBe(0)
      expect(selection.dragStartBlockId.value).toBe(block2.id)
    })
  })

  describe('trackingFromFieldValue', () => {
    test('startTracking 默认 fromFieldValue=false', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'
      const block = await blockStore.createBlock({ pageId, content: 'Block' })

      selection.startTracking(block.id)

      expect(selection.trackingFromFieldValue.value).toBe(false)
    })

    test('startTracking(blockId, true) 标记字段区起点', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'
      const block = await blockStore.createBlock({ pageId, content: 'Block' })

      selection.startTracking(block.id, true)

      expect(selection.trackingFromFieldValue.value).toBe(true)
    })

    test('clearTracking 重置 trackingFromFieldValue', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'
      const block = await blockStore.createBlock({ pageId, content: 'Block' })

      selection.startTracking(block.id, true)
      selection.clearTracking()

      expect(selection.trackingFromFieldValue.value).toBe(false)
    })

    test('finalizeSelection 重置 trackingFromFieldValue', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'
      const block = await blockStore.createBlock({ pageId, content: 'Block' })

      selection.startTracking(block.id, true)
      selection.selectedIds.add(block.id)
      selection.isDragging.value = true
      selection.finalizeSelection()

      expect(selection.trackingFromFieldValue.value).toBe(false)
    })
  })

  describe('文本选区（text selection）', () => {
    test('startTextTracking 记录锚点与起点', async () => {
      const selection = useCrossBlockSelection()
      const anchor = { blockId: 'a', offset: 3 }

      selection.startTextTracking(anchor, { x: 10, y: 20 })

      expect(selection.textDragAnchor.value).toEqual(anchor)
      expect(selection.textDragStartPoint.value).toEqual({ x: 10, y: 20 })
      expect(selection.isTextDragging.value).toBe(false)
    })

    test('updateTextDrag 设置 textRange 并标记拖拽', async () => {
      const selection = useCrossBlockSelection()
      selection.startTextTracking({ blockId: 'a', offset: 1 }, { x: 0, y: 0 })

      selection.updateTextDrag({ blockId: 'c', offset: 2 })

      expect(selection.isTextDragging.value).toBe(true)
      expect(selection.textRange.value).toEqual({
        anchor: { blockId: 'a', offset: 1 },
        head: { blockId: 'c', offset: 2 },
      })
    })

    test('finalizeTextDrag 清拖拽态但保留 textRange', async () => {
      const selection = useCrossBlockSelection()
      selection.startTextTracking({ blockId: 'a', offset: 1 }, { x: 0, y: 0 })
      selection.updateTextDrag({ blockId: 'c', offset: 2 })

      selection.finalizeTextDrag()

      expect(selection.isTextDragging.value).toBe(false)
      expect(selection.textDragAnchor.value).toBeNull()
      expect(selection.textRange.value).not.toBeNull()
    })

    test('clearTextSelection 清空 textRange', async () => {
      const selection = useCrossBlockSelection()
      selection.startTextTracking({ blockId: 'a', offset: 1 }, { x: 0, y: 0 })
      selection.updateTextDrag({ blockId: 'c', offset: 2 })

      selection.clearTextSelection()

      expect(selection.textRange.value).toBeNull()
    })

    test('块选区手势（toggleBlock）清文本选区（互斥）', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'
      const block = await blockStore.createBlock({ pageId, content: 'Block' })

      selection.startTextTracking({ blockId: block.id, offset: 1 }, { x: 0, y: 0 })
      selection.updateTextDrag({ blockId: block.id, offset: 2 })
      expect(selection.textRange.value).not.toBeNull()

      selection.toggleBlock(block.id, pageId)

      expect(selection.textRange.value).toBeNull()
    })

    test('开始新文本拖拽会清旧文本选区', async () => {
      const selection = useCrossBlockSelection()
      selection.startTextTracking({ blockId: 'a', offset: 1 }, { x: 0, y: 0 })
      selection.updateTextDrag({ blockId: 'c', offset: 2 })
      expect(selection.textRange.value).not.toBeNull()

      selection.startTextTracking({ blockId: 'b', offset: 0 }, { x: 5, y: 5 })

      expect(selection.textRange.value).toBeNull()
      expect(selection.textDragAnchor.value).toEqual({ blockId: 'b', offset: 0 })
    })

    // ── shift+click 延伸（ADR-0035 D10）──

    test('startTextExtend：anchor 不动、head 跳到点击处，且立即进入可连续调整的拖拽态', async () => {
      const selection = useCrossBlockSelection()
      const a = await blockStore.createBlock({ pageId: 'page-1', content: 'aaaa' })
      const b = await blockStore.createBlock({ pageId: 'page-1', content: 'bbbb' })

      // 造既有选区：a 块 [0, 2)，已固化
      selection.startTextTracking({ blockId: a.id, offset: 0 }, { x: 0, y: 0 })
      selection.updateTextDrag({ blockId: a.id, offset: 2 })
      selection.finalizeTextDrag()

      selection.startTextExtend({ blockId: b.id, offset: 3 }, { x: 10, y: 20 })

      expect(selection.textRange.value).toEqual({
        anchor: { blockId: a.id, offset: 0 },
        head: { blockId: b.id, offset: 3 }
      })
      // isTextDragging 置真 → BlockList 的 mousemove 免阈值连续重调、mouseup 固化
      expect(selection.isTextDragging.value).toBe(true)
      expect(selection.textDragAnchor.value).toEqual({ blockId: a.id, offset: 0 })

      // 按住继续拖：仍走既有 updateTextDrag，anchor 不变
      selection.updateTextDrag({ blockId: b.id, offset: 1 })
      expect(selection.textRange.value).toEqual({
        anchor: { blockId: a.id, offset: 0 },
        head: { blockId: b.id, offset: 1 }
      })

      // mouseup 固化：清拖拽态、保留选区
      selection.finalizeTextDrag()
      expect(selection.isTextDragging.value).toBe(false)
      expect(selection.textRange.value).toEqual({
        anchor: { blockId: a.id, offset: 0 },
        head: { blockId: b.id, offset: 1 }
      })
    })

    test('startTextExtend 反向延伸：head 落在 anchor 之前，原样记录（文档序归一交给消费方）', async () => {
      const selection = useCrossBlockSelection()
      const a = await blockStore.createBlock({ pageId: 'page-1', content: 'aaaa' })
      const b = await blockStore.createBlock({ pageId: 'page-1', content: 'bbbb' })

      // 既有选区在后块 b 内；延伸到前块 a（文档序在 anchor 之前）
      selection.startTextTracking({ blockId: b.id, offset: 1 }, { x: 0, y: 0 })
      selection.updateTextDrag({ blockId: b.id, offset: 3 })
      selection.finalizeTextDrag()

      selection.startTextExtend({ blockId: a.id, offset: 2 }, { x: 1, y: 2 })

      expect(selection.textRange.value).toEqual({
        anchor: { blockId: b.id, offset: 1 },
        head: { blockId: a.id, offset: 2 }
      })
    })

    test('startTextExtend 无选区时 no-op', () => {
      const selection = useCrossBlockSelection()

      selection.startTextExtend({ blockId: 'a', offset: 1 }, { x: 0, y: 0 })

      expect(selection.textRange.value).toBeNull()
      expect(selection.textDragAnchor.value).toBeNull()
      expect(selection.isTextDragging.value).toBe(false)
    })

    test('startTextExtend 无选区但传入光标 anchor：从光标起选（anchor=光标，head=点击处）', () => {
      const selection = useCrossBlockSelection()

      selection.startTextExtend(
        { blockId: 'b', offset: 4 },
        { x: 1, y: 2 },
        { blockId: 'a', offset: 2 }
      )

      expect(selection.textRange.value).toEqual({
        anchor: { blockId: 'a', offset: 2 },
        head: { blockId: 'b', offset: 4 }
      })
      // 置拖拽态：后续 mousemove 免阈值连续调整、mouseup 固化，与延伸路径同构
      expect(selection.isTextDragging.value).toBe(true)
      expect(selection.textDragAnchor.value).toEqual({ blockId: 'a', offset: 2 })
    })

    test('startTextExtend 从光标起选会清掉既有块选区（互斥）', async () => {
      const selection = useCrossBlockSelection()
      const a = await blockStore.createBlock({ pageId: 'page-1', content: 'aaaa' })

      selection.toggleBlock(a.id, 'page-1')
      expect(selection.anchorIds.size).toBe(1)

      selection.startTextExtend(
        { blockId: a.id, offset: 3 },
        { x: 0, y: 0 },
        { blockId: a.id, offset: 1 }
      )

      expect(selection.anchorIds.size).toBe(0)
      expect(selection.textRange.value).toEqual({
        anchor: { blockId: a.id, offset: 1 },
        head: { blockId: a.id, offset: 3 }
      })
    })
  })

  describe('互斥不变量（ADR-0035 D2：任意时刻至多一种选区）', () => {
    /** 当前非空的选区种类 */
    function activeKinds(selection: ReturnType<typeof useCrossBlockSelection>): string[] {
      const kinds: string[] = []
      if (selection.anchorIds.size > 0 || selection.selectedIds.size > 0) kinds.push('block')
      if (selection.textRange.value) kinds.push('text')
      if (selection.cellSelection.value) kinds.push('cells')
      return kinds
    }

    test('写块 id 视图（BlockList 拖拽落位路径）不保留文本选区', () => {
      const selection = useCrossBlockSelection()

      selection.startTextTracking({ blockId: 'a', offset: 0 }, { x: 0, y: 0 })
      selection.updateTextDrag({ blockId: 'a', offset: 2 })
      expect(selection.textRange.value).not.toBeNull()

      selection.selectedIds.add('b')

      expect(selection.selectedIds.size).toBe(1)
      expect(selection.textRange.value).toBeNull()
    })

    test('任意动作序列后至多一种选区非空', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'
      const b1 = await blockStore.createBlock({ pageId, content: 'Block 1' })
      const b2 = await blockStore.createBlock({ pageId, content: 'Block 2', parentId: b1.id })

      const actions: Array<[string, () => void]> = [
        ['startTracking', () => selection.startTracking(b1.id, true)],
        ['块拖拽落位（startTracking→isDragging→selectedIds.add）', () => {
          selection.startTracking(b1.id)
          selection.isDragging.value = true
          selection.selectedIds.add(b1.id)
        }],
        ['selectedIds.add', () => selection.selectedIds.add(b1.id)],
        ['finalizeSelection', () => selection.finalizeSelection()],
        ['anchorIds.add', () => selection.anchorIds.add(b2.id)],
        ['toggleBlock', () => selection.toggleBlock(b1.id, pageId)],
        ['selectAll', () => selection.selectAll(pageId)],
        ['文本拖拽（startTextTracking→updateTextDrag）', () => {
          selection.startTextTracking({ blockId: b1.id, offset: 1 }, { x: 0, y: 0 })
          selection.updateTextDrag({ blockId: b2.id, offset: 2 })
        }],
        ['startTextTracking', () => selection.startTextTracking({ blockId: b1.id, offset: 1 }, { x: 0, y: 0 })],
        ['updateTextDrag', () => selection.updateTextDrag({ blockId: b2.id, offset: 2 })],
        ['finalizeTextDrag', () => selection.finalizeTextDrag()],
        ['clearTextTracking', () => selection.clearTextTracking()],
        ['clearTracking', () => selection.clearTracking()],
        ['clearTextSelection', () => selection.clearTextSelection()],
        ['格选区（setCellSelection）', () => selection.setCellSelection({
          blockId: b1.id,
          anchor: { row: 0, col: 0 },
          head: { row: 1, col: 1 },
        })],
        ['clearCellSelection', () => selection.clearCellSelection()],
        ['clearSelection', () => selection.clearSelection()],
      ]

      const reset = () => {
        selection.clearSelection()
        selection.clearTracking()
        selection.clearTextSelection()
        selection.clearTextTracking()
        selection.clearCellSelection()
      }

      for (const [name1, action1] of actions) {
        for (const [name2, action2] of actions) {
          reset()
          action1()
          const after1 = activeKinds(selection)
          expect(after1.length, `「${name1}」后实得 ${after1.join('+') || '无'}`).toBeLessThanOrEqual(1)

          action2()
          const after2 = activeKinds(selection)
          expect(after2.length, `「${name1}」→「${name2}」后实得 ${after2.join('+') || '无'}`).toBeLessThanOrEqual(1)
        }
      }
    })
  })

  describe('视图响应式（id 视图 / textRange 计算视图）', () => {
    test('视图读写保持响应式（computed 随状态变更失效重算）', () => {
      const selection = useCrossBlockSelection()
      const committedSize = computed(() => selection.anchorIds.size)
      const trackingSize = computed(() => selection.selectedIds.size)
      const hasText = computed(() => selection.textRange.value !== null)

      expect([committedSize.value, trackingSize.value, hasText.value]).toEqual([0, 0, false])

      selection.anchorIds.add('a')
      expect(committedSize.value).toBe(1)
      expect(trackingSize.value).toBe(0)

      selection.selectedIds.add('b')
      expect([committedSize.value, trackingSize.value]).toEqual([0, 1])

      selection.startTextTracking({ blockId: 'a', offset: 0 }, { x: 0, y: 0 })
      selection.updateTextDrag({ blockId: 'a', offset: 3 })
      expect([trackingSize.value, hasText.value]).toEqual([0, true])

      selection.clearTextSelection()
      expect(hasText.value).toBe(false)
    })
  })

  describe('computeRange', () => {
    test('无起始块ID时返回空集合', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block = await blockStore.createBlock({ pageId, content: 'Block' })

      const range = selection.computeRange(block.id, pageId)

      expect(range.size).toBe(0)
    })

    test('起始块和目标块相同时返回该块及其子块', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const parent = await blockStore.createBlock({ pageId, content: 'Parent' })
      await blockStore.createBlock({ pageId, content: 'Child', parentId: parent.id })

      selection.startTracking(parent.id)

      const range = selection.computeRange(parent.id, pageId)

      expect(range.has(parent.id)).toBe(true)
      expect(range.size).toBe(2)
    })

    test('计算连续块的范围应包含所有块及其子块', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block1 = await blockStore.createBlock({ pageId, content: 'Block 1' })
      const block2 = await blockStore.createBlock({ pageId, content: 'Block 2' })
      const childOfBlock1 = await blockStore.createBlock({ pageId, content: 'Child of Block 1', parentId: block1.id })
      const block3 = await blockStore.createBlock({ pageId, content: 'Block 3' })

      selection.startTracking(block1.id)

      const range = selection.computeRange(block2.id, pageId)

      expect(range.has(block1.id)).toBe(true)
      expect(range.has(block2.id)).toBe(true)
      expect(range.has(childOfBlock1.id)).toBe(true)
      expect(range.has(block3.id)).toBe(false)
    })

    test('跨层级选择应包含所有后代节点', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const grandparent = await blockStore.createBlock({ pageId, content: 'Grandparent' })
      const parent = await blockStore.createBlock({ pageId, content: 'Parent', parentId: grandparent.id })
      const child = await blockStore.createBlock({ pageId, content: 'Child', parentId: parent.id })
      const sibling = await blockStore.createBlock({ pageId, content: 'Sibling' })

      selection.startTracking(grandparent.id)

      const range = selection.computeRange(sibling.id, pageId)

      expect(range.has(grandparent.id)).toBe(true)
      expect(range.has(parent.id)).toBe(true)
      expect(range.has(child.id)).toBe(true)
      expect(range.has(sibling.id)).toBe(true)
    })

    test('不应包含不同页面的块', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block1 = await blockStore.createBlock({ pageId, content: 'Block 1' })
      await blockStore.createBlock({ pageId: 'page-2', content: 'Other Page Block' })
      const block2 = await blockStore.createBlock({ pageId, content: 'Block 2' })

      selection.startTracking(block1.id)

      const range = selection.computeRange(block2.id, pageId)

      expect(range.size).toBeGreaterThan(0)
      for (const id of range) {
        const block = blockStore.blocks.find(b => b.id === id)
        expect(block?.pageId).toBe(pageId)
      }
    })
  })

  describe('finalizeSelection', () => {
    test('固化选区应将 selectedIds 复制到 anchorIds', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block1 = await blockStore.createBlock({ pageId, content: 'Block 1' })
      const block2 = await blockStore.createBlock({ pageId, content: 'Block 2' })

      selection.startTracking(block1.id)
      selection.selectedIds.add(block1.id)
      selection.selectedIds.add(block2.id)

      selection.finalizeSelection()

      expect(selection.anchorIds.size).toBe(2)
      expect(selection.anchorIds.has(block1.id)).toBe(true)
      expect(selection.anchorIds.has(block2.id)).toBe(true)
    })

    test('固化选区应清除拖拽状态', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block = await blockStore.createBlock({ pageId, content: 'Block' })

      selection.startTracking(block.id)
      selection.isDragging.value = true
      selection.selectedIds.add(block.id)

      selection.finalizeSelection()

      expect(selection.isDragging.value).toBe(false)
      expect(selection.dragStartBlockId.value).toBeNull()
      expect(selection.selectedIds.size).toBe(0)
    })
  })

  describe('toggleBlock', () => {
    test('未选中的块应被选中', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block = await blockStore.createBlock({ pageId, content: 'Block' })

      selection.toggleBlock(block.id, pageId)

      expect(selection.anchorIds.has(block.id)).toBe(true)
    })

    test('已选中的块应被取消选中', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block = await blockStore.createBlock({ pageId, content: 'Block' })
      const child = await blockStore.createBlock({ pageId, content: 'Child', parentId: block.id })

      selection.anchorIds.add(block.id)
      selection.anchorIds.add(child.id)

      selection.toggleBlock(block.id, pageId)

      expect(selection.anchorIds.has(block.id)).toBe(false)
      expect(selection.anchorIds.has(child.id)).toBe(false)
    })

    test('切换父块应同时切换所有子块', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const parent = await blockStore.createBlock({ pageId, content: 'Parent' })
      const child1 = await blockStore.createBlock({ pageId, content: 'Child 1', parentId: parent.id })
      const child2 = await blockStore.createBlock({ pageId, content: 'Child 2', parentId: parent.id })

      selection.toggleBlock(parent.id, pageId)

      expect(selection.anchorIds.has(parent.id)).toBe(true)
      expect(selection.anchorIds.has(child1.id)).toBe(true)
      expect(selection.anchorIds.has(child2.id)).toBe(true)
    })

    test('切换孙块应只切换该分支，不影响同级节点', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const grandparent = await blockStore.createBlock({ pageId, content: 'Grandparent' })
      const parent = await blockStore.createBlock({ pageId, content: 'Parent', parentId: grandparent.id })
      const child = await blockStore.createBlock({ pageId, content: 'Child', parentId: parent.id })
      const otherChild = await blockStore.createBlock({ pageId, content: 'Other Child', parentId: grandparent.id })

      selection.anchorIds.add(grandparent.id)
      selection.anchorIds.add(otherChild.id)

      selection.toggleBlock(child.id, pageId)

      expect(selection.anchorIds.has(grandparent.id)).toBe(true)
      expect(selection.anchorIds.has(child.id)).toBe(true)
      expect(selection.anchorIds.has(otherChild.id)).toBe(true)
    })
  })

  describe('isBlockSelected', () => {
    test('当 anchorIds 为空时应检查 selectedIds', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block = await blockStore.createBlock({ pageId, content: 'Block' })

      selection.selectedIds.add(block.id)

      expect(selection.isBlockSelected(block.id)).toBe(true)
    })

    test('新的追踪选区取代已固化选区（互斥）', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block1 = await blockStore.createBlock({ pageId, content: 'Block 1' })
      const block2 = await blockStore.createBlock({ pageId, content: 'Block 2' })

      selection.anchorIds.add(block1.id)
      selection.selectedIds.add(block2.id)

      expect(selection.anchorIds.size).toBe(0)
      expect(selection.isBlockSelected(block1.id)).toBe(false)
      expect(selection.isBlockSelected(block2.id)).toBe(true)
    })

    test('未选中任何块时应返回 false', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block = await blockStore.createBlock({ pageId, content: 'Block' })

      expect(selection.isBlockSelected(block.id)).toBe(false)
    })
  })

  describe('copyToClipboard（ADR-0025 结构化载荷 → v3 引用）', () => {
    let writeMock: ReturnType<typeof vi.fn>
    let writeTextMock: ReturnType<typeof vi.fn>

    beforeEach(() => {
      writeMock = vi.fn().mockResolvedValue(undefined)
      writeTextMock = vi.fn().mockResolvedValue(undefined)
      vi.stubGlobal('navigator', {
        clipboard: { write: writeMock, writeText: writeTextMock }
      })
      vi.stubGlobal('ClipboardItem', class {
        items: Record<string, Blob>
        constructor(items: Record<string, Blob>) {
          this.items = items
        }
      })
    })

    afterEach(() => {
      vi.unstubAllGlobals()
    })

    function writtenItem() {
      return writeMock.mock.calls[0][0][0] as { items: Record<string, Blob> }
    }

    async function writtenMimeJson() {
      return JSON.parse(await writtenItem().items[COMIND_CLIPBOARD_TYPE].text())
    }

    async function writtenPlainText() {
      return writtenItem().items['text/plain'].text()
    }

    async function writtenHtml() {
      return writtenItem().items['text/html'].text()
    }

    test('复制只落 id + 顺序：MIME 是 v3 引用，正文不进剪贴板', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block1 = await blockStore.createBlock({ pageId, content: '内容一', type: 'code' })
      const block2 = await blockStore.createBlock({ pageId, content: '内容二' })

      selection.anchorIds.add(block1.id)
      selection.anchorIds.add(block2.id)

      await selection.copyToClipboard()

      expect(writeMock).toHaveBeenCalledTimes(1)
      const refs = await writtenMimeJson()
      expect(refs.version).toBe(3)
      expect(refs.kind).toBe('block-refs')
      // 默认意图是复制：Ctrl+C 绝不把块搬走（剪切才会带 op=cut）
      expect(refs.op).toBe('copy')
      expect(refs.fromPageId).toBe(pageId)
      expect(refs.ids).toEqual([block1.id, block2.id])
      // 正文不随剪贴板走（v3 的核心：粘贴时按 id 回库取）
      expect(refs.blocks).toBeUndefined()

      // 外部可读文本仍在（ADR-0025 D5 契约）
      expect((await writtenPlainText()).split('\n')).toEqual(['内容一', '内容二'])
      // text/html 首行是引用注释：真实键盘粘贴时唯一能同步拿到 id 的通道
      const html = await writtenHtml()
      expect(html.startsWith('<!--comind-clipboard:v3:')).toBe(true)
      expect(html).toContain(block1.id)
    })

    test('显式 ids：左侧复制按钮走同通道且不改现有选区', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const selected = await blockStore.createBlock({ pageId, content: '已选' })
      const target = await blockStore.createBlock({ pageId, content: '目标' })
      const child = await blockStore.createBlock({ pageId, content: '子', parentId: target.id })
      selection.anchorIds.add(selected.id)

      await selection.copyToClipboard('copy', [target.id])

      const refs = await writtenMimeJson()
      expect(refs.kind).toBe('block-refs')
      // 只复制目标子树，不包含已选块
      expect(refs.ids).toEqual([target.id, child.id])
      // 选区纹丝不动（按钮入口不该改 anchorIds、不闪色带）
      expect([...selection.anchorIds]).toEqual([selected.id])
    })

    test('子树完整递归：未选中的后代也进 ids（D10）', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const parent = await blockStore.createBlock({ pageId, content: '父' })
      const child = await blockStore.createBlock({ pageId, content: '子', parentId: parent.id })

      selection.anchorIds.add(parent.id)

      await selection.copyToClipboard()

      const refs = await writtenMimeJson()
      // 前序：父在前、子随后 —— 粘贴侧靠 parentId 重建层级，靠这个顺序定同级次序
      expect(refs.ids).toEqual([parent.id, child.id])
      // text/plain 保持缩进
      const lines = (await writtenPlainText()).split('\n')
      expect(lines[0]).toBe('父')
      expect(lines[1]).toMatch(/^\s+子/)
    })

    test('折叠块的后代同样进 ids（折叠只是视图状态）', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const parent = await blockStore.createBlock({ pageId, content: '折叠父', format: { collapsed: true } })
      const hidden = await blockStore.createBlock({ pageId, content: '隐藏子', parentId: parent.id })

      selection.anchorIds.add(parent.id)

      await selection.copyToClipboard()

      expect((await writtenMimeJson()).ids).toEqual([parent.id, hidden.id])
    })

    test('同时选中父子时 id 不重复', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const parent = await blockStore.createBlock({ pageId, content: '父' })
      const child = await blockStore.createBlock({ pageId, content: '子', parentId: parent.id })

      selection.anchorIds.add(parent.id)
      selection.anchorIds.add(child.id)

      await selection.copyToClipboard()

      expect((await writtenMimeJson()).ids).toEqual([parent.id, child.id])
    })

    test('空选区：ids 为空、纯文本为空', async () => {
      const selection = useCrossBlockSelection()

      await selection.copyToClipboard()

      expect(writeMock).toHaveBeenCalledTimes(1)
      expect((await writtenMimeJson()).ids).toEqual([])
      expect(await writtenPlainText()).toBe('')
    })

    test('剪切仍落完整载荷（v2）：搬不动时要能回落新建', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'
      const block = await blockStore.createBlock({ pageId, content: '要剪的' })

      selection.anchorIds.add(block.id)
      await selection.copyToClipboard('cut')

      const payload = await writtenMimeJson()
      expect(payload.version).toBe(2)
      expect(payload.kind).toBe('blocks')
      expect(payload.op).toBe('cut')
      expect(payload.fromPageId).toBe(pageId)
      expect(payload.blocks[0].content).toBe('要剪的')
    })
  })

  describe('deleteSelected', () => {
    // cleanupAfterDelete 走 getCoreClient().extractLinksFromContent（WasmClientAdapter
    // 无实现，见 BlockList.keyboard-delete.test.ts 同款夹具）；无 typed-link 场景返回空
    beforeEach(() => {
      vi.spyOn(getCoreClient()!, 'extractLinksFromContent').mockResolvedValue([])
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    test('应删除所有 anchorIds 中的块', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block1 = await blockStore.createBlock({ pageId, content: 'Block 1' })
      const block2 = await blockStore.createBlock({ pageId, content: 'Block 2' })
      const block3 = await blockStore.createBlock({ pageId, content: 'Block 3' })

      selection.anchorIds.add(block1.id)
      selection.anchorIds.add(block2.id)

      await selection.deleteSelected()

      expect(blockStore.blocks.find(b => b.id === block1.id)).toBeUndefined()
      expect(blockStore.blocks.find(b => b.id === block2.id)).toBeUndefined()
      expect(blockStore.blocks.find(b => b.id === block3.id)).toBeDefined()
    })

    test('应级联删除选中块的子块', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      // 页面留一个未被删除的顶层块：blocks.ts 的「每页至少留 1 个顶层块」闸门
      // 否则会保留被选父块（仅清空内容），干扰级联断言
      await blockStore.createBlock({ pageId, content: 'Keep' })
      const parent = await blockStore.createBlock({ pageId, content: 'Parent' })
      const child = await blockStore.createBlock({ pageId, content: 'Child', parentId: parent.id })
      const grandchild = await blockStore.createBlock({ pageId, content: 'Grandchild', parentId: child.id })

      selection.anchorIds.add(parent.id)

      await selection.deleteSelected()

      expect(blockStore.blocks.find(b => b.id === parent.id)).toBeUndefined()
      expect(blockStore.blocks.find(b => b.id === child.id)).toBeUndefined()
      expect(blockStore.blocks.find(b => b.id === grandchild.id)).toBeUndefined()
    })

    test('删除后应清空 anchorIds 选区', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      // 留一个顶层块避免「至少留一块」闸门（同上）
      await blockStore.createBlock({ pageId, content: 'Keep' })
      const block1 = await blockStore.createBlock({ pageId, content: 'Block 1' })
      const block2 = await blockStore.createBlock({ pageId, content: 'Block 2' })

      selection.anchorIds.add(block1.id)
      selection.anchorIds.add(block2.id)

      await selection.deleteSelected()
      // 选区清空是调用方契约（BlockList.vue 在 deleteSelected().then 中 clearSelection）
      selection.clearSelection()

      expect(selection.anchorIds.size).toBe(0)
    })

    test('应触发 deleteBlock 持久化', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      // 留一个顶层块避免「至少留一块」闸门（同上）
      await blockStore.createBlock({ pageId, content: 'Keep' })
      const block1 = await blockStore.createBlock({ pageId, content: 'Block 1' })
      selection.anchorIds.add(block1.id)

      const beforeCount = blockStore.blocks.length

      await selection.deleteSelected()

      expect(blockStore.blocks.length).toBe(beforeCount - 1)
      expect(blockStore.blocks.find(b => b.id === block1.id)).toBeUndefined()
    })

    test('空选区时应不执行任何删除', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      await blockStore.createBlock({ pageId, content: 'Block' })
      const beforeCount = blockStore.blocks.length

      await selection.deleteSelected()

      expect(blockStore.blocks.length).toBe(beforeCount)
    })

    test('边界条件', () => {
      const selection = useCrossBlockSelection()
      expect(selection.isBlockSelected('non-existent-id')).toBe(false)
    })
  })

  describe('边界条件', () => {
    test('computeRange 对不存在的目标块返回空集合', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block = await blockStore.createBlock({ pageId, content: 'Block' })

      selection.startTracking(block.id)

      const range = selection.computeRange('non-existent', pageId)

      expect(range.size).toBe(0)
    })

    test('toggleBlock 切换已选中的子块应只取消该分支', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block1 = await blockStore.createBlock({ pageId, content: 'Block 1' })
      const block2 = await blockStore.createBlock({ pageId, content: 'Block 2', parentId: block1.id })

      selection.toggleBlock(block1.id, pageId)
      selection.toggleBlock(block2.id, pageId)

      expect(selection.anchorIds.size).toBe(1)
      expect(selection.anchorIds.has(block1.id)).toBe(true)
      expect(selection.anchorIds.has(block2.id)).toBe(false)
    })

    test('选中不存在的块 ID 应安全处理', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block = await blockStore.createBlock({ pageId, content: 'Block' })

      selection.anchorIds.add(block.id)

      expect(selection.isBlockSelected('non-existent-id')).toBe(false)
    })
  })

  describe('selectAll', () => {
    test('全选应把页面所有 Block（含子块）固化到 anchorIds', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block1 = await blockStore.createBlock({ pageId, content: 'Block 1' })
      const block2 = await blockStore.createBlock({ pageId, content: 'Block 2' })
      const block3 = await blockStore.createBlock({ pageId, content: 'Block 3', parentId: block1.id })

      selection.selectAll(pageId)

      expect(selection.anchorIds.size).toBe(3)
      expect(selection.anchorIds.has(block1.id)).toBe(true)
      expect(selection.anchorIds.has(block2.id)).toBe(true)
      expect(selection.anchorIds.has(block3.id)).toBe(true)
    })

    test('全选应排除页面根 Block（excludeRootId）', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const root = await blockStore.createBlock({ pageId, content: 'root' })
      const child = await blockStore.createBlock({ pageId, content: 'child', parentId: root.id })

      selection.selectAll(pageId, root.id)

      expect(selection.anchorIds.has(root.id)).toBe(false)
      expect(selection.anchorIds.has(child.id)).toBe(true)
    })

    test('全选应清文本选区（互斥）', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block = await blockStore.createBlock({ pageId, content: 'Block' })
      selection.startTextTracking({ blockId: block.id, offset: 0 }, { x: 0, y: 0 })
      selection.updateTextDrag({ blockId: block.id, offset: 3 })

      selection.selectAll(pageId)

      expect(selection.textRange.value).toBeNull()
    })

    test('全选应中断进行中的拖拽态', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block = await blockStore.createBlock({ pageId, content: 'Block' })
      selection.startTracking(block.id)
      selection.isDragging.value = true
      selection.textDragAnchor.value = { blockId: block.id, offset: 0 }

      selection.selectAll(pageId)

      expect(selection.dragStartBlockId.value).toBeNull()
      expect(selection.isDragging.value).toBe(false)
      expect(selection.trackingFromFieldValue.value).toBe(false)
      expect(selection.textDragAnchor.value).toBeNull()
      expect(selection.anchorIds.has(block.id)).toBe(true)
    })

    test('全选应重置既有选区后再固化', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block1 = await blockStore.createBlock({ pageId, content: 'Block 1' })
      const block2 = await blockStore.createBlock({ pageId, content: 'Block 2' })
      selection.anchorIds.add(block1.id)

      selection.selectAll(pageId)

      expect(selection.anchorIds.has(block1.id)).toBe(true)
      expect(selection.anchorIds.has(block2.id)).toBe(true)
    })
  })

  /**
   * selectBlocks：撤销落点用的程序化写入（#109 T4）。与 selectAll 的差别是
   * 「给什么选什么」—— 不按页枚举，因为受影响块由 diff 算出。
   */
  describe('selectBlocks', () => {
    test('按给定 id 集合固化块选区（含子块 id 一并纳入）', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block1 = await blockStore.createBlock({ pageId, content: 'Block 1' })
      const block2 = await blockStore.createBlock({ pageId, content: 'Block 2' })
      const untouched = await blockStore.createBlock({ pageId, content: 'Block 3' })

      selection.selectBlocks([block1.id, block2.id])

      expect([...selection.anchorIds].sort()).toEqual([block1.id, block2.id].sort())
      expect(selection.anchorIds.has(untouched.id)).toBe(false)
      expect(selection.isBlockSelected(block1.id)).toBe(true)
    })

    test('整体替换既有选区（旧选区不被并入）', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block1 = await blockStore.createBlock({ pageId, content: 'Block 1' })
      const block2 = await blockStore.createBlock({ pageId, content: 'Block 2' })
      selection.selectAll(pageId)

      selection.selectBlocks([block2.id])

      expect(selection.anchorIds.size).toBe(1)
      expect(selection.anchorIds.has(block1.id)).toBe(false)
    })

    test('清文本选区与拖拽追踪（互斥不变量：至多一种选区）', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      const block = await blockStore.createBlock({ pageId, content: 'Block' })
      selection.startTextTracking({ blockId: block.id, offset: 0 }, { x: 0, y: 0 })
      selection.updateTextDrag({ blockId: block.id, offset: 3 })
      selection.dragStartBlockId.value = block.id

      selection.selectBlocks([block.id])

      expect(selection.textRange.value).toBeNull()
      expect(selection.dragStartBlockId.value).toBeNull()
      expect(selection.isDragging.value).toBe(false)
    })

    test('空集合归一为「无选区」（与 transition 口径一致）', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'

      await blockStore.createBlock({ pageId, content: 'Block' })
      selection.selectAll(pageId)

      selection.selectBlocks([])

      expect(selection.anchorIds.size).toBe(0)
      expect(selection.selectedIds.size).toBe(0)
    })
  })

  /**
   * 格选区（表格两段式选择的后半段）。
   *
   * 手势与几何归 TableBlock（只有它知道格坐标），本组合式只持有「哪几格被选中」，
   * 并把复制 / 删除收口成两处纯数据操作——因此可以完全脱开 DOM 验收。
   */
  describe('格选区（表格 cells selection）', () => {
    let writeTextMock: ReturnType<typeof vi.fn>

    beforeEach(() => {
      writeTextMock = vi.fn().mockResolvedValue(undefined)
      vi.stubGlobal('navigator', { clipboard: { write: vi.fn(), writeText: writeTextMock } })
    })

    afterEach(() => {
      vi.unstubAllGlobals()
    })

    async function createTable(pageId: string, rows: string[][]): Promise<string> {
      const block = await blockStore.createBlock({
        pageId,
        content: '',
        type: 'table',
        format: { table: { rows, header: true, headerAlign: 'left' } },
      })
      return block.id
    }

    function rowsOf(blockId: string): string[][] {
      const format = blockStore.getBlock(blockId)?.format as
        | { table?: { rows?: string[][] } }
        | undefined
      return format?.table?.rows ?? []
    }

    test('写入矩形后 cellSelection 可读，清空后归零（同一种选区的唯一写入口）', async () => {
      const selection = useCrossBlockSelection()
      const blockId = await createTable('page-1', [['a', 'b'], ['c', 'd']])

      selection.setCellSelection({ blockId, anchor: { row: 0, col: 0 }, head: { row: 1, col: 1 } })
      expect(selection.cellSelection.value).toEqual({
        blockId,
        anchor: { row: 0, col: 0 },
        head: { row: 1, col: 1 },
      })

      selection.clearCellSelection()
      expect(selection.cellSelection.value).toBeNull()
    })

    test('与文本选区、块选区两两互斥（判别联合保证至多一种）', async () => {
      const selection = useCrossBlockSelection()
      const pageId = 'page-1'
      const b1 = await blockStore.createBlock({ pageId, content: 'Block 1' })
      const blockId = await createTable(pageId, [['a']])

      selection.startTextTracking({ blockId: b1.id, offset: 0 }, { x: 0, y: 0 })
      selection.updateTextDrag({ blockId: b1.id, offset: 2 })
      selection.setCellSelection({ blockId, anchor: { row: 0, col: 0 }, head: { row: 0, col: 0 } })

      expect(selection.cellSelection.value?.blockId).toBe(blockId)
      expect(selection.textRange.value).toBeNull()

      selection.selectAll(pageId)

      expect(selection.anchorIds.size).toBeGreaterThan(0)
      expect(selection.cellSelection.value).toBeNull()
    })

    test('复制输出 TSV：矩形含端点，反方向拖拽先归一', async () => {
      const selection = useCrossBlockSelection()
      const blockId = await createTable('page-1', [
        ['h1', 'h2', 'h3'],
        ['a', 'b', 'c'],
        ['d', 'e', 'f'],
      ])

      // 从 (2,2) 反向拖到 (1,0)：归一为 rows 1-2 × cols 0-2
      selection.setCellSelection({ blockId, anchor: { row: 2, col: 2 }, head: { row: 1, col: 0 } })
      await selection.copyCellSelectionToClipboard('page-1')

      expect(writeTextMock).toHaveBeenCalledWith('a\tb\tc\nd\te\tf')
    })

    test('复制单格：无分隔符，行内制表符不会多出空列', async () => {
      const selection = useCrossBlockSelection()
      const blockId = await createTable('page-1', [['h'], ['solo']])

      selection.setCellSelection({ blockId, anchor: { row: 1, col: 0 }, head: { row: 1, col: 0 } })
      await selection.copyCellSelectionToClipboard('page-1')

      expect(writeTextMock).toHaveBeenCalledWith('solo')
    })

    test('删除只清所选格内容：其余格、行列数与表头不变', async () => {
      const selection = useCrossBlockSelection()
      const blockId = await createTable('page-1', [
        ['h1', 'h2'],
        ['a', 'b'],
        ['c', 'd'],
      ])

      selection.setCellSelection({ blockId, anchor: { row: 1, col: 0 }, head: { row: 1, col: 1 } })
      const removed = await selection.deleteCellSelection('page-1')

      expect(removed).toBe(true)
      expect(rowsOf(blockId)).toEqual([['h1', 'h2'], ['', ''], ['c', 'd']])
      // 删除后选区让位：格坐标已随内容变化，继续挂着只会误导下一次复制
      expect(selection.cellSelection.value).toBeNull()
    })

    test('所选格全空时不写库（避免制造一次无内容变更的保存）', async () => {
      const selection = useCrossBlockSelection()
      const blockId = await createTable('page-1', [['h'], ['']])
      const updateSpy = vi.spyOn(blockStore, 'updateBlockFormat')

      selection.setCellSelection({ blockId, anchor: { row: 1, col: 0 }, head: { row: 1, col: 0 } })
      const removed = await selection.deleteCellSelection('page-1')

      expect(removed).toBe(false)
      expect(updateSpy).not.toHaveBeenCalled()
      expect(selection.cellSelection.value).toBeNull()
    })

    test('坐标越界（DOM 缓存陈旧）：复制静默不出内容、删除返回 false', async () => {
      const selection = useCrossBlockSelection()
      const blockId = await createTable('page-1', [['a']])

      selection.setCellSelection({ blockId, anchor: { row: 0, col: 0 }, head: { row: 5, col: 5 } })

      await selection.copyCellSelectionToClipboard('page-1')
      expect(writeTextMock).not.toHaveBeenCalled()
      expect(await selection.deleteCellSelection('page-1')).toBe(false)
    })

    test('块已不在（切页 / 被删）：复制与删除都安静地失败', async () => {
      const selection = useCrossBlockSelection()
      selection.setCellSelection({
        blockId: 'ghost',
        anchor: { row: 0, col: 0 },
        head: { row: 0, col: 0 },
      })

      await selection.copyCellSelectionToClipboard('page-1')
      expect(writeTextMock).not.toHaveBeenCalled()
      expect(await selection.deleteCellSelection('page-1')).toBe(false)
    })

    test('跨页守卫：块属于别的页时不出内容', async () => {
      const selection = useCrossBlockSelection()
      const blockId = await createTable('page-other', [['a']])

      selection.setCellSelection({ blockId, anchor: { row: 0, col: 0 }, head: { row: 0, col: 0 } })
      await selection.copyCellSelectionToClipboard('page-1')

      expect(writeTextMock).not.toHaveBeenCalled()
      expect(await selection.deleteCellSelection('page-1')).toBe(false)
    })
  })

  describe('copyTextToClipboard（文本选区里的非 text 块走 v3 引用通道）', () => {
    let writeMock: ReturnType<typeof vi.fn>
    let writeTextMock: ReturnType<typeof vi.fn>

    beforeEach(() => {
      writeMock = vi.fn().mockResolvedValue(undefined)
      writeTextMock = vi.fn().mockResolvedValue(undefined)
      vi.stubGlobal('navigator', {
        clipboard: { write: writeMock, writeText: writeTextMock }
      })
      vi.stubGlobal('ClipboardItem', class {
        items: Record<string, Blob>
        constructor(items: Record<string, Blob>) {
          this.items = items
        }
      })
    })

    afterEach(() => {
      vi.unstubAllGlobals()
    })

    function writtenItem() {
      return writeMock.mock.calls[0][0][0] as { items: Record<string, Blob> }
    }

    async function writtenMimeJson() {
      return JSON.parse(await writtenItem().items[COMIND_CLIPBOARD_TYPE].text())
    }

    /** 从 a 的第 1 个字符划到 z 的末尾（跨块） */
    function dragAcross(aId: string, zId: string, zEnd: number) {
      const selection = useCrossBlockSelection()
      selection.startTextTracking({ blockId: aId, offset: 1 }, { x: 0, y: 0 })
      selection.updateTextDrag({ blockId: zId, offset: zEnd })
      return selection
    }

    test('选区含表格：表格按 id 引用（v3 + items），文本片段内联随载荷', async () => {
      const pageId = 'page-1'
      const a = await blockStore.createBlock({ pageId, content: 'aaa' })
      const table = await blockStore.createBlock({
        pageId, content: '', type: 'table',
        format: { table: { rows: [['h1', 'h2']], header: true, headerAlign: 'left' } },
      })
      const z = await blockStore.createBlock({ pageId, content: 'zzz' })

      const selection = dragAcross(a.id, z.id, 2)
      await selection.copyTextToClipboard(pageId)

      // 不再是纯文本：走的是块选区复制同一条 write 通道
      expect(writeTextMock).not.toHaveBeenCalled()
      expect(writeMock).toHaveBeenCalledTimes(1)
      const refs = await writtenMimeJson()
      expect(refs.version).toBe(3)
      expect(refs.kind).toBe('block-refs')
      expect(refs.op).toBe('copy')
      expect(refs.fromPageId).toBe(pageId)
      expect(refs.ids).toEqual([table.id])
      expect(refs.items).toHaveLength(3)
      expect(refs.items[0]).toMatchObject({ type: 'text', content: 'aa' })
      expect(refs.items[0].id).toBeUndefined()
      expect(refs.items[1]).toBe(table.id)
      expect(refs.items[2]).toMatchObject({ type: 'text', content: 'zz' })
      // 外部应用照旧拿到可读文本（表格 → TSV）
      expect(await writtenItem().items['text/plain'].text()).toBe('aa\nh1\th2\nzz')
    })

    test('纯文本选区：仍只落纯文本，不写结构化载荷', async () => {
      const pageId = 'page-1'
      const a = await blockStore.createBlock({ pageId, content: 'aaa' })
      const z = await blockStore.createBlock({ pageId, content: 'zzz' })

      const selection = dragAcross(a.id, z.id, 2)
      await selection.copyTextToClipboard(pageId)

      expect(writeMock).not.toHaveBeenCalled()
      expect(writeTextMock).toHaveBeenCalledWith('aa\nzz')
    })

    test('混合载荷粘回：整块还原为原类型，片段成为新文本块（与全选复制同一落点逻辑）', async () => {
      const pageId = 'page-1'
      const a = await blockStore.createBlock({ pageId, content: 'aaa' })
      const table = await blockStore.createBlock({
        pageId, content: '', type: 'table',
        format: { table: { rows: [['h']], header: true } },
      })
      const z = await blockStore.createBlock({ pageId, content: 'zzz' })

      const selection = dragAcross(a.id, z.id, 2)
      await selection.copyTextToClipboard(pageId)
      const refs = await writtenMimeJson()

      const forest = await blockStore.resolveClipRefs(refs)
      const pasted = await blockStore.pasteBlocksWithOp(
        forest, { pageId, anchorBlockId: z.id, fallbackParentId: null }, refs.op, refs.fromPageId,
      )

      expect(pasted.moved).toBe(false)
      expect(pasted.blocks.map(b => b.type)).toEqual(['text', 'table', 'text'])
      expect(pasted.blocks.map(b => b.content)).toEqual(['aa', '', 'zz'])
      // 新建副本：id 全部重生成，源表格原样留在原处
      expect(pasted.blocks.every(b => b.id !== table.id && b.id !== a.id && b.id !== z.id)).toBe(true)
      expect(blockStore.getBlock(table.id)?.type).toBe('table')
    })
  })
})