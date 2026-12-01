import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { ref } from 'vue'
import type { Ref } from 'vue'
import { useBlockEditorLifecycle } from './useBlockEditorLifecycle'
import { useBlockStore } from '../../../stores/blocks'
import { useEditorStore } from '../../../stores/editor'
import { usePageStore } from '../../../stores/pages'
import { usePanesStore } from '../../../stores/panes'
import { useTagsStore } from '../../../stores/tags'
import { useBlockRelationshipCleanup } from '../../../composables/useBlockRelationshipCleanup'
import type { BlockTypeEditorExposed } from '../../../types/block-type'

// useNavigateToPage 依赖 useRouter，单元测试中需 mock
// 使用 vi.hoisted 暴露 navigateToPage mock，供 handleContentClick 测试断言
const { navigateToPageMock } = vi.hoisted(() => ({
  navigateToPageMock: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('../../../composables/useNavigateToPage', () => ({
  useNavigateToPage: () => ({
    navigateToPage: navigateToPageMock
  })
}))

// ADR-0050 D7：inline `#tag` chip 点击走独立的标签导航工具（同样依赖 useRouter）
const { navigateToTagMock } = vi.hoisted(() => ({
  navigateToTagMock: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('../../../composables/useNavigateToTag', () => ({
  useNavigateToTag: () => ({
    navigateToTag: navigateToTagMock,
    navigateToTagLibrary: vi.fn().mockResolvedValue(undefined)
  })
}))

// 另一栏打开（ADR-0059）：同样依赖 useRouter/getCoreClient，mock 掉供 handleContentClick 断言
const { openPageInOtherPaneMock } = vi.hoisted(() => ({
  openPageInOtherPaneMock: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('../../../composables/useOpenPageInOtherPane', () => ({
  useOpenPageInOtherPane: () => ({
    openPageInOtherPane: openPageInOtherPaneMock
  })
}))

// useRelationshipMenu 内部依赖 useRelationshipTypes，mock 掉以隔离
// 暴露 relMenuMock 供 handleContentClick rel-type-label 测试断言
const { relMenuMock } = vi.hoisted(() => ({
  relMenuMock: {
    openSwitch: vi.fn(),
    open: vi.fn(),
    close: vi.fn(),
  }
}))

vi.mock('../../../composables/useRelationshipMenu', () => ({
  useRelationshipMenu: () => relMenuMock
}))

// 外链打开：单点收口在 utils/external-link（ADR-0069 D1），单测只断言「是否打开、
// 用什么 URL」，真实系统浏览器调用由 external-link.test.ts 覆盖。
const { openExternalUrlMock } = vi.hoisted(() => ({ openExternalUrlMock: vi.fn() }))

vi.mock('../../../utils/external-link', () => ({
  openExternalUrl: openExternalUrlMock,
}))

// useDateRefClickListener 内部调用 onMounted/onBeforeUnmount；
// 单元测试不在组件 setup 中运行，mock 掉以避免 Vue 警告。// useDateTimePickerPanel 的 open 也换为 spy —— 渲染态 date-ref 点击断言它收到的
// from/to（真实 open 会去写 editorStore.dateRefEditor，与断言无关）。
const { openDateRefPanelMock } = vi.hoisted(() => ({
  openDateRefPanelMock: vi.fn()
}))

vi.mock('../../../composables/useDateTimePickerPanel', async () => {
  const actual = await vi.importActual<typeof import('../../../composables/useDateTimePickerPanel')>(
    '../../../composables/useDateTimePickerPanel'
  )
  return {
    ...actual,
    useDateRefClickListener: vi.fn(),
    useDateTimePickerPanel: () => ({ ...actual.useDateTimePickerPanel(), open: openDateRefPanelMock }),
  }
})

// 中间拆分的 decoded→encoded 偏移换算必须走「保存同款 encode 链」的 spans 吸附
// （utils/relationship-content）。单测环境里关系类型注册表为空（label 回退成 type），
// 真实 spans 为空、换算退化为恒等 —— 无法用真实值区分「走了这条 seam」与「直通 decodedOffset」。
// 故把该 seam 换成可断言的转发桩：默认转发真实实现（不改变其它用例语义），
// 中间拆分用例里再覆写返回值以钉住路由与参数接线。
const { mapOffsetSpy, actualMapOffset } = vi.hoisted(() => ({
  mapOffsetSpy: vi.fn(),
  actualMapOffset: { fn: null as null | ((spans: unknown, offset: number, length: number) => number) }
}))

vi.mock('../../../utils/relationship-content', async () => {
  const actual = await vi.importActual<typeof import('../../../utils/relationship-content')>(
    '../../../utils/relationship-content'
  )
  actualMapOffset.fn = actual.mapDecodedOffsetToEncoded
  return {
    ...actual,
    mapDecodedOffsetToEncoded: (spans: unknown, offset: number, length: number) =>
      mapOffsetSpy(spans, offset, length)
  }
})

// selection-geometry 依赖 document.elementFromPoint / caretRangeFromPoint（jsdom 无布局），
// 桩掉它才能断言 handleContentMousedown 是否真的启动了文本选区追踪。
const { blockOffsetFromPointMock, caretBlockOffsetMock } = vi.hoisted(() => ({
  blockOffsetFromPointMock: vi.fn(),
  caretBlockOffsetMock: vi.fn()
}))

vi.mock('../../../services/selection-geometry', () => ({
  blockOffsetFromPoint: blockOffsetFromPointMock,
  caretBlockOffsetFromDomSelection: caretBlockOffsetMock,
  SELECTION_IGNORE_SELECTOR: '[data-text-selection-ignore]',
}))

describe('useBlockEditorLifecycle', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    blockOffsetFromPointMock.mockReset()
    caretBlockOffsetMock.mockReset()
    // 标签树视为已加载：兜底 tag 点击会按需 ensureLoaded，短路掉以免用例触达真 IPC
    useTagsStore().loaded = true
    // 默认转发真实实现：只有显式覆写的用例才改变换算结果
    mapOffsetSpy.mockImplementation(actualMapOffset.fn!)
  })

  function setup(selection?: {
    startTextTracking: (a: unknown, p: unknown) => void
    toggleBlock: () => void
    selectBlocks?: (ids: Iterable<string>) => void
  }) {
    const blockStore = useBlockStore()
    const editorStore = useEditorStore()
    const pageStore = usePageStore()
    const relationshipCleanup = useBlockRelationshipCleanup()

    blockStore.blocks = [{
      id: 'b1', pageId: 'p1', parentId: null, pos: 0,
      content: 'hello', format: {}, type: 'text', createdAt: 0, updatedAt: 0
    }]

    const blockId = ref('b1')
    const editorRef = ref<BlockTypeEditorExposed | null>(null)
    const cursorPos = ref(0)
    const collapsed = ref(false)

    const lifecycle = useBlockEditorLifecycle({
      blockId,
      pageId: 'p1',
      editorRef,
      cursorPos,
      collapsed,
      blockStore,
      editorStore,
      pageStore,
      relationshipCleanup,
      selection: (selection ?? null) as never
    })

    return { lifecycle, blockStore, editorStore, blockId, relationshipCleanup, cursorPos, editorRef }
  }

  describe('handleSave', () => {
    it('calls blockStore.updateBlockContent（默认 commitTags: true = 提交动作）', async () => {
      const { lifecycle, blockStore } = setup()
      const spy = vi.spyOn(blockStore, 'updateBlockContent').mockResolvedValue(undefined)
      await lifecycle.handleSave('new content')
      expect(spy).toHaveBeenCalledWith('b1', 'new content', { commitTags: true })
      // 编辑器防抖打字保存显式传 false（建签门：#f/#fo 中间态不落标签表）
      await lifecycle.handleSave('typing #f', false)
      expect(spy).toHaveBeenLastCalledWith('b1', 'typing #f', { commitTags: false })
    })
  })

  describe('handleLanguageChange', () => {
    it('calls blockStore.updateBlockFieldValues with language', async () => {
      const { lifecycle, blockStore } = setup()
      const spy = vi.spyOn(blockStore, 'updateBlockFieldValues').mockResolvedValue(undefined)
      await lifecycle.handleLanguageChange('python')
      expect(spy).toHaveBeenCalledWith('b1', { language: 'python' })
    })
  })

  describe('handleDelete', () => {
    it('空的高亮块 Backspace：清 format.callout 退回普通块，不删块、不动光标', async () => {
      const { lifecycle, blockStore, editorStore, relationshipCleanup, editorRef } = setup()
      blockStore.blocks[0].format = { callout: 'warn' }
      const updateFormat = vi.spyOn(blockStore, 'updateBlockFormat').mockResolvedValue(undefined)
      const updateContent = vi.spyOn(blockStore, 'updateBlockContent').mockResolvedValue(undefined)
      const deleteSpy = vi.spyOn(blockStore, 'deleteBlocks').mockResolvedValue(undefined)
      const cleanupSpy = vi.spyOn(relationshipCleanup, 'cleanupAfterDelete').mockResolvedValue({
        modifiedCrossPageBlocks: [],
        orphanedTargets: []
      })
      const deactivateSpy = vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      const activateSpy = vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})
      const markSaved = vi.fn()
      editorRef.value = { markSaved } as never

      await lifecycle.handleDelete()

      expect(updateFormat).toHaveBeenCalledWith('b1', { callout: undefined })
      expect(updateContent).not.toHaveBeenCalled()
      expect(deleteSpy).not.toHaveBeenCalled()
      expect(cleanupSpy).not.toHaveBeenCalled()
      expect(deactivateSpy).not.toHaveBeenCalled()
      expect(activateSpy).not.toHaveBeenCalled()
      expect(markSaved).toHaveBeenCalled()
    })

    it('clears content when no previous block', async () => {
      const { lifecycle, blockStore, editorStore } = setup()
      const updateSpy = vi.spyOn(blockStore, 'updateBlockContent').mockResolvedValue(undefined)
      vi.spyOn(blockStore, 'findPreviousBlockInTreeOrder').mockReturnValue(undefined)
      editorStore.activateBlock('b1')
      await lifecycle.handleDelete()
      expect(updateSpy).toHaveBeenCalledWith('b1', '')
    })

    it('deactivates and activates previous block when one exists', async () => {
      const { lifecycle, blockStore, editorStore, relationshipCleanup } = setup()
      const prevBlock = {
        id: 'prev', pageId: 'p1', parentId: null, pos: 0,
        content: '', format: {}, type: 'text', createdAt: 0, updatedAt: 0
      }
      blockStore.blocks.push(prevBlock as any)
      vi.spyOn(blockStore, 'findPreviousVisibleBlock').mockReturnValue(prevBlock as any)
      vi.spyOn(blockStore, 'deleteBlocks').mockResolvedValue(undefined)
      vi.spyOn(relationshipCleanup, 'cleanupAfterDelete').mockResolvedValue({
        modifiedCrossPageBlocks: [],
        orphanedTargets: []
      })
      const deactivateSpy = vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      const activateSpy = vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})
      await lifecycle.handleDelete()
      expect(deactivateSpy).toHaveBeenCalled()
      expect(relationshipCleanup.cleanupAfterDelete).toHaveBeenCalled()
      expect(activateSpy).toHaveBeenCalledWith('prev')
    })
  })

  describe('相邻无文本编辑态叶块（image / divider）：先选中，再按一次才删', () => {
    const dividerBlock = {
      id: 'd1', pageId: 'p1', parentId: null, pos: 0,
      content: '', format: {}, type: 'divider', createdAt: 0, updatedAt: 0
    }
    const imageBlock = {
      id: 'i1', pageId: 'p1', parentId: null, pos: 0,
      content: '![x](asset://img)', format: {}, type: 'image', createdAt: 0, updatedAt: 0
    }

    function setupWithNeighbor(prev: unknown, next?: unknown) {
      const selectBlocks = vi.fn()
      const ctx = setup({ startTextTracking: vi.fn(), toggleBlock: vi.fn(), selectBlocks })
      vi.spyOn(ctx.blockStore, 'findPreviousVisibleBlock').mockReturnValue(prev as never)
      vi.spyOn(ctx.blockStore, 'findNextVisibleBlock').mockReturnValue(next as never)
      ctx.editorRef.value = {
        getText: () => 'hello',
        markSaved: vi.fn(),
        cancelDebouncedSave: vi.fn(),
        focus: vi.fn(),
      } as never
      return { ...ctx, selectBlocks }
    }

    it('行首退格前邻分割线：不删线、不合并，分割线进入块选区', async () => {
      const { lifecycle, blockStore, editorStore, selectBlocks } = setupWithNeighbor(dividerBlock)
      const deleteSpy = vi.spyOn(blockStore, 'deleteBlock').mockResolvedValue(undefined)
      const mergeSpy = vi.spyOn(blockStore, 'mergeWithPrevious')
      const deactivateSpy = vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})

      await lifecycle.handleMerge()

      expect(deleteSpy).not.toHaveBeenCalled()
      expect(mergeSpy).not.toHaveBeenCalled()
      expect(deactivateSpy).toHaveBeenCalled()
      expect(selectBlocks).toHaveBeenCalledWith(['d1'])
    })

    it('行首退格前邻图片：不把正文合并进图片块，图片进入块选区', async () => {
      const { lifecycle, blockStore, selectBlocks } = setupWithNeighbor(imageBlock)
      const mergeSpy = vi.spyOn(blockStore, 'mergeWithPrevious')

      await lifecycle.handleMerge()

      expect(mergeSpy).not.toHaveBeenCalled()
      expect(selectBlocks).toHaveBeenCalledWith(['i1'])
    })

    it('空块行首退格前邻图片：先删空块，再选中图片（不再 activate 无编辑态块）', async () => {
      const { lifecycle, editorStore, relationshipCleanup, selectBlocks } = setupWithNeighbor(imageBlock)
      const cleanupSpy = vi.spyOn(relationshipCleanup, 'cleanupAfterDelete').mockResolvedValue({
        modifiedCrossPageBlocks: [],
        orphanedTargets: []
      })
      const activateSpy = vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})

      await lifecycle.handleDelete()

      expect(cleanupSpy).toHaveBeenCalledWith('p1', ['b1'])
      expect(selectBlocks).toHaveBeenCalledWith(['i1'])
      expect(activateSpy).not.toHaveBeenCalled()
    })

    it('上方段落行尾 Delete：后邻分割线进入块选区，不直接删除', async () => {
      const { lifecycle, blockStore, selectBlocks } = setupWithNeighbor(undefined, dividerBlock)
      const deleteSpy = vi.spyOn(blockStore, 'deleteBlock').mockResolvedValue(undefined)

      await lifecycle.handleDeleteNext()

      expect(deleteSpy).not.toHaveBeenCalled()
      expect(selectBlocks).toHaveBeenCalledWith(['d1'])
    })

    it('上方段落行尾 Delete：后邻图片进入块选区', async () => {
      const { lifecycle, selectBlocks } = setupWithNeighbor(undefined, imageBlock)

      await lifecycle.handleDeleteNext()

      expect(selectBlocks).toHaveBeenCalledWith(['i1'])
    })

    it('后邻不是 image/divider 时 Delete 不动任何块', async () => {
      const { lifecycle, blockStore, selectBlocks } = setupWithNeighbor(undefined, {
        ...dividerBlock, id: 'b2', type: 'text'
      })
      const deleteSpy = vi.spyOn(blockStore, 'deleteBlock').mockResolvedValue(undefined)

      await lifecycle.handleDeleteNext()

      expect(deleteSpy).not.toHaveBeenCalled()
      expect(selectBlocks).not.toHaveBeenCalled()
    })
  })

  describe('高亮快捷输入：`|` + Space', () => {
    function makeFakeEditor(text: string) {
      const chainObj = {
        deleteRange: vi.fn(() => chainObj),
        setTextSelection: vi.fn(() => chainObj),
        focus: vi.fn(() => chainObj),
        run: vi.fn(),
      }
      return {
        chainObj,
        editor: {
          state: {
            doc: {
              descendants: (cb: (n: { isText: boolean; text: string; marks: unknown[]; type: { name: string } }) => void) => {
                if (text) cb({ isText: true, text, marks: [], type: { name: 'text' } })
              },
            },
          },
          chain: vi.fn(() => chainObj),
        },
      }
    }

    it('编辑器事务删 `|` 字面并保持编辑态，落库格式设默认注意色', async () => {
      const { lifecycle, blockStore, editorStore, editorRef } = setup()
      const { editor, chainObj } = makeFakeEditor('|')
      editorRef.value = { getEditor: () => editor } as never
      const updateFormat = vi.spyOn(blockStore, 'updateBlockFormat').mockResolvedValue(undefined)
      const deactivateSpy = vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})

      await lifecycle.handleToCallout()

      expect(chainObj.deleteRange).toHaveBeenCalledWith({ from: 1, to: 2 })
      expect(chainObj.focus).toHaveBeenCalled()
      expect(deactivateSpy).not.toHaveBeenCalled()
      expect(updateFormat).toHaveBeenCalledWith('b1', { callout: 'warn' })
    })

    it('format 里遗留的模板标题声明一并清掉（目录不再认成标题）', async () => {
      const { lifecycle, blockStore, editorRef } = setup()
      blockStore.blocks[0].format = { type: 'heading', level: 2 }
      const { editor } = makeFakeEditor('|')
      editorRef.value = { getEditor: () => editor } as never
      const updateFormat = vi.spyOn(blockStore, 'updateBlockFormat').mockResolvedValue(undefined)

      await lifecycle.handleToCallout()

      expect(updateFormat).toHaveBeenCalledWith('b1', { callout: 'warn', type: undefined, level: undefined })
    })
  })

  describe('分割线：`---` 转换路径', () => {
    const dividerBlock = {
      id: 'd1', pageId: 'p1', parentId: null, pos: 0,
      content: '', format: {}, type: 'divider', createdAt: 0, updatedAt: 0
    }

    it('`---` + 回车：空段落就地转分割线，并在其后新建空段落承接光标（验收 1）', async () => {
      const { lifecycle, blockStore, editorStore } = setup()
      vi.spyOn(blockStore, 'isFirstDocumentBlock').mockReturnValue(false)
      vi.spyOn(blockStore, 'findPreviousVisibleBlock').mockReturnValue({
        ...dividerBlock, id: 'prev', type: 'text', content: '上一段'
      } as any)
      const updateContent = vi.spyOn(blockStore, 'updateBlockContent').mockResolvedValue(undefined)
      const updateType = vi.spyOn(blockStore, 'updateBlockType').mockResolvedValue(undefined)
      const insert = vi.spyOn(blockStore, 'insertAtPosition').mockResolvedValue({
        id: 'caret', pageId: 'p1', parentId: null, pos: 2000,
        content: '', format: {}, type: 'text', createdAt: 0, updatedAt: 0,
      } as any)
      const deactivate = vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      const activate = vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})

      await lifecycle.handleToDivider()

      expect(updateContent).toHaveBeenCalledWith('b1', '')
      expect(updateType).toHaveBeenCalledWith('b1', 'divider')
      expect(insert).toHaveBeenCalledWith('p1', null, '', expect.objectContaining({ id: 'b1' }), [], false)
      expect(deactivate).toHaveBeenCalled()
      // 光标不落在线上，而是其后新建的空段落首行
      expect(activate).toHaveBeenCalledWith('caret', 1)
    })
  })

  describe('handleSplit', () => {
    it('flushes pending save before splitting so store has encoded content', async () => {
      const { lifecycle, blockStore, editorStore } = setup()
      const deactivateSpy = vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      const flushSpy = vi.spyOn(blockStore, 'flushSave').mockResolvedValue(undefined)
      vi.spyOn(blockStore, 'insertBlockAtCursor').mockResolvedValue({
        id: 'b2', pageId: 'p1', parentId: null, pos: 1,
        content: '', format: {}, type: 'text', createdAt: 0, updatedAt: 0
      } as any)
      const activateSpy = vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})
      await lifecycle.handleSplit(5)
      expect(flushSpy).toHaveBeenCalledWith('b1')
      expect(deactivateSpy).toHaveBeenCalled()
      // insertBlockAtCursor 签名含子树根标记（ADR-0039）：(id, pos, collapsed, undefined, subtreeRoot)
      expect(blockStore.insertBlockAtCursor).toHaveBeenCalledWith('b1', 5, false, undefined, undefined)
      expect(activateSpy).toHaveBeenCalledWith('b2', 1)
    })

    it('converts decoded cursor offset to encoded offset for typed links with different type/label lengths', async () => {
      const { blockStore, editorStore } = setup()
      vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      vi.spyOn(blockStore, 'flushSave').mockResolvedValue(undefined)
      const insertSpy = vi.spyOn(blockStore, 'insertBlockAtCursor').mockResolvedValue({
        id: 'b2', pageId: 'p1', parentId: null, pos: 1,
        content: '', format: {}, type: 'text', createdAt: 0, updatedAt: 0
      } as any)
      vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})

      // 模拟 typed link 行尾场景：
      // block.content (encoded) = '((part-of))[[D]]sd'  (18 chars)
      // editor.getText() (decoded) = '((属于))[[D]]sd'     (13 chars)
      // 光标在 decoded 文本的行尾 (decodedOffset=13, pmPos=14)
      // 修复后：行尾时 effectivePos = encodedContent.length + 1 = 19
      // insertBlockAtCursor: textOffset = 18, contentLen = 18, isAtLineEnd = true ✅
      blockStore.blocks = [{
        id: 'b1', pageId: 'p1', parentId: null, pos: 0,
        content: '((part-of))[[D]]sd', format: {}, type: 'text', createdAt: 0, updatedAt: 0
      }]
      vi.spyOn(blockStore, 'getBlock').mockReturnValue(blockStore.blocks[0] as any)

      // 设置 editorRef mock
      const editorRef = ref({
        getText: () => '((属于))[[D]]sd',
        markSaved: () => {},
        cancelDebouncedSave: () => {},
      } as any)
      const blockId = ref('b1')
      const cursorPos = ref(0)
      const collapsed = ref(false)
      const relationshipCleanup = useBlockRelationshipCleanup()
      const lifecycle2 = useBlockEditorLifecycle({
        blockId, pageId: 'p1',
        editorRef,
        cursorPos, collapsed,
        blockStore, editorStore, pageStore: usePageStore(),
        relationshipCleanup
      })

      // 光标在 decoded 文本行尾：pmPos = 14 (13 chars + 1)
      await lifecycle2.handleSplit(14)

      // 验证传给 insertBlockAtCursor 的 effectivePos 使 textOffset >= contentLen
      const calledPos = insertSpy.mock.calls[0][1]
      const calledTextOffset = calledPos > 0 ? calledPos - 1 : 0
      const calledContentLen = blockStore.blocks[0].content.length
      expect(calledTextOffset).toBeGreaterThanOrEqual(calledContentLen)
    })

    it('纯行尾拆分（content 不变、renderSegments 有效）不 await 落库（修复 Enter 卡顿）', async () => {
      const { blockStore, editorStore } = setup()
      blockStore.blocks = [{
        id: 'b1', pageId: 'p1', parentId: null, pos: 0,
        content: 'hello', format: {}, type: 'text', createdAt: 0, updatedAt: 0,
        renderSegments: [{ start: 0, end: 5, type: 'text', value: 'hello' }]
      }]
      vi.spyOn(blockStore, 'getBlock').mockReturnValue(blockStore.blocks[0] as any)
      const flushSpy = vi.spyOn(blockStore, 'flushSave').mockResolvedValue(undefined)
      vi.spyOn(blockStore, 'insertBlockAtCursor').mockResolvedValue({
        id: 'b2', pageId: 'p1', parentId: null, pos: 1,
        content: '', format: {}, type: 'text', createdAt: 0, updatedAt: 0
      } as any)
      vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})

      // editorRef.getText() 与 content 一致 → content 不变，不触发 encode 改写
      const editorRef = ref({
        getText: () => 'hello',
        markSaved: () => {},
        cancelDebouncedSave: () => {},
      } as any)
      const blockId = ref('b1')
      const cursorPos = ref(0)
      const collapsed = ref(false)
      const relationshipCleanup = useBlockRelationshipCleanup()
      const lifecycle2 = useBlockEditorLifecycle({
        blockId, pageId: 'p1',
        editorRef, cursorPos, collapsed,
        blockStore, editorStore, pageStore: usePageStore(),
        relationshipCleanup
      })

      // 光标在行尾：pmPos = 6 (5 chars + 1)
      await lifecycle2.handleSplit(6)

      // 核心断言：行尾拆分不再 await WASM 落库，光标可立即落位
      expect(flushSpy).not.toHaveBeenCalled()
      expect(blockStore.insertBlockAtCursor).toHaveBeenCalled()
    })

    it('行首拆分：不发多余落库且 effectivePos=1', async () => {
      const { blockStore, editorStore } = setup()
      blockStore.blocks = [{
        id: 'b1', pageId: 'p1', parentId: null, pos: 0,
        content: 'hello', format: {}, type: 'text', createdAt: 0, updatedAt: 0,
        renderSegments: [{ start: 0, end: 5, type: 'text', value: 'hello' }]
      }]
      vi.spyOn(blockStore, 'getBlock').mockReturnValue(blockStore.blocks[0] as any)
      const flushSpy = vi.spyOn(blockStore, 'flushSave').mockResolvedValue(undefined)
      const insertSpy = vi.spyOn(blockStore, 'insertBlockAtCursor').mockResolvedValue({
        id: 'b2', pageId: 'p1', parentId: null, pos: 0,
        content: '', format: {}, type: 'text', createdAt: 0, updatedAt: 0
      } as any)
      vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})

      const editorRef = ref({
        getText: () => 'hello',
        markSaved: () => {},
        cancelDebouncedSave: () => {},
      } as any)
      const lifecycle2 = useBlockEditorLifecycle({
        blockId: ref('b1'), pageId: 'p1',
        editorRef,
        cursorPos: ref(0), collapsed: ref(false),
        blockStore, editorStore, pageStore: usePageStore(),
        relationshipCleanup: useBlockRelationshipCleanup()
      })

      await lifecycle2.handleSplit(1)  // 行首（decodedOffset = 0）
      expect(flushSpy).not.toHaveBeenCalled()
      expect(insertSpy.mock.calls[0][1]).toBe(1)
    })

    it('新空块（content 空、无 renderSegments）行尾拆分不 await 落库（连按回车热路径）', async () => {
      const { blockStore, editorStore } = setup()
      // Enter 建出的空块：createBlock 不产 renderSegments，且行尾拆分只 _scheduleSave 不 await 落库
      blockStore.blocks = [{
        id: 'b1', pageId: 'p1', parentId: null, pos: 0,
        content: '', format: {}, type: 'text', createdAt: 0, updatedAt: 0
      }]
      vi.spyOn(blockStore, 'getBlock').mockReturnValue(blockStore.blocks[0] as any)
      const flushSpy = vi.spyOn(blockStore, 'flushSave').mockResolvedValue(undefined)
      const insertSpy = vi.spyOn(blockStore, 'insertBlockAtCursor').mockResolvedValue({
        id: 'b2', pageId: 'p1', parentId: null, pos: 1,
        content: '', format: {}, type: 'text', createdAt: 0, updatedAt: 0
      } as any)
      vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      const activateSpy = vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})

      const editorRef = ref({
        getText: () => '',
        markSaved: () => {},
        cancelDebouncedSave: () => {},
      } as any)
      const lifecycle2 = useBlockEditorLifecycle({
        blockId: ref('b1'), pageId: 'p1',
        editorRef,
        cursorPos: ref(0), collapsed: ref(false),
        blockStore, editorStore, pageStore: usePageStore(),
        relationshipCleanup: useBlockRelationshipCleanup()
      })

      await lifecycle2.handleSplit(1)
      // 空白新块没有可回写的 renderSegments —— 不得把真实 WASM 写拉回热路径
      expect(flushSpy).not.toHaveBeenCalled()
      expect(insertSpy).toHaveBeenCalled()
      expect(activateSpy).toHaveBeenCalledWith('b2', 1)
    })

    it('拆分未完成时再次 Enter：不并发重拆原块，两次都兑现（连按不漏、不跳错块）', async () => {
      const { blockStore, editorStore } = setup()
      blockStore.blocks = [{
        id: 'b1', pageId: 'p1', parentId: null, pos: 0,
        content: 'hello', format: {}, type: 'text', createdAt: 0, updatedAt: 0,
        renderSegments: [{ start: 0, end: 5, type: 'text', value: 'hello' }]
      }]
      vi.spyOn(blockStore, 'getBlock').mockReturnValue(blockStore.blocks[0] as any)

      // 制造 in-flight 窗口：编辑器文本 ≠ store content ⇒ 同步改写 content ⇒ 清空 segments
      // ⇒ 触发 flush（真实 WASM 落库，可挂起）。此时旧编辑器仍聚焦，第二次 Enter 会在窗口内重入。
      let releaseFlush!: () => void
      const flushGate = new Promise<void>(resolve => { releaseFlush = resolve })
      const flushSpy = vi.spyOn(blockStore, 'flushSave').mockReturnValue(flushGate)

      const newB2 = { id: 'b2', pageId: 'p1', parentId: null, pos: 1, content: '', format: {}, type: 'text', createdAt: 0, updatedAt: 0 }
      const newB3 = { id: 'b3', pageId: 'p1', parentId: null, pos: 2, content: '', format: {}, type: 'text', createdAt: 0, updatedAt: 0 }
      const insertSpy = vi.spyOn(blockStore, 'insertBlockAtCursor')
        .mockResolvedValueOnce(newB2 as any)
        .mockResolvedValueOnce(newB3 as any)
      const deactivateSpy = vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      const activateSpy = vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})

      const editorRef = ref({
        getText: () => 'helloX',
        markSaved: () => {},
        cancelDebouncedSave: () => {},
      } as any)
      const lifecycle2 = useBlockEditorLifecycle({
        blockId: ref('b1'), pageId: 'p1',
        editorRef,
        cursorPos: ref(0), collapsed: ref(false),
        blockStore, editorStore, pageStore: usePageStore(),
        relationshipCleanup: useBlockRelationshipCleanup()
      })

      const p1 = lifecycle2.handleSplit(7)  // 'helloX' 行尾（pmPos = 7），卡在 flush
      const p2 = lifecycle2.handleSplit(7)  // 连按：落在 in-flight 窗口
      releaseFlush()
      await Promise.all([p1, p2])

      expect(flushSpy).toHaveBeenCalledTimes(1)          // 重入不得并发二次落库
      expect(deactivateSpy).toHaveBeenCalledTimes(1)     // 只失活一次
      expect(insertSpy).toHaveBeenCalledTimes(2)         // 两次 Enter 都兑现（不漏）
      expect(insertSpy.mock.calls[0][0]).toBe('b1')      // 第一次拆原块
      expect(insertSpy.mock.calls[1][0]).toBe('b2')      // 第二次拆新建块（而非并发重拆原块）
      expect(activateSpy).toHaveBeenLastCalledWith('b3', 1)  // 光标停在最后一次新建块
    })

    it('中间拆分（纯文本）：decoded 偏移原样换算，且不 await 落库', async () => {
      const { blockStore, editorStore } = setup()
      blockStore.blocks = [{
        id: 'b1', pageId: 'p1', parentId: null, pos: 0,
        content: 'hello', format: {}, type: 'text', createdAt: 0, updatedAt: 0,
        renderSegments: [{ start: 0, end: 5, type: 'text', value: 'hello' }]
      }]
      vi.spyOn(blockStore, 'getBlock').mockReturnValue(blockStore.blocks[0] as any)
      const flushSpy = vi.spyOn(blockStore, 'flushSave').mockResolvedValue(undefined)
      const insertSpy = vi.spyOn(blockStore, 'insertBlockAtCursor').mockResolvedValue({
        id: 'b2', pageId: 'p1', parentId: null, pos: 1,
        content: 'lo', format: {}, type: 'text', createdAt: 0, updatedAt: 0
      } as any)
      vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})

      const editorRef = ref({
        getText: () => 'hello',
        markSaved: () => {},
        cancelDebouncedSave: () => {},
      } as any)
      const lifecycle2 = useBlockEditorLifecycle({
        blockId: ref('b1'), pageId: 'p1',
        editorRef, cursorPos: ref(0), collapsed: ref(false),
        blockStore, editorStore, pageStore: usePageStore(),
        relationshipCleanup: useBlockRelationshipCleanup()
      })

      await lifecycle2.handleSplit(4)  // decodedOffset = 3：既非行首(0)也非行尾(5) ⇒ 走中间分支

      // 纯文本 encoded ≡ decoded ⇒ 换算为恒等（effectivePos = decodedOffset + 1）；
      // 且 store 内容未变 ⇒ segments 未被清 ⇒ 无需落库
      expect(insertSpy.mock.calls[0][1]).toBe(4)
      expect(flushSpy).not.toHaveBeenCalled()
    })

    it('中间拆分（typed link）：偏移经 encode 链 spans 吸附换算（非恒等）', async () => {
      const { blockStore, editorStore } = setup()
      const encodedContent = '((part-of))[[D]]sd'  // 18 chars（存储态）
      blockStore.blocks = [{
        id: 'b1', pageId: 'p1', parentId: null, pos: 0,
        content: encodedContent, format: {}, type: 'text', createdAt: 0, updatedAt: 0,
        renderSegments: [
          { start: 0, end: 16, type: 'typed_link', display_text: 'D', relationship_type: 'part-of' },
          { start: 16, end: 18, type: 'text' },
        ] as any
      }]
      vi.spyOn(blockStore, 'getBlock').mockReturnValue(blockStore.blocks[0] as any)
      const insertSpy = vi.spyOn(blockStore, 'insertBlockAtCursor').mockResolvedValue({
        id: 'b2', pageId: 'p1', parentId: null, pos: 1,
        content: '', format: {}, type: 'text', createdAt: 0, updatedAt: 0
      } as any)
      vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})
      vi.spyOn(blockStore, 'flushSave').mockResolvedValue(undefined)

      // 让编辑器文本与 store 内容一致（往返编码后不变），把断言聚焦在「中间分支的换算」本身
      const editorRef = ref({
        getText: () => encodedContent,
        markSaved: () => {},
        cancelDebouncedSave: () => {},
      } as any)
      const lifecycle2 = useBlockEditorLifecycle({
        blockId: ref('b1'), pageId: 'p1',
        editorRef, cursorPos: ref(0), collapsed: ref(false),
        blockStore, editorStore, pageStore: usePageStore(),
        relationshipCleanup: useBlockRelationshipCleanup()
      })

      const decodedOffset = 8              // 落在 typed_link 的可见文本内（非行首/行尾）
      const SEAM_RESULT = 16               // 桩返回值：encoded 偏移（真实实现会吸附到标记边界）
      mapOffsetSpy.mockReturnValue(SEAM_RESULT)

      await lifecycle2.handleSplit(decodedOffset + 1)

      // 中间分支必须把 (encode 链产出的 spans, decoded 偏移, encoded 长度) 交给吸附换算，
      // 并以返回值 + 1 作为 effectivePos —— 直通 decodedOffset 或拿 renderSegments 顶替都会被钉住
      expect(mapOffsetSpy).toHaveBeenCalledTimes(1)
      const [spans, offset, length] = mapOffsetSpy.mock.calls[0]
      expect(Array.isArray(spans)).toBe(true)
      expect(offset).toBe(decodedOffset)
      expect(length).toBe(encodedContent.length)
      expect(insertSpy.mock.calls[0][1]).toBe(SEAM_RESULT + 1)
    })

    it('拆分未兑现（未产出新块）不遗留悬挂计次：下一次 Enter 不多建块', async () => {
      const { blockStore, editorStore } = setup()
      blockStore.blocks = [{
        id: 'b1', pageId: 'p1', parentId: null, pos: 0,
        content: 'hello', format: {}, type: 'text', createdAt: 0, updatedAt: 0,
        renderSegments: [{ start: 0, end: 5, type: 'text', value: 'hello' }]
      }]
      vi.spyOn(blockStore, 'getBlock').mockReturnValue(blockStore.blocks[0] as any)
      vi.spyOn(blockStore, 'flushSave').mockResolvedValue(undefined)
      // 源块已不存在 ⇒ 拆分无法兑现
      const insertSpy = vi.spyOn(blockStore, 'insertBlockAtCursor').mockResolvedValue(null)
      vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      const activateSpy = vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})

      const editorRef = ref({
        getText: () => 'hello',
        markSaved: () => {},
        cancelDebouncedSave: () => {},
      } as any)
      const lifecycle2 = useBlockEditorLifecycle({
        blockId: ref('b1'), pageId: 'p1',
        editorRef, cursorPos: ref(0), collapsed: ref(false),
        blockStore, editorStore, pageStore: usePageStore(),
        relationshipCleanup: useBlockRelationshipCleanup()
      })

      const p1 = lifecycle2.handleSplit(6)   // 失败
      const p2 = lifecycle2.handleSplit(6)   // 连按：落在 in-flight 窗口 → 计次 +1
      await Promise.all([p1, p2])
      expect(insertSpy).toHaveBeenCalledTimes(1)   // 无锚点可续 ⇒ 不再 drain

      // 后续一次正常 Enter：计次若悬挂，这里会多 drain 一个块（3 次 insert）
      const b2 = { id: 'b2', pageId: 'p1', parentId: null, pos: 1, content: '', format: {}, type: 'text', createdAt: 0, updatedAt: 0 }
      insertSpy.mockResolvedValue(b2 as any)
      await lifecycle2.handleSplit(6)

      expect(insertSpy).toHaveBeenCalledTimes(2)
      expect(activateSpy).toHaveBeenCalledTimes(1)
      expect(activateSpy).toHaveBeenLastCalledWith('b2', 1)
    })
  })

  /**
   * 列表续行：Enter 在 `- ` / `1. ` 项里换行，新块继承标记（有序 +1）。
   *
   * 三条口径：
   * - 有正文 → 新块带下一个标记，光标落在标记之后（否则一按 Enter 就把新项的字句
   *   打在前缀里、变成 `- - foo`）；
   * - 空列表项 → 退出列表（源块去掉标记、新块不带标记）；
   * - 非列表项（含标题）→ 不干预，走原逻辑。
   */
  describe('handleSplit：列表续行', () => {
    function setupList(content: string) {
      const ctx = setup()
      const block = ctx.blockStore.blocks[0]
      block.content = content
      // 有 segments（即使为空数组）⇒ 不走「内容非空却缺 segments」的补落库热路径
      block.renderSegments = []
      vi.spyOn(ctx.blockStore, 'flushSave').mockResolvedValue(undefined)
      vi.spyOn(ctx.blockStore, 'insertBlockAtCursor').mockImplementation(async () => {
        const created = {
          id: 'b2', pageId: 'p1', parentId: null, pos: 1,
          content: '', format: {}, type: 'text', createdAt: 0, updatedAt: 0,
        }
        ctx.blockStore.blocks.push(created as never)
        return created as never
      })
      vi.spyOn(ctx.blockStore, 'updateBlockContent')
      vi.spyOn(ctx.editorStore, 'activateBlock').mockImplementation(() => {})
      return ctx
    }

    it('无序项 → 新块继承 `- `，光标落在标记之后', async () => {
      const { lifecycle, blockStore, editorStore } = setupList('- 条目')
      await lifecycle.handleSplit(5)
      expect(blockStore.blocks.find(b => b.id === 'b2')?.content).toBe('- ')
      expect(blockStore.updateBlockContent).toHaveBeenCalledWith('b2', '- ', { inlineMarks: [] })
      expect(editorStore.activateBlock).toHaveBeenCalledWith('b2', 3)
    })

    it('有序项 → 序号 +1（段首恒 1：`3. ` 是第 1 项，续行给 `2. `）', async () => {
      const { lifecycle, blockStore, editorStore } = setupList('3. 第三项')
      await lifecycle.handleSplit(8)
      // ADR-0064：段首恒 1，字面 `3.` 会在失活后归一成 `1.`，续行按推导值 +1
      expect(blockStore.blocks.find(b => b.id === 'b2')?.content).toBe('2. ')
      expect(editorStore.activateBlock).toHaveBeenCalledWith('b2', 4)
    })

    it('空列表项 → 退出列表：源块清空、新块不带标记', async () => {
      const { lifecycle, blockStore, editorStore } = setupList('- ')
      await lifecycle.handleSplit(3)
      expect(blockStore.updateBlockContent).toHaveBeenCalledWith('b1', '')
      expect(blockStore.blocks.find(b => b.id === 'b2')?.content).toBe('')
      expect(editorStore.activateBlock).toHaveBeenCalledWith('b2', 1)
    })

    it('标题不续行（标题层没有「下一个」的概念）', async () => {
      const { lifecycle, blockStore, editorStore } = setupList('# 标题')
      await lifecycle.handleSplit(5)
      expect(blockStore.updateBlockContent).not.toHaveBeenCalled()
      expect(editorStore.activateBlock).toHaveBeenCalledWith('b2', 1)
    })

    it('高亮块续行：新块带同一语义（format.callout 随创建下发）', async () => {
      const { lifecycle, blockStore } = setupList('重点')
      blockStore.blocks[0].format = { callout: 'danger' }
      await lifecycle.handleSplit(3)
      // 第 4 参是新块创建时的 format：不带的话连写几段警示要逐块重设
      expect(blockStore.insertBlockAtCursor).toHaveBeenCalledWith(
        'b1', expect.any(Number), false, { callout: 'danger' }, undefined,
      )
    })

    it('普通块续行：不下发任何 format', async () => {
      const { lifecycle, blockStore } = setupList('普通段落')
      await lifecycle.handleSplit(5)
      expect(blockStore.insertBlockAtCursor).toHaveBeenCalledWith(
        'b1', expect.any(Number), false, undefined, undefined,
      )
    })
  })

  /**
   * 跨块方向键（←/→ 与 ↑/↓ 同一条落点路径）。
   *
   * 两个曾经踩过的坑，各有一例钉住：
   * - `handleMoveLeft` 旧门 `cursorPos.value !== 0` 恒真（cursorPos 是 ProseMirror 坐标，从 1 起），
   *   一旦事件接通左键必然没反应 —— 「在块首」的判定归扩展 `endOfTextblock` 单点负责，此处不设门；
   * - 每次落点都无条件 `flushSave`（无 pending 也补跑 saveBlockTree，~34–386ms）⇒ 方向键卡顿。
   *   现改为只在「内容刚改过、renderSegments 被清空」时等落库。
   */
  describe('跨块方向键落点', () => {
    /** 上一块 / 下一块夹具（renderSegments 有效 —— 模拟加载或已落库的常态） */
    function seedNeighbour(dir: 'prev' | 'next') {
      const blockStore = useBlockStore()
      const neighbour = {
        id: dir === 'prev' ? 'prev' : 'next',
        pageId: 'p1', parentId: null, pos: dir === 'prev' ? 0 : 2,
        content: 'neighbour', format: {}, type: 'text', createdAt: 0, updatedAt: 0,
        renderSegments: [{ type: 'text', start: 0, end: 9 }],
      }
      blockStore.blocks.push(neighbour as never)
      // 跨块方向键现在走「跳过分割线」的可聚焦块导航（divider 没有光标）
      const spy = vi.spyOn(blockStore, dir === 'prev' ? 'findPreviousFocusableBlock' : 'findNextFocusableBlock')
      spy.mockReturnValue(neighbour as never)
      return neighbour
    }

    it('块首左移 → 失活并把落点交给上一块末行（不保持列）', async () => {
      const { lifecycle, editorStore } = setup()
      const prev = seedNeighbour('prev')
      const deactivateSpy = vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      const activateSpy = vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})
      const arrowSpy = vi.spyOn(editorStore, 'setArrowFocus')

      await lifecycle.handleMoveLeft()

      expect(arrowSpy).toHaveBeenCalledWith(null, 'last')
      expect(deactivateSpy).toHaveBeenCalledTimes(1)
      expect(activateSpy).toHaveBeenCalledWith(prev.id)
    })

    it('块尾右移 → 失活并把落点交给下一块首行（不保持列）', async () => {
      const { lifecycle, editorStore } = setup()
      const next = seedNeighbour('next')
      const deactivateSpy = vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      const activateSpy = vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})
      const arrowSpy = vi.spyOn(editorStore, 'setArrowFocus')

      await lifecycle.handleMoveRight()

      expect(arrowSpy).toHaveBeenCalledWith(null, 'first')
      expect(deactivateSpy).toHaveBeenCalledTimes(1)
      expect(activateSpy).toHaveBeenCalledWith(next.id)
    })

    it('内容未变（renderSegments 有效）→ 不落库直接落点（方向键卡顿回归网）', async () => {
      const { lifecycle, blockStore, editorStore } = setup()
      blockStore.blocks[0].renderSegments = [{ type: 'text', start: 0, end: 5 }] as never
      seedNeighbour('prev')
      vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})
      const flushSpy = vi.spyOn(blockStore, 'flushSave').mockResolvedValue(undefined)

      await lifecycle.handleMoveUp(10)

      expect(flushSpy).not.toHaveBeenCalled()
      expect(editorStore.deactivateBlock).toHaveBeenCalledTimes(1)
    })

    it('内容刚改过（renderSegments 被 updateBlockContent 清空）→ 先落库回写再失活', async () => {
      const { lifecycle, blockStore, editorStore } = setup()
      // 默认夹具 content='hello' 且无 renderSegments：等价「打字后 segments 已失效」
      seedNeighbour('next')
      const order: string[] = []
      vi.spyOn(blockStore, 'flushSave').mockImplementation(async () => { order.push('flush') })
      vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => { order.push('deactivate') })
      vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => { order.push('activate') })

      await lifecycle.handleMoveDown(10)

      // 失活必须排在落库之后：否则渲染态会在 segments 缺失的窗口里退回纯文本
      expect(order).toEqual(['flush', 'deactivate', 'activate'])
    })

    it('没有上一块 → 不动（文档首块块首按 ← 停在本块）', async () => {
      const { lifecycle, blockStore, editorStore } = setup()
      vi.spyOn(blockStore, 'findPreviousVisibleBlock').mockReturnValue(undefined)
      const deactivateSpy = vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})

      await lifecycle.handleMoveLeft()

      expect(deactivateSpy).not.toHaveBeenCalled()
    })
  })

  describe('handleIndent / handleOutdent', () => {
    /** 编辑器桩：只需满足 syncBlockContent（getText/getContent/markSaved）与光标读取（getEditor） */
    function attachCaretEditor(editorRef: Ref<BlockTypeEditorExposed | null>, from = 4) {
      editorRef.value = {
        getText: () => 'hello',
        getContent: () => ({ text: 'hello', marks: [] }),
        markSaved: () => {},
        getEditor: () => ({ state: { selection: { from } } }),
        focus: () => {},
        syncContent: () => {},
      } as unknown as BlockTypeEditorExposed
    }

    it('缩进后带回原光标位重激活（缺省会落到行尾）', async () => {
      const { lifecycle, blockStore, editorStore, editorRef } = setup()
      // 有 segments ⇒ 不走「内容非空却缺 segments」的补落库分支
      blockStore.blocks[0].renderSegments = []
      vi.spyOn(blockStore, 'updateBlockContent').mockResolvedValue(undefined)
      vi.spyOn(blockStore, 'indent').mockResolvedValue(undefined)
      const deactivateSpy = vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      const activateSpy = vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})
      attachCaretEditor(editorRef, 4)

      lifecycle.handleIndent()

      await vi.waitFor(() => expect(activateSpy).toHaveBeenCalledWith('b1', 4))
      expect(deactivateSpy).toHaveBeenCalled()
      expect(blockStore.indent).toHaveBeenCalledWith('b1')
    })

    it('不阻塞落库：内容没改动时不同步 flushSave（Tab 是热路径）', async () => {
      const { lifecycle, blockStore, editorStore, editorRef } = setup()
      blockStore.blocks[0].renderSegments = []
      vi.spyOn(blockStore, 'updateBlockContent').mockResolvedValue(undefined)
      const flushSpy = vi.spyOn(blockStore, 'flushSave').mockResolvedValue(undefined)
      vi.spyOn(blockStore, 'indent').mockResolvedValue(undefined)
      vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      const activateSpy = vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})
      attachCaretEditor(editorRef)

      lifecycle.handleIndent()

      await vi.waitFor(() => expect(activateSpy).toHaveBeenCalled())
      expect(flushSpy).not.toHaveBeenCalled()
    })

    it('内容刚改过（segments 缺失）才等一次落库，且排在失活之前', async () => {
      const { lifecycle, blockStore, editorStore, editorRef } = setup()
      blockStore.blocks[0].renderSegments = undefined
      vi.spyOn(blockStore, 'updateBlockContent').mockResolvedValue(undefined)
      vi.spyOn(blockStore, 'indent').mockResolvedValue(undefined)
      vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})
      attachCaretEditor(editorRef)
      const order: string[] = []
      vi.spyOn(blockStore, 'flushSave').mockImplementation(async () => { order.push('flush') })
      vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => { order.push('deactivate') })

      lifecycle.handleIndent()

      await vi.waitFor(() => expect(order).toEqual(['flush', 'deactivate']))
    })

    it('窗口期连按不丢：两次请求都进流水线，正文只同步一次', async () => {
      const { lifecycle, blockStore, editorStore, editorRef } = setup()
      blockStore.blocks[0].renderSegments = []
      const updateSpy = vi.spyOn(blockStore, 'updateBlockContent').mockResolvedValue(undefined)
      const indentSpy = vi.spyOn(blockStore, 'indent').mockResolvedValue(undefined)
      vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})
      attachCaretEditor(editorRef)

      // 上一轮还没跑完就再按一次（编辑器此刻不在 DOM 里，真实按键由捕获器补进来）
      lifecycle.handleIndent()
      lifecycle.handleIndent()

      await vi.waitFor(() => expect(indentSpy).toHaveBeenCalledTimes(2))
      expect(updateSpy).toHaveBeenCalledTimes(1)
    })
  })

  describe('handleContentMousedown', () => {
    it('saves click coords for editor positioning', () => {
      const { lifecycle, editorStore } = setup()
      const setCoordsSpy = vi.spyOn(editorStore, 'setClickCoords').mockImplementation(() => {})
      const e = {
        target: { closest: () => null },
        button: 0,
        ctrlKey: false, metaKey: false,
        clientX: 100, clientY: 200,
        preventDefault: () => {}
      } as any
      lifecycle.handleContentMousedown(e)
      expect(setCoordsSpy).toHaveBeenCalledWith(100, 200)
    })

    it('skips when clicking .block-link', () => {
      const { lifecycle, editorStore } = setup()
      const setCoordsSpy = vi.spyOn(editorStore, 'setClickCoords').mockImplementation(() => {})
      const e = {
        target: { closest: (sel: string) => sel === '.block-link' ? {} : null },
        ctrlKey: false, metaKey: false,
        clientX: 100, clientY: 200,
        preventDefault: () => {}
      } as any
      lifecycle.handleContentMousedown(e)
      expect(setCoordsSpy).not.toHaveBeenCalled()
    })

    it('skips when clicking .rel-type-label', () => {
      const { lifecycle, editorStore } = setup()
      const setCoordsSpy = vi.spyOn(editorStore, 'setClickCoords').mockImplementation(() => {})
      const e = {
        target: { closest: (sel: string) => sel === '.rel-type-label' ? {} : null },
        ctrlKey: false, metaKey: false,
        clientX: 100, clientY: 200,
        preventDefault: () => {}
      } as any
      lifecycle.handleContentMousedown(e)
      expect(setCoordsSpy).not.toHaveBeenCalled()
    })

    it('skips when clicking .date-ref', () => {
      const { lifecycle, editorStore } = setup()
      const setCoordsSpy = vi.spyOn(editorStore, 'setClickCoords').mockImplementation(() => {})
      const e = {
        target: { closest: (sel: string) => sel === '.date-ref' ? {} : null },
        ctrlKey: false, metaKey: false,
        clientX: 100, clientY: 200,
        preventDefault: () => {}
      } as any
      lifecycle.handleContentMousedown(e)
      expect(setCoordsSpy).not.toHaveBeenCalled()
    })

    it('skips when clicking .block-tag（chip 需存活到 click 才能导航，ADR-0050 D7）', () => {
      const { lifecycle, editorStore } = setup()
      const setCoordsSpy = vi.spyOn(editorStore, 'setClickCoords').mockImplementation(() => {})
      const e = {
        target: { closest: (sel: string) => sel === '.block-tag' ? {} : null },
        ctrlKey: false, metaKey: false,
        clientX: 100, clientY: 200,
        preventDefault: () => {}
      } as any
      lifecycle.handleContentMousedown(e)
      expect(setCoordsSpy).not.toHaveBeenCalled()
    })

    it('编辑态（.ProseMirror 在场）命中 .block-tag 不再提前 return —— 放行文本选区追踪', () => {
      // 块激活后 inline tag 装饰也挂着 .block-tag；守卫若照旧吞掉 mousedown，
      // 从装饰字符内起拖将无法跨块选区（ADR-0035 老 bug 形态）。
      const { lifecycle, editorStore } = setup()
      const setCoordsSpy = vi.spyOn(editorStore, 'setClickCoords').mockImplementation(() => {})
      const e = {
        target: {
          closest: (sel: string) => (sel === '.ProseMirror' || sel === '.block-tag') ? {} : null,
        },
        button: 0,
        ctrlKey: false, metaKey: false,
        clientX: 100, clientY: 200,
        preventDefault: () => {}
      } as any
      lifecycle.handleContentMousedown(e)
      expect(setCoordsSpy).toHaveBeenCalledWith(100, 200)
    })

    // ── 起点在激活块：手势必须与非激活块同构 ──
    // 旧实现「已激活的 block 交给 ProseMirror 原生处理光标定位」直接 return，
    // 文本追踪根本不启动 → ProseMirror 独占拖拽，comind 无从接管（拖不出本块）。

    /** 内容区左键 mousedown（未命中 .block-link / .rel-type-label / .date-ref） */
    function contentMousedown(): MouseEvent {
      return {
        target: { closest: () => null },
        button: 0,
        ctrlKey: false, metaKey: false,
        clientX: 10, clientY: 20,
        preventDefault: () => {}
      } as unknown as MouseEvent
    }

    it('已激活块：仍启动文本选区追踪（回归：起点在激活块内拖不出本块）', () => {
      const startTextTracking = vi.fn()
      const { lifecycle, editorStore } = setup({ startTextTracking, toggleBlock: vi.fn() })
      editorStore.activateBlock('b1')
      blockOffsetFromPointMock.mockReturnValue({ blockId: 'b1', offset: 3 })

      lifecycle.handleContentMousedown(contentMousedown())

      expect(startTextTracking).toHaveBeenCalledWith({ blockId: 'b1', offset: 3 }, { x: 10, y: 20 })
    })

    it('已激活块：不设 clickCoords —— 光标定位仍归 ProseMirror', () => {
      const { lifecycle, editorStore } = setup({ startTextTracking: vi.fn(), toggleBlock: vi.fn() })
      editorStore.activateBlock('b1')
      const setCoordsSpy = vi.spyOn(editorStore, 'setClickCoords').mockImplementation(() => {})
      blockOffsetFromPointMock.mockReturnValue(null)

      lifecycle.handleContentMousedown(contentMousedown())

      expect(setCoordsSpy).not.toHaveBeenCalled()
    })

    it('未激活块：既设 clickCoords 也启动追踪（对照组）', () => {
      const startTextTracking = vi.fn()
      const { lifecycle, editorStore } = setup({ startTextTracking, toggleBlock: vi.fn() })
      const setCoordsSpy = vi.spyOn(editorStore, 'setClickCoords').mockImplementation(() => {})
      blockOffsetFromPointMock.mockReturnValue({ blockId: 'b1', offset: 0 })

      lifecycle.handleContentMousedown(contentMousedown())

      expect(setCoordsSpy).toHaveBeenCalledWith(10, 20)
      expect(startTextTracking).toHaveBeenCalledWith({ blockId: 'b1', offset: 0 }, { x: 10, y: 20 })
    })

    // ── Ctrl/Cmd+Click：不再切块选中（手势已下线），按普通点击处理 ──

    /** ctrl+左键 mousedown；insidePageCell 模拟点在「页面」列（.source-page-cell）内 */
    function ctrlMousedown(pd: () => void = () => {}, insidePageCell = false): MouseEvent {
      return {
        target: { closest: (sel: string) => (insidePageCell && sel === '.source-page-cell' ? {} : null) },
        button: 0,
        ctrlKey: true, metaKey: false,
        clientX: 10, clientY: 20,
        preventDefault: pd
      } as unknown as MouseEvent
    }

    it('Ctrl+Click 不切块选区，也不吞掉 click（页面列分屏打开仍照常派发）', () => {
      const toggleBlock = vi.fn()
      const pd = vi.fn()
      const { lifecycle, blockStore } = setup({ startTextTracking: vi.fn(), toggleBlock })
      blockStore.blocks[0].type = 'query'

      lifecycle.handleContentMousedown(ctrlMousedown(pd, true))

      expect(toggleBlock).not.toHaveBeenCalled()
      expect(pd).not.toHaveBeenCalled()
    })

    it('普通块 Ctrl+Click → 不切块选区，走普通点击（起文本选区追踪）', () => {
      const toggleBlock = vi.fn()
      const startTextTracking = vi.fn()
      const { lifecycle } = setup({ startTextTracking, toggleBlock })
      blockOffsetFromPointMock.mockReturnValue({ blockId: 'b1', offset: 0 })

      lifecycle.handleContentMousedown(ctrlMousedown())

      expect(toggleBlock).not.toHaveBeenCalled()
      expect(startTextTracking).toHaveBeenCalled()
    })

    // ── shift+click：延伸已有文本选区（ADR-0035 D10）──

    /** shift+左键 mousedown */
    function shiftMousedown(pd: () => void = () => {}): MouseEvent {
      return {
        target: { closest: () => null },
        button: 0,
        shiftKey: true,
        ctrlKey: false, metaKey: false,
        clientX: 30, clientY: 40,
        preventDefault: pd
      } as unknown as MouseEvent
    }

    /** 带既有文本选区的 selection stub */
    function selectionWithRange() {
      return {
        textRange: { value: { anchor: { blockId: 'b1', offset: 0 }, head: { blockId: 'b1', offset: 2 } } },
        startTextTracking: vi.fn(),
        startTextExtend: vi.fn(),
        toggleBlock: vi.fn()
      }
    }

    it('已有文本选区：head 延伸到点击处并 preventDefault，不走激活路径', () => {
      const sel = selectionWithRange()
      const { lifecycle, editorStore } = setup(sel)
      const setCoordsSpy = vi.spyOn(editorStore, 'setClickCoords').mockImplementation(() => {})
      const pd = vi.fn()
      blockOffsetFromPointMock.mockReturnValue({ blockId: 'b2', offset: 4 })

      lifecycle.handleContentMousedown(shiftMousedown(pd))

      expect(sel.startTextExtend).toHaveBeenCalledWith({ blockId: 'b2', offset: 4 }, { x: 30, y: 40 })
      expect(pd).toHaveBeenCalled()
      // 延伸不是新建选区，也不激活编辑器（不重定位光标）
      expect(sel.startTextTracking).not.toHaveBeenCalled()
      expect(setCoordsSpy).not.toHaveBeenCalled()
    })

    it('无文本选区但有光标：从光标起选 + preventDefault + 失活编辑器，不走激活路径', () => {
      const sel = { textRange: { value: null }, startTextTracking: vi.fn(), startTextExtend: vi.fn(), toggleBlock: vi.fn() }
      const { lifecycle, editorStore } = setup(sel)
      const deactivateSpy = vi.spyOn(editorStore, 'deactivateBlock').mockImplementation(() => {})
      const setCoordsSpy = vi.spyOn(editorStore, 'setClickCoords').mockImplementation(() => {})
      const pd = vi.fn()
      blockOffsetFromPointMock.mockReturnValue({ blockId: 'b2', offset: 4 })
      caretBlockOffsetMock.mockReturnValue({ blockId: 'b1', offset: 2 })

      lifecycle.handleContentMousedown(shiftMousedown(pd))

      expect(sel.startTextExtend).toHaveBeenCalledWith(
        { blockId: 'b2', offset: 4 },
        { x: 30, y: 40 },
        { blockId: 'b1', offset: 2 }
      )
      expect(pd).toHaveBeenCalled()
      // 光标在激活块编辑器里：起选即失活（PM 挂载与 comind 文本选区不并存）
      expect(deactivateSpy).toHaveBeenCalled()
      expect(setCoordsSpy).not.toHaveBeenCalled()
      expect(sel.startTextTracking).not.toHaveBeenCalled()
    })

    it('无文本选区且无光标：退化为普通路径（照常启动拖拽追踪）', () => {
      const sel = { textRange: { value: null }, startTextTracking: vi.fn(), startTextExtend: vi.fn(), toggleBlock: vi.fn() }
      const { lifecycle, editorStore } = setup(sel)
      const setCoordsSpy = vi.spyOn(editorStore, 'setClickCoords').mockImplementation(() => {})
      blockOffsetFromPointMock.mockReturnValue({ blockId: 'b1', offset: 1 })
      caretBlockOffsetMock.mockReturnValue(null)

      lifecycle.handleContentMousedown(shiftMousedown())

      expect(sel.startTextTracking).toHaveBeenCalledWith({ blockId: 'b1', offset: 1 }, { x: 30, y: 40 })
      expect(sel.startTextExtend).not.toHaveBeenCalled()
      expect(setCoordsSpy).toHaveBeenCalledWith(30, 40)
    })

    it('点击处无有效偏移：不延伸、不启动普通拖拽、不 preventDefault（shift 语义下不误发）', () => {
      const sel = selectionWithRange()
      const { lifecycle } = setup(sel)
      const pd = vi.fn()
      blockOffsetFromPointMock.mockReturnValue(null)

      lifecycle.handleContentMousedown(shiftMousedown(pd))

      expect(sel.startTextExtend).not.toHaveBeenCalled()
      expect(sel.startTextTracking).not.toHaveBeenCalled()
      expect(pd).not.toHaveBeenCalled()
    })

    it('点在交互 chrome（代码块 header）上：不启动拖拽、不记录光标坐标', () => {
      const sel = { textRange: { value: null }, startTextTracking: vi.fn(), startTextExtend: vi.fn(), toggleBlock: vi.fn() }
      const { lifecycle, editorStore } = setup(sel)
      const setCoordsSpy = vi.spyOn(editorStore, 'setClickCoords').mockImplementation(() => {})
      const header: any = { closest: (s: string) => (s === '[data-text-selection-ignore]' ? header : null) }
      const e = {
        target: header,
        button: 0,
        clientX: 30,
        clientY: 40,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        preventDefault: () => {},
      } as any

      lifecycle.handleContentMousedown(e)

      expect(sel.startTextTracking).not.toHaveBeenCalled()
      expect(setCoordsSpy).not.toHaveBeenCalled()
    })
  })

  // ── 外链 chip：按下落光标 / 抬起开链接（ADR-0069 D4）──
  describe('外链 chip 打开协议', () => {
    /** 内容区鼠标事件；chipUrl 给 null 表示不是外链 chip（wiki link 用 wikiPage 模拟） */
    function chipEvent(opts: {
      chipUrl?: string | null
      wikiPage?: string
      hidden?: boolean
      inEditor?: boolean
      x?: number
      y?: number
      detail?: number
      button?: number
    } = {}): MouseEvent {
      const {
        chipUrl = 'https://example.com',
        wikiPage,
        hidden = false,
        inEditor = false,
        x = 10,
        y = 20,
        detail = 1,
        button = 0,
      } = opts
      const chipEl = chipUrl === null ? null : { dataset: { chipUrl } }
      return {
        target: {
          closest: (sel: string) => {
            if (sel === '.web-link-chip') return chipEl
            // 真实 DOM 里 chip 本身挂着 .block-link；隐藏语法格在 chip 内部
            if (sel === '.block-link') return chipEl ?? (wikiPage ? { dataset: { page: wikiPage } } : null)
            if (sel === '.pm-prefix-hidden') return hidden ? {} : null
            if (sel === '.ProseMirror') return inEditor ? {} : null
            return null
          },
        },
        button,
        detail,
        clientX: x,
        clientY: y,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        preventDefault: () => {},
      } as unknown as MouseEvent
    }

    /** 折叠选区（默认）；传入文本即「拖选/选词后抬起」 */
    function stubSelection(text = '') {
      vi.spyOn(window, 'getSelection').mockReturnValue({
        isCollapsed: text === '',
        toString: () => text,
      } as unknown as Selection)
    }

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('读态可见别名：按下仍走激活路径（落光标），抬起打开一次', () => {
      stubSelection()
      const startTextTracking = vi.fn()
      const { lifecycle, editorStore } = setup({ startTextTracking, toggleBlock: vi.fn() })
      const setCoordsSpy = vi.spyOn(editorStore, 'setClickCoords').mockImplementation(() => {})
      blockOffsetFromPointMock.mockReturnValue({ blockId: 'b1', offset: 3 })

      lifecycle.handleContentMousedown(chipEvent())
      // 旧守卫对 .block-link 直接 return，读态点 chip 永远不会激活块
      expect(setCoordsSpy).toHaveBeenCalledWith(10, 20)
      expect(startTextTracking).toHaveBeenCalled()

      lifecycle.handleContentMouseup(chipEvent())
      expect(openExternalUrlMock).toHaveBeenCalledTimes(1)
      expect(openExternalUrlMock).toHaveBeenCalledWith('https://example.com')
    })

    it('打开外链只打开一次，不做任何光标登记（恢复归 useCaretPersistence 管）', () => {
      stubSelection()
      const { lifecycle, editorStore } = setup({ startTextTracking: vi.fn(), toggleBlock: vi.fn() })

      lifecycle.handleContentMousedown(chipEvent())
      lifecycle.handleContentMouseup(chipEvent())
      expect(openExternalUrlMock).toHaveBeenCalledTimes(1)
      // 旧登记制（requestCaretRestore）已废弃，store 上不应再有该方法
      expect((editorStore as unknown as Record<string, unknown>).requestCaretRestore).toBeUndefined()
    })

    it('被门控掉的点击（拖动 / 选区）同样只走打开门控', () => {
      stubSelection('example')
      const { lifecycle } = setup({ startTextTracking: vi.fn(), toggleBlock: vi.fn() })

      lifecycle.handleContentMousedown(chipEvent({ x: 10, y: 20 }))
      lifecycle.handleContentMouseup(chipEvent({ x: 30, y: 20 }))
      expect(openExternalUrlMock).not.toHaveBeenCalled()

      lifecycle.handleContentMousedown(chipEvent())
      lifecycle.handleContentMouseup(chipEvent())
      expect(openExternalUrlMock).not.toHaveBeenCalled()
    })

    it('编辑态（.ProseMirror 在场）同样抬起打开：两态同形', () => {
      stubSelection()
      const { lifecycle, editorStore } = setup({ startTextTracking: vi.fn(), toggleBlock: vi.fn() })
      const setCoordsSpy = vi.spyOn(editorStore, 'setClickCoords').mockImplementation(() => {})
      editorStore.activateBlock('b1')

      lifecycle.handleContentMousedown(chipEvent({ inEditor: true }))
      expect(setCoordsSpy).not.toHaveBeenCalled() // 光标归 ProseMirror
      lifecycle.handleContentMouseup(chipEvent({ inEditor: true }))
      expect(openExternalUrlMock).toHaveBeenCalledWith('https://example.com')
    })

    it('按下后拖动超过 4px：算起手拖选，不打开', () => {
      stubSelection()
      const { lifecycle } = setup({ startTextTracking: vi.fn(), toggleBlock: vi.fn() })

      lifecycle.handleContentMousedown(chipEvent({ x: 10, y: 20 }))
      lifecycle.handleContentMouseup(chipEvent({ x: 30, y: 20 }))
      expect(openExternalUrlMock).not.toHaveBeenCalled()
    })

    it('抬起时已有选区（双击选词 / 拖选）：不打开', () => {
      stubSelection('example')
      const { lifecycle } = setup({ startTextTracking: vi.fn(), toggleBlock: vi.fn() })

      lifecycle.handleContentMousedown(chipEvent())
      lifecycle.handleContentMouseup(chipEvent())
      expect(openExternalUrlMock).not.toHaveBeenCalled()
    })

    it('双击的第二下（detail=2）不重复打开，且登记已被第一下消费', () => {
      stubSelection()
      const { lifecycle } = setup({ startTextTracking: vi.fn(), toggleBlock: vi.fn() })

      lifecycle.handleContentMousedown(chipEvent())
      lifecycle.handleContentMouseup(chipEvent())
      lifecycle.handleContentMousedown(chipEvent())
      lifecycle.handleContentMouseup(chipEvent({ detail: 2 }))
      expect(openExternalUrlMock).toHaveBeenCalledTimes(1)
    })

    it('点在隐藏语法格（.pm-prefix-hidden）：不算点链接，不激活也不打开', () => {
      stubSelection()
      const { lifecycle, editorStore } = setup({ startTextTracking: vi.fn(), toggleBlock: vi.fn() })
      const setCoordsSpy = vi.spyOn(editorStore, 'setClickCoords').mockImplementation(() => {})

      lifecycle.handleContentMousedown(chipEvent({ hidden: true }))
      expect(setCoordsSpy).not.toHaveBeenCalled()
      lifecycle.handleContentMouseup(chipEvent({ hidden: true }))
      expect(openExternalUrlMock).not.toHaveBeenCalled()
    })

    it('没有按下就抬起（无登记）：不打开', () => {
      stubSelection()
      const { lifecycle } = setup({ startTextTracking: vi.fn(), toggleBlock: vi.fn() })
      lifecycle.handleContentMouseup(chipEvent())
      expect(openExternalUrlMock).not.toHaveBeenCalled()
    })

    it('wiki link（.block-link 但不是 .web-link-chip）：读态仍一步跳转，不登记打开', () => {
      stubSelection()
      const { lifecycle, editorStore } = setup({ startTextTracking: vi.fn(), toggleBlock: vi.fn() })
      const setCoordsSpy = vi.spyOn(editorStore, 'setClickCoords').mockImplementation(() => {})

      lifecycle.handleContentMousedown(chipEvent({ chipUrl: null, wikiPage: 'Some Page' }))
      expect(setCoordsSpy).not.toHaveBeenCalled()
      lifecycle.handleContentMouseup(chipEvent({ chipUrl: null, wikiPage: 'Some Page' }))
      expect(openExternalUrlMock).not.toHaveBeenCalled()
    })
  })

  describe('handleContentClick', () => {
    it('navigates to page on wiki link click', () => {
      const { lifecycle } = setup()
      const link: any = {
        dataset: { page: 'MyPage' },
      }
      link.closest = (sel: string) => sel === '.block-link' ? link : null
      const e = {
        target: link,
        preventDefault: () => {},
        stopPropagation: () => {}
      } as any
      lifecycle.handleContentClick(e)
      expect(navigateToPageMock).toHaveBeenCalledWith('MyPage')
    })

    it('Ctrl+Click wiki link → openPageInOtherPane（ADR-0059）且不导航', () => {
      const { lifecycle } = setup()
      const link: any = {
        dataset: { page: 'MyPage' },
      }
      link.closest = (sel: string) => sel === '.block-link' ? link : null
      const e = {
        target: link,
        ctrlKey: true,
        metaKey: false,
        preventDefault: () => {},
        stopPropagation: () => {}
      } as any
      lifecycle.handleContentClick(e)
      expect(openPageInOtherPaneMock).toHaveBeenCalledWith('MyPage')
      expect(navigateToPageMock).not.toHaveBeenCalled()
    })

    it('外链 chip 的 click 不再打开（已上移到 mouseup，避免双开）', () => {
      // 打开协议见「外链 chip 打开协议」：click 只保留 wiki link 的页面导航
      const { lifecycle } = setup()
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
      const link: any = {
        dataset: { external: 'https://example.com' },
      }
      link.closest = (sel: string) => sel === '.block-link' ? link : null
      const e = {
        target: link,
        preventDefault: () => {},
        stopPropagation: () => {}
      } as any
      lifecycle.handleContentClick(e)
      expect(openSpy).not.toHaveBeenCalled()
      expect(openExternalUrlMock).not.toHaveBeenCalled()
    })

    it('opens relationship switch menu on rel-type-label click', () => {
      const { lifecycle } = setup()
      const relLabel: any = {
        dataset: {
          relType: 'relates',
          blockId: 'b1',
          typedFrom: '0',
          typedTo: '5'
        },
        getBoundingClientRect: () => ({
          left: 10, top: 20, bottom: 40, right: 100, width: 90, height: 20
        })
      }
      relLabel.closest = (sel: string) => sel === '.rel-type-label' ? relLabel : null
      const e = {
        target: relLabel,
        preventDefault: () => {},
        stopPropagation: () => {}
      } as any
      lifecycle.handleContentClick(e)
      expect(relMenuMock.openSwitch).toHaveBeenCalledTimes(1)
      expect(relMenuMock.openSwitch).toHaveBeenCalledWith(
        expect.objectContaining({
          currentType: 'relates',
          range: { from: 0, to: 5 },
          position: { x: 10, y: 44 }
        })
      )
    })

    it('does nothing on non-link click', () => {
      const { lifecycle } = setup()
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
      const e = {
        target: { closest: () => null },
        preventDefault: () => {},
        stopPropagation: () => {}
      } as any
      lifecycle.handleContentClick(e)
      expect(navigateToPageMock).not.toHaveBeenCalled()
      expect(openSpy).not.toHaveBeenCalled()
      expect(relMenuMock.openSwitch).not.toHaveBeenCalled()
    })

    // ── inline `#tag` chip（ADR-0050 D7）──

    /** 结构化 Tag 段渲染出的裸 chip（有 data-tag-id、无 data-page） */
    function tagChip(dataset: Record<string, string>): any {
      const chip: any = { dataset }
      chip.closest = (sel: string) => sel === '.block-tag' ? chip : null
      return chip
    }

    it('navigates to tag aggregate page on inline tag chip click', () => {
      const { lifecycle } = setup()
      const e = {
        target: tagChip({ tagId: 't-1', tagTitle: '项目' }),
        preventDefault: () => {},
        stopPropagation: () => {}
      } as any
      lifecycle.handleContentClick(e)
      expect(navigateToTagMock).toHaveBeenCalledWith('t-1')
      // 不得误入 wiki-link 分支
      expect(navigateToPageMock).not.toHaveBeenCalled()
    })

    it('no-op on tag chip without data-tag-id (渲染快照查无此 tag)', () => {
      const { lifecycle } = setup()
      const e = {
        target: tagChip({ tagTitle: '未落库' }),
        preventDefault: () => {},
        stopPropagation: () => {}
      } as any
      lifecycle.handleContentClick(e)
      expect(navigateToTagMock).not.toHaveBeenCalled()
      expect(navigateToPageMock).not.toHaveBeenCalled()
    })

    it('兜底渲染的双类名 chip（block-link + block-tag，仅 data-tag-title）→ 按标题反查进标签页，绝不建页', async () => {
      // 回归：兜底渲染（renderSegments 未就绪 / 旧数据）的 tag span 同时带 block-link，
      // 旧实现先判 .block-link → navigateToPage(标签名) → `/page/<标签名>` 守卫隐式建页。
      const { lifecycle } = setup()
      const tagsStore = useTagsStore()
      tagsStore.entries = [{
        id: 't-1', title: '项目', field_ids: [], parent_id: null,
        description: '', color: '', is_system: 0, is_preset: 0,
        created_at: 0, updated_at: 0, version: 0, deleted_at: null,
        effective_field_ids: [], descendant_ids: [],
      }] as never

      const chip: any = { dataset: { tagTitle: '项目' } }
      chip.closest = (sel: string) =>
        (sel === '.block-tag' || sel === '.block-link') ? chip : null

      lifecycle.handleContentClick({
        target: chip,
        preventDefault: () => {},
        stopPropagation: () => {}
      } as any)
      await new Promise(r => setTimeout(r, 0))

      expect(navigateToTagMock).toHaveBeenCalledWith('t-1')
      expect(navigateToPageMock).not.toHaveBeenCalled()
    })

    // ── date-ref 阅读态点击（span 由 useContentRenderer 渲染）──

    /**
     * 渲染态 date-ref span。raw 带尾随空格模拟「段范围含 pad」的真实产出
     * （键盘语义里 pad 属单元一部分，渲染态 span 连右 pad 一起盖）。
     */
    function dateRefSpanStub(dataset: Record<string, string>): any {
      const span: any = { dataset }
      span.closest = (sel: string) => {
        if (sel === '.date-ref') return span
        if (sel === '.block-text') return { querySelectorAll: () => [span] }
        return null
      }
      span.getBoundingClientRect = () => ({
        left: 10, top: 20, bottom: 40, right: 100, width: 90, height: 20
      })
      return span
    }

    it('opens date-ref panel on render-mode date-ref click（data-raw 含 pad 空格）', () => {
      const { lifecycle, blockStore } = setup()
      // 'meet @2026-07-15T14:00 📅|weekly tomorrow'：单元起点 5，序列化长度 27（📅 占 2 个 UTF-16 码元）
      blockStore.blocks[0].content = 'meet @2026-07-15T14:00 📅|weekly tomorrow'
      const e = {
        target: dateRefSpanStub({
          kind: 'schedule',
          iso: '2026-07-15T14:00',
          recurrence: 'weekly',
          leadMinutes: '0',
          raw: '@2026-07-15T14:00 📅|weekly ',
        }),
        preventDefault: () => {},
        stopPropagation: () => {}
      } as any
      lifecycle.handleContentClick(e)
      expect(openDateRefPanelMock).toHaveBeenCalledTimes(1)
      const [cfg, source] = openDateRefPanelMock.mock.calls[0]
      expect(source).toBe('content')
      expect(cfg.from).toBe(5)
      // to 用序列化单元长度（27，不含尾随 pad 空格）——曾因 raw 含空格比对失败而静默 return
      expect(cfg.to).toBe(32)
      expect(cfg.kind).toBe('schedule')
      expect(cfg.iso).toBe('2026-07-15T14:00')
    })

    it('opens date-ref panel on render-mode date-ref click（data-raw 无 pad 空格同样通过）', () => {
      const { lifecycle, blockStore } = setup()
      blockStore.blocks[0].content = 'meet @2026-07-15T14:00 📅|weekly tomorrow'
      const e = {
        target: dateRefSpanStub({
          kind: 'schedule',
          iso: '2026-07-15T14:00',
          recurrence: 'weekly',
          leadMinutes: '0',
          raw: '@2026-07-15T14:00 📅|weekly',
        }),
        preventDefault: () => {},
        stopPropagation: () => {}
      } as any
      lifecycle.handleContentClick(e)
      expect(openDateRefPanelMock).toHaveBeenCalledTimes(1)
      expect(openDateRefPanelMock.mock.calls[0][0].from).toBe(5)
      expect(openDateRefPanelMock.mock.calls[0][0].to).toBe(32)
    })
  })

  describe('handleCursorChange', () => {
    it('updates cursorPos ref', () => {
      const { lifecycle, cursorPos } = setup()
      lifecycle.handleCursorChange(42)
      expect(cursorPos.value).toBe(42)
    })
  })

  describe('handleClear', () => {
    it('calls updateBlockContent with empty string', async () => {
      const { lifecycle, blockStore } = setup()
      const spy = vi.spyOn(blockStore, 'updateBlockContent').mockResolvedValue(undefined)
      await lifecycle.handleClear()
      expect(spy).toHaveBeenCalledWith('b1', '')
    })
  })

  describe('isActive', () => {
    it('is true when editorStore.activeBlockId equals blockId', () => {
      const { lifecycle, editorStore } = setup()
      expect(lifecycle.isActive.value).toBe(false)
      editorStore.activateBlock('b1')
      expect(lifecycle.isActive.value).toBe(true)
    })

    it('双 pane 同页：只激活所属 pane 的同源块（regression）', () => {
      const blockStore = useBlockStore()
      const editorStore = useEditorStore()
      const pageStore = usePageStore()
      const relationshipCleanup = useBlockRelationshipCleanup()
      const panesStore = usePanesStore()
      blockStore.blocks = [{ id: 'b1', pageId: 'p1', parentId: null, pos: 0, content: 'x', format: {}, type: 'text', createdAt: 0, updatedAt: 0 }]
      const blockId = ref('b1')
      const editorRef = ref<BlockTypeEditorExposed | null>(null)
      const cursorPos = ref(0)
      const collapsed = ref(false)
      const mk = (paneId: string | null) => useBlockEditorLifecycle({
        blockId, pageId: 'p1', editorRef, cursorPos, collapsed,
        blockStore, editorStore, pageStore, relationshipCleanup, paneId,
      })
      const inPane1 = mk('pane-1')
      const inPane2 = mk('pane-2')

      // 在 pane-1 激活 b1：只有 pane-1 的同源块 isActive，pane-2 的不应被激活（否则抢焦点）
      panesStore.activePaneId = 'pane-1'
      editorStore.activateBlock('b1')
      expect(inPane1.isActive.value).toBe(true)
      expect(inPane2.isActive.value).toBe(false)

      // 切到 pane-2 激活同一 b1：pane-1 的同源块应回到非激活
      panesStore.activePaneId = 'pane-2'
      editorStore.activateBlock('b1')
      expect(inPane1.isActive.value).toBe(false)
      expect(inPane2.isActive.value).toBe(true)
    })
  })
})
