<script setup lang="ts">
/**
 * BlockList - 基于 TreeNode 树形结构的可拖拽 Block 列表容器
 *
 * 职责：
 * 1. 从 store 的扁平 blocks[] 构建 TreeNode 树
 * 2. 通过 <BlockDraggableList> 驱动根级渲染和拖拽
 * 3. 通过 provide 向子 Block 组件注入拖拽回调
 *
 * 架构：
 * - tree ref 是 BlockDraggableList 的 v-model 数据源（唯一渲染权威）
 * - 拖拽后 tree 已被 vue-draggable-plus 更新（update:modelValue）
 * - handleDragEnd 将 tree 变更同步回 store（parentId + pos）
 * - store 结构变更通过结构签名 watch（#118 D2）触发 syncFromStore 重建树
 */
import { EditorView } from '@codemirror/view'
import { TextSelection } from '@tiptap/pm/state'
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'

import { buildTree, syncTreeToStore } from '../composables/useBlockTree'
import type { CrossBlockSelection } from '../composables/useCrossBlockSelection'
import { useCrossBlockSelection } from '../composables/useCrossBlockSelection'
import { UNDO_FLASH_MS, useRestoreFlash } from '../composables/useRestoreFlash'
import { absorbTrailingBlock, ensureStack } from '../composables/useUndoHistory'
import { linkCrossPageMove, runUndoOrRedo } from '../composables/useUndoRestore'
import { useWebLinkChipToolbar } from '../composables/useWebLinkChipToolbar'
import { CHIP_CREATED_EVENT } from '../extensions/WebLinkChipExtension'
import {
  hasInternalClipboardHint,
  readInternalPayloadJson,
  readOsClipboardInternalJson,
} from '../services/block-clipboard'
import { parseRefsJson, readClipboardRefs } from '../services/clipboard-refs'
import { resolveClipboardPayload } from '../services/external-paste-parse'
import { onLayoutChange } from '../services/layout-change'
import { ensureWikiLinkTargets, notifyCreatedPages } from '../services/paste-ensure-wiki-targets'
import {
  firstNonPlainUnitInRange,
  NON_PLAIN_UNIT_LABEL,
  renderedOffsetToEncodedOffset,
} from '../services/render-text'
import { applyBlockSelectionGaps, blockInkRects, blockOffsetFromPoint, exposedRectCorners, mergeSelectionRects, type RectCorners, selectionClientRects, type SelectionRect } from '../services/selection-geometry'
import { normalizeTextRange, planTextRangeLinkWrap, textRangeIncludesBlockType } from '../services/text-range'
import { fetchAndApplyChipMeta } from '../services/web-link-actions'
import { useBlockStore } from '../stores/blocks'
import { useEditorStore } from '../stores/editor'
import { usePageStore } from '../stores/pages'
import type { Block, BlockClipboardOp, BlockClipPayload, TreeNode } from '../types/block'
import { type BlockAlign,blockAlignOf } from '../utils/block-align'
import { sortByDocumentOrderIds } from '../utils/block-helpers'
import { isDividerPayload } from '../utils/divider'
import { createFrameScheduler } from '../utils/frame-scheduler'
import { linkTitleRejectionHint } from '../utils/inline-link'
import {
  clearInlineMarkRange,
  type InlineMarkAttrs,
  type InlineMarkKey,
  type InlineMarkRange,
  rangeColorToken,
  rangeHasAttr,
  readInlineMarks,
  sameInlineMarks,
  setInlineMarkRange,
} from '../utils/inline-marks'
import { padUnitForContent } from '../utils/inline-unit-pad'
import { pageNameRejectionHint, validatePageName } from '../utils/page-name'
import { resolveUndoScopeBlockPage, takeOverUndoRedo } from '../utils/undo-chord'
import { webLinkUrlOf } from '../utils/web-link'
import { webLinkChipMarkdown } from '../utils/web-link-chip'
import BlockDraggableList from './Block/components/BlockDraggableList.vue'
import BlockDropIndicator from './Block/components/BlockDropIndicator.vue'
import TaskProgressBar from './Block/components/TaskProgressBar.vue'
import type { DragEndIntent } from './Block/composables/useBlockDragDrop'
import { applyDropTarget, useSharedDropIndicator } from './Block/composables/useBlockDragDrop'
import { useParentTaskStatusSync } from './Block/composables/useParentTaskStatusSync'
import { useChildTaskProgress } from './Block/composables/useTaskProgress'
import WebLinkToolbar from './Block/handlers/web-link/WebLinkToolbar.vue'
import InlineFormatToolbar from './InlineFormatToolbar.vue'

const props = defineProps<{
  /** 页面 ID，用于过滤 Block */
  pageId: string
}>()

/** 本实例渲染树根：粘贴归属判定用（KeepAlive 缓存实例的 DOM 会脱离文档） */
const rootEl = ref<HTMLElement | null>(null)

const blockStore = useBlockStore()
const editorStore = useEditorStore()
const pageStore = usePageStore()

// 落点闪烁：墨迹测量 + 状态机（#115）。timer 清理由 composable 的 onScopeDispose 承担。
const { flashRects, flashChangedBlocks, refreshFlashRects } = useRestoreFlash(() => rootEl.value)

/** 当前页面的根 Block ID */
const rootBlockId = computed(() => pageStore.getPage(props.pageId)?.blockId ?? null)

// ── 树形结构（writable ref，作为 VueDraggable 的 v-model） ──
const tree = ref<TreeNode[]>([])

// ── 从 store 构建 tree ──
function syncFromStore() {
  tree.value = buildTree(blockStore.blocks, props.pageId, rootBlockId.value)
}

// ── 根级任务进度（需求 2）：顶层 block 是页面根 block 的子 block，
//    其中含任务项（status 字段，Canceled/Archived 除外）时，进度条显示在列表顶部。
//    纯派生 computed：删除最后一个 block 后树重建为空 → 进度条自动移除（需求 4）。──
const { progress: rootTaskProgress } = useChildTaskProgress(tree)

// ── 父任务状态自动同步（需求 5）：任务 block 的子任务全完成 → 父自动 Done；
//    出现未完成子任务（含全部完成后新建）→ 父自动 Doing。防抖 watch 驱动。──
useParentTaskStatusSync(() => props.pageId)

// ── 拖拽结束：先按落位意图校正 tree（Sortable 的吸附结果不等同于判定意图），再同步回 store ──
function handleDragEnd(intent?: DragEndIntent | null) {
  if (intent) {
    applyDropTarget(tree.value, intent.draggedId, intent.target)
    // 分割线不能作为文档首块：拖到首块之前拒绝并回弹 ——
    // 树复原到 store 的既有顺序（Sortable 的 DOM 位移随重渲染弹回），且不落库。
    const dragged = blockStore.getBlock(intent.draggedId)
    if (dragged?.type === 'divider' && tree.value[0]?.block.id === intent.draggedId) {
      syncFromStore()
      shakeRejectedDrag(intent.draggedId)
      return
    }
  }
  // 搬迁影响面：新父块「获得」子节点、旧父块「可能失去」（ADR-0045 D2/D4 对账输入）
  const affected = { gained: new Set<string>(), emptied: new Set<string>() }
  const changed = syncTreeToStore(tree.value, rootBlockId.value, blockStore.blocks, undefined, affected)
  for (const id of changed) {
    blockStore.scheduleSave(id)
  }
  blockStore.reconcileCollapse(affected.emptied, affected.gained)
  // 拖动是唯一绕过 store 的跨父/换序入口 ⇒ 有序段要重排。作用域只取被碰到的父组：
  // 同级换序不会进 gained/emptied，所以还要从 changed 的块反推它们现在的父块。
  const touchedParents = new Set<string | null>()
  for (const id of changed) {
    const block = blockStore.getBlock(id)
    if (block) touchedParents.add(block.parentId)
  }
  for (const id of affected.gained) touchedParents.add(id)
  for (const id of affected.emptied) touchedParents.add(id)
  blockStore.scheduleOrderedListReindex(props.pageId, { parents: touchedParents })
}

/**
 * 拖拽被拒绝时的反馈：让该块的入口手柄轻微抖动一次。
 * 树已复原（回弹）后再取 DOM —— syncFromStore 触发的重渲染会换掉节点。
 */
function shakeRejectedDrag(blockId: string) {
  nextTick(() => {
    const icon = rootEl.value?.querySelector<HTMLElement>(
      `[data-block-id="${blockId}"] .block-entry-icon`,
    )
    if (!icon) return
    icon.classList.add('is-drop-rejected')
    setTimeout(() => icon.classList.remove('is-drop-rejected'), 320)
  })
}

// ── 末尾空块（续写入口）与底部留白单击 ──
// 页面末尾常驻恰一个空块，它是唯一的续写入口：单击底部留白把光标送进去。
// 不变量：根级末块非空 ⇒ 补一个；末块已空 ⇒ 复用。
// 恒为普通段落（不继承 ol/ul）：有序列表的序号是 content 字面前缀，若让空块参与列表，
// 序号写回会把空块变成非空，进而反复触发「补空块」，形成补块循环。
const trailingState = computed<'loading' | 'empty-page' | 'empty' | 'filled'>(() => {
  if (!blockStore.isPageFullyLoaded(props.pageId)) return 'loading'
  const last = tree.value[tree.value.length - 1]
  if (!last) {
    // store 已有块而树还没同步（setup 首拍 syncFromStore 尚未跑）不是「空页」：
    // 按 empty-page 处理会在挂载瞬间多补一个空块。等结构签名把树建起来再判。
    return blockStore.getBlocksByPage(props.pageId).length === 0 ? 'empty-page' : 'loading'
  }
  return last.block.content.trim() === '' ? 'empty' : 'filled'
})

/** 取根级末位的空块；没有就补一个（并发保护：同一拍只建一个） */
let ensuringTrailing = false
async function ensureTrailingEmptyBlock(): Promise<Block | null> {
  const last = tree.value[tree.value.length - 1]
  if (last && last.block.content.trim() === '') return last.block
  if (ensuringTrailing) return null
  ensuringTrailing = true
  try {
    const created = await blockStore.createBlock({
      pageId: props.pageId,
      parentId: rootBlockId.value,
      content: '',
      format: {},
    })
    // 程序性补块不是用户动作：只把它追加进栈顶快照，不新增可撤销的一步
    // （否则撤销一步后 redo 分支被这次补块截断，第一下 Ctrl+Z 撤掉的是用户没见过的空块）。
    absorbTrailingBlock(props.pageId, created)
    return created
  } finally {
    ensuringTrailing = false
  }
}

watch(
  trailingState,
  (state, prev) => {
    // 进页补齐：loading 落定后末块非空 / 页面为空
    // 写入后补：末块由空转实
    if (state === 'empty-page' || (state === 'filled' && prev !== 'filled')) {
      void ensureTrailingEmptyBlock()
    }
  },
  { immediate: true },
)

/**
 * 单击底部留白：光标落到末尾空块。
 * ADR-0070 D7：留白区的单击语义由本函数独占——光标恢复（D4）已把 `.block-root-list`
 * 排除在可恢复区之外，两者不再竞争同一次点击。
 */
async function handleBlankAreaClick(e: MouseEvent) {
  // 只接管落在根容器自身留白（padding-bottom）上的点击：
  // 块正文、表格、查询视图、入口胶囊等内部点击一律不抢。
  if (e.target !== rootEl.value) return
  const target = await ensureTrailingEmptyBlock()
  if (target) editorStore.activateBlock(target.id, 1)
}

/**
 * 留白按下：拦掉浏览器默认的焦点转移。
 *
 * 留白不是可聚焦元素，默认行为会在 mousedown 时把焦点交给 body。若末尾空块**本来就是**
 * 活动块，`activateBlock` 前后 `isActive` 无变化 ⇒ `focusActiveEditor` 不重跑 ⇒ 光标再也
 * 回不来（表现为「点第一次进得去，点第二次就失焦」）。焦点根本没离开过编辑器时，
 * 这里只做「什么也不发生」，反而正是想要的语义。
 *
 * 第一次点击不受影响：那时编辑器尚未激活，拦截后由 `activateBlock` 触发的 watch 正常聚焦。
 * 同理不影响其他可聚焦元素（标题输入框等）的保存——焦点最终被编辑器接管时 blur 照常派发。
 */
function handleBlankAreaMousedown(e: MouseEvent) {
  if (e.target !== rootEl.value) return
  e.preventDefault()
}

// ── 跨 Block 选区事件处理 ──
const TEXT_DRAG_THRESHOLD_PX = 4
/** 代码块卡内拖拽：离开卡片的最小位移（与文本拖拽同口径） */
const CODE_CARD_EXIT_THRESHOLD_PX = 4
/** 已移交块选区后，回退进卡片的迟滞（防止沿边界抖动导致两种模式反复切换） */
const CODE_CARD_HYSTERESIS_PX = 4

/** 本 pane 内代码块的代码内容区矩形；多 pane 同页时必须限定在本实例根节点内 */
function codeBlockContentRect(blockId: string): DOMRect | null {
  const blockEl = rootEl.value?.querySelector(`[data-block-id="${blockId}"]`) as HTMLElement | null
  const contentEl = blockEl?.querySelector('.block-content') as HTMLElement | null
  const rect = contentEl?.getBoundingClientRect() ?? null
  return rect && rect.width > 0 && rect.height > 0 ? rect : null
}

/** 点是否落在矩形内；inset 供回退方向留迟滞 */
function pointInRect(x: number, y: number, rect: DOMRect, inset = 0): boolean {
  return x >= rect.left + inset && x <= rect.right - inset
    && y >= rect.top + inset && y <= rect.bottom - inset
}

/** 指针下的块 id（留白 / 非块区域为 null） */
function blockIdAtPoint(x: number, y: number): string | null {
  const el = document.elementFromPoint(x, y)
  return (el?.closest('[data-block-id]') as HTMLElement | null)?.dataset.blockId ?? null
}

/** 块选区 = 代码块 → 指针下块 的连续范围；指针不在块上时只选代码块自身（含后代） */
function updateCodeBlockRange(anchorId: string, targetId: string | null): void {
  const target = targetId && targetId !== anchorId ? targetId : anchorId
  const range = selection.computeRange(target, props.pageId)
  selection.selectedIds.clear()
  for (const id of range) {
    selection.selectedIds.add(id)
  }
}

/**
 * 代码块内拖拽（见 useCrossBlockSelection 的 codeInnerDrag）：
 * - 卡内：选字完全归 CodeMirror，comind 不做任何选区动作；
 * - 离开卡片：移交块选区（代码块作锚点，继续随指针扩展）；
 * - 回拖进卡片：回退为 CM 选字（CM 的拖拽会话未中断）。
 */
function handleCodeInnerDragMove(e: MouseEvent): void {
  const drag = selection.codeInnerDrag.value
  if (!drag) return
  const rect = codeBlockContentRect(drag.blockId)
  if (!rect) return

  if (drag.phase === 'inner') {
    const moved = Math.hypot(e.clientX - drag.start.x, e.clientY - drag.start.y)
    if (moved < CODE_CARD_EXIT_THRESHOLD_PX || pointInRect(e.clientX, e.clientY, rect)) return
    selection.setCodeInnerDragPhase('block')
    selection.startTracking(drag.blockId)
    selection.isDragging.value = true
    updateCodeBlockRange(drag.blockId, blockIdAtPoint(e.clientX, e.clientY))
    return
  }

  if (pointInRect(e.clientX, e.clientY, rect, CODE_CARD_HYSTERESIS_PX)) {
    selection.clearTracking()
    selection.setCodeInnerDragPhase('inner')
    return
  }
  updateCodeBlockRange(drag.blockId, blockIdAtPoint(e.clientX, e.clientY))
}

/** 块选区固化后清掉代码块里 CM 的内部选区与原生选区残留（只留块高亮） */
function collapseCodeSelection(blockId: string): void {
  const blockEl = rootEl.value?.querySelector(`[data-block-id="${blockId}"]`) as HTMLElement | null
  const cmDom = blockEl?.querySelector('.cm-editor') as HTMLElement | null
  const view = cmDom ? EditorView.findFromDOM(cmDom) : null
  if (view) {
    view.dispatch({ selection: { anchor: view.state.selection.main.head } })
  }
  const sel = window.getSelection()
  if (sel && !sel.isCollapsed && sel.anchorNode && blockEl?.contains(sel.anchorNode)) {
    sel.removeAllRanges()
  }
}

function handleDocMouseMove(e: MouseEvent) {
  // 代码块内拖拽：卡内选字归 CM，离开卡片移交块选区（ADR-0035 修订）
  if (selection.codeInnerDrag.value) {
    handleCodeInnerDragMove(e)
    return
  }

  // 文本选区拖拽（内容区起点，ADR-0035 D1）
  if (selection.textDragAnchor.value) {
    if (!selection.isTextDragging.value) {
      const sp = selection.textDragStartPoint.value
      if (sp && Math.hypot(e.clientX - sp.x, e.clientY - sp.y) < TEXT_DRAG_THRESHOLD_PX) {
        return // 未超过最小位移，仍视为单击
      }
      editorStore.deactivateBlock()
    }
    const head = blockOffsetFromPoint(e.clientX, e.clientY)
    if (head) {
      selection.updateTextDrag(head)
    }
    return
  }

  // 块选区拖拽（属性区起点，ADR-0035 D6）
  if (!selection.dragStartBlockId.value) return

  const el = document.elementFromPoint(e.clientX, e.clientY)
  const blockEl = el?.closest('[data-block-id]') as HTMLElement | null
  if (!blockEl) return

  const targetId = blockEl.dataset.blockId
  if (!targetId) return

  if (!selection.isDragging.value) {
    if (targetId === selection.dragStartBlockId.value) return
    editorStore.deactivateBlock()
    selection.isDragging.value = true
  }

  const range = selection.computeRange(targetId, props.pageId)
  selection.selectedIds.clear()
  for (const id of range) {
    selection.selectedIds.add(id)
  }
}

/**
 * 最近一次点击交互的 block 及是否位于属性区。
 * 属性区/bullet 等不可聚焦元素点击后焦点落回 body，keydown 的 e.target 不再是
 * BlockList 内元素——Ctrl+Shift+A 等接管需回退到该状态判断 BlockList 上下文。
 */
let lastClickedBlockId: string | null = null

/**
 * 点击位置是否在当前块选区（anchorIds，含选中块的后代子树）内。
 * 选中区域外任意位置（页面空白、sidebar、未选中 block、留白等）点击 → 取消选中。
 */
function isInSelectedArea(target: HTMLElement): boolean {
  if (selection.anchorIds.size === 0) return false
  const blockEl = target.closest('[data-block-id]') as HTMLElement | null
  if (!blockEl) return false
  // 自身或祖先在选区中（子块属于选中块子树，视觉同高亮）
  let cur: HTMLElement | null = blockEl
  while (cur) {
    const id = cur.dataset.blockId
    if (id && selection.anchorIds.has(id)) return true
    cur = cur.parentElement?.closest('[data-block-id]') ?? null
  }
  return false
}

function handleDocMouseUp(e: MouseEvent) {
  // 行内格式工具条（Teleport 到 body）上的交互不改写选区：否则按钮的 mouseup 会被
  // 当成「点击选区外」而清掉文本选区，工具条/调色板在 click 触发前就消失。
  // 二级浮层（对齐下拉 / 取色面板）同样是 Teleport 出去的独立节点，必须一并豁免 ——
  // 少豁免一次，点「居中」时选区先被清掉，`rangeSegments` 当场变空 ⇒ 点了个寂寞。
  const toolbarTarget = e.target as HTMLElement | null
  if (toolbarTarget && typeof toolbarTarget.closest === 'function'
    && toolbarTarget.closest('.inline-format-toolbar, .floating-submenu')) {
    return
  }
  // 记录最近点击交互（供 Ctrl+Shift+A 焦点丢失到 body 时回退判断上下文）
  const mouseTarget = e.target as HTMLElement | null
  if (mouseTarget && typeof mouseTarget.closest === 'function') {
    const blockEl = mouseTarget.closest('[data-block-id]') as HTMLElement | null
    const bid = blockEl?.dataset.blockId ?? null
    if (bid && blockStore.getBlock(bid)?.pageId === props.pageId) {
      lastClickedBlockId = bid
    } else {
      // 点击非本页区域（sidebar、弹层、留白等）→ 清标记，避免误判
      lastClickedBlockId = null
    }
  }
  // 代码块内拖拽收场：按最终相位分流（块选区固化 / 卡内单击激活）
  const codeDrag = selection.codeInnerDrag.value
  if (codeDrag) {
    selection.clearCodeInnerDrag()
    if (codeDrag.phase === 'block') {
      if (selection.isDragging.value) selection.finalizeSelection()
      else selection.clearTracking()
      collapseCodeSelection(codeDrag.blockId)
      // 块全选 = 选中若干块而非编辑某块：结束编辑态（与 commitPageBlockSelection 同口径）
      editorStore.deactivateBlock()
      return
    }
    const moved = Math.hypot(e.clientX - codeDrag.start.x, e.clientY - codeDrag.start.y)
    if (moved < CODE_CARD_EXIT_THRESHOLD_PX) {
      // 未拖：沿用旧语义 —— 单击代码块进编辑态
      editorStore.activateBlock(codeDrag.blockId)
    }
    return
  }

  // 文本选区拖拽结束：固化选区
  if (selection.isTextDragging.value) {
    selection.finalizeTextDrag()
    return
  }

  // 内容区单击（未拖）：激活编辑器
  if (selection.textDragAnchor.value) {
    const blockId = selection.textDragAnchor.value.blockId
    selection.clearTextTracking()
    editorStore.activateBlock(blockId)
    return
  }

  // 块选区（属性区起点）
  if (!selection.dragStartBlockId.value) {
    const target = e.target as HTMLElement
    // 点击选中区域外任意位置 → 取消选中（页面空白、sidebar、未选中 block、留白等）。
    // shift+mouseup 豁免：shift+click 是延伸尝试（ADR-0035 D10），落空（head 无效）
    // 时应保住既有选区——与浏览器 shift+click 不因点击位置而放弃选区一致。
    if (!isInSelectedArea(target)) {
      if (selection.textRange.value && e.shiftKey) return
      if (selection.anchorIds.size > 0) selection.clearSelection()
      if (selection.textRange.value) selection.clearTextSelection()
    }
    return
  }

  if (selection.isDragging.value) {
    selection.finalizeSelection()
  } else {
    const blockId = selection.dragStartBlockId.value
    const fromFieldValue = selection.trackingFromFieldValue.value
    selection.clearTracking()
    // 字段区起点（ADR-0035 D6）只做块选区，单击不激活编辑器
    if (!fromFieldValue) {
      editorStore.activateBlock(blockId)
    }
  }
}

/** 事件目标是否在侧边栏内（sidebar 是导航区，BlockList 的全局键盘/粘贴接管均不生效） */
function isInSidebar(e: { target: EventTarget | null }): boolean {
  const target = e.target as HTMLElement | null
  return !!target && typeof target.closest === 'function' && !!target.closest('.sidebar-wrapper')
}

/**
 * 事件目标是否在可编辑输入区（input/textarea/非 TipTap contenteditable）内。
 * 这些区域保留控件自身的键盘/粘贴默认行为（全选文本、删字符、粘贴文本），
 * 不被 BlockList 的主文档接管劫持（如 SearchPanel 搜索框、BlockTaskItem 编辑、PageItem 重命名）。
 * TipTap 编辑区（.ProseMirror）不豁免——Ctrl+Shift+A/Backspace 等由 BlockList 接管。
 */
function isInEditableInput(e: { target: EventTarget | null }): boolean {
  const target = e.target as HTMLElement | null
  if (!target || typeof target.closest !== 'function') return false
  if (target.closest('input, textarea')) return true
  const editable = target.closest('[contenteditable="true"]') as HTMLElement | null
  return !!editable && !editable.closest('.ProseMirror')
}

/** 选中的块是否为「无编辑态块」（当前仅 image）。
 * 这类块被选中时会走 activateBlock，但无真实编辑器，
 * 其 Enter/Tab 不会被编辑器 keymap 拦截，需在文档级兜底处理。 */
function isNoEditTextBlock(id: string): boolean {
  const b = blockStore.blocks.find((x) => x.id === id)
  return !!b && b.type === 'image'
}

/**
 * 按当前选区类型复制（文本选区优先——两类选区互斥，只会命中其一）；无选区时不做任何事。
 * Ctrl+C 与 Ctrl+X 共用同一分流，保证复制口径单源。
 */
/**
 * 复制/剪切选中块到剪贴板。
 * 块选区走块剪贴板（`op` 决定粘贴时能否搬移，ADR-0025 D4b）；文本选区只有纯文本，无意图可言。
 */
function copySelectionToClipboard(op: 'cut' | 'copy' = 'copy'): void {
  if (selection.textRange.value) selection.copyTextToClipboard(props.pageId)
  else if (selection.anchorIds.size > 0) void selection.copyToClipboard(op)
}

/**
 * 多选删除的落点（#122）：上方相邻第一个 > 下方相邻第一个 > null（无邻居时由
 * 调用方的「保留最后一块」兜底，即优先级里的「最后一个空 block」）。
 *
 * 必须在删除**前**解析：删除后 blocks 里已无被删块，无从判断相邻关系。
 * 邻居判定复用 store 的可见块导航（findPrevious/NextVisibleBlock，ADR-0045 折叠口径），
 * 与单块 Backspace 删除（useBlockEditorLifecycle.handleDelete）同源；连续多选时
 * 邻居本身可能也在选中集里，故逐级跳过直到找着一个不会被删的块。
 */
function resolveDeleteLandingId(selected: string[]): string | null {
  if (selected.length === 0) return null
  const selectedSet = new Set(selected)
  const ordered = sortByDocumentOrderIds(selected, blockStore.blocks)
  // 上：从文档序首个被删块往上，跳过同样被删的
  let cursor: string | undefined = ordered[0]
  while (cursor) {
    const prev = blockStore.findPreviousVisibleBlock(cursor)
    if (!prev) break
    if (!selectedSet.has(prev.id)) return prev.id
    cursor = prev.id
  }
  // 下：从文档序最后一个被删块往下，同上
  cursor = ordered[ordered.length - 1]
  while (cursor) {
    const next = blockStore.findNextVisibleBlock(cursor)
    if (!next) break
    if (!selectedSet.has(next.id)) return next.id
    cursor = next.id
  }
  return null
}

/**
 * 块选区删除编排：Backspace/Delete 与 Ctrl+X 共用同一落库路径。
 * 乐观过滤 + 延迟落库 + 全选删除的保留块兜底（原 Backspace 分支原样上提）。
 *
 * `typedText`：选中态直接打字时带上的那一笔字符。寄存必须发生在「激活落点」之后、
 * 且仅在真的有落点可激活时 —— 没有落点的删除不该把字符留给下一次无关激活。
 */
async function deleteSelectedBlocks(typedText?: string): Promise<void> {
  const selected = [...selection.anchorIds]
  // 落点须在删除前解析（删除后已无从判断相邻关系）
  const landingId = resolveDeleteLandingId(selected)
  // 同步：仅 tree 过滤（store 保留，cleanupAfterDelete 需要这些块数据）
  // 乐观过滤也守「至少留一块」：若移除选中会让 tree 空，则保留最后一块
  // （与 store deleteBlocks 闸门一致），避免瞬时空屏；其内容随后由 store 清空。
  const remaining = tree.value.filter(node => !selected.includes(node.id))
  let keptId: string | null = null
  if (remaining.length > 0) {
    tree.value = remaining
  } else if (tree.value.length > 0) {
    // 全选删除：保留文档序最后一块（store 会清空其内容），待删除完成后激活它
    keptId = tree.value[tree.value.length - 1].id
    tree.value = [tree.value[tree.value.length - 1]]
  } else {
    tree.value = []
  }
  // paint 完成后才从 store 删除（含 cleanupAfterDelete 的 cross-page link 降级）
  setTimeout(() => {
    selection.deleteSelected().then(async () => {
      if (keptId) {
        // 全选删除后页面只剩被保留的空 block：清选区并进入编辑态，光标落其内便于续写
        selection.clearSelection()
        if (editorStore.activeBlockId === keptId) {
          // 保留块正处编辑态（用户通常就在其中一块里按的 Ctrl+Shift+A）：activateBlock
          // 对已激活块是 no-op，挂载中的编辑器有两条残留路径——
          // ① PM 选区（Ctrl+A 的 Text/AllSelection）映射穿过整篇替换后仍是全选 ⇒
          //    原生 ::selection 罩住清空后的空行 = 行首紫带（2026-10-22 用户截图）；
          // ② 在途打字防抖 / 卸载保存会把尚未落库的旧正文写回（实测删除后旧内容复活）。
          // 先把 PM 文档同步为 store 终值并折叠选区（此后卸载保存与防抖读到空串，无写回），
          // 再走失活→nextTick→重激活强制重挂载（与 handleBackspaceEmpty 同款配方）：
          // 新编辑器从 store 初始化，focusActiveEditor 折叠光标到行首。
          const ae = editorStore.activeEditor
          if (ae && typeof ae.commands?.setContent === 'function') {
            const finalContent = blockStore.getBlock(keptId)?.content ?? ''
            ae.commands.setContent(finalContent)
            ae.commands.setTextSelection(1)
          }
          editorStore.deactivateBlock()
          await nextTick()
        }
        editorStore.activateBlock(keptId, 1)
        // 字符在激活之后同一 tick 寄存：落点编辑器要等 nextTick + rAF 才挂载，
        // 消费端（Block 的 focusActiveEditor）一定晚于这里，不存在丢字。
        if (typedText) editorStore.setPendingTypedText(typedText)
      } else if (landingId) {
        // 常规多选删除：激活邻近块（上优先，其次下），与单块 Backspace 同口径（不带光标位）
        selection.clearSelection()
        editorStore.activateBlock(landingId)
        if (typedText) editorStore.setPendingTypedText(typedText)
      }
    })
  }, 0)
}

/**
 * 收口 PM 原生删除（Ctrl+A 全文档 AllSelection）后残留的非折叠选区。
 *
 * PM 的 AllSelection 在整篇替换后映射仍是一段非折叠区间（实测删除后 1.5s 仍
 * `isCollapsed === false`，矩形覆盖整行）⇒ 浏览器按 `::selection` 在清空后的空段落
 * 上画整行色带（2026-10-22 用户截图）。仅当 PM 选区确实非折叠时才动作——
 * 常规块内文本删除后 PM 自身已折叠，此函数届时是 no-op。
 */
function collapseResidualNativeSelection() {
  const ae = editorStore.activeEditor
  if (!ae || ae.isDestroyed) return
  const { state, view } = ae
  const pmSel = state?.selection
  if (!pmSel || pmSel.empty || !view) return
  // 折到映射后的区间末端（钳进文档范围，避免越界位置抛错）
  const to = Math.min(pmSel.to, state.doc.content.size)
  if (to < 0) return
  // 走 PM 事务而非 commands.setTextSelection：后者会触发 scrollIntoView，
  // 在无布局环境（jsdom 单测）抛 getClientRects（既有约定见 DateRefExtension）。
  try {
    view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(to))))
  } catch {
    // 位置失效（极端并发改写）时退化为 DOM 层折叠，至少消掉可见色带
    const domSel = window.getSelection()
    if (domSel && !domSel.isCollapsed) domSel.collapseToEnd()
  }
}

/**
 * 是否为「会打进正文」的按键：单字符键且不带 Ctrl/Cmd/Alt（Shift 允许 —— 大写与符号
 * 都靠它）。空格也算：选中态下浏览器默认拿它滚页面，必须一并接管。
 * Enter/Tab/Esc/方向键/Backspace 的 `key` 长度 > 1，自然排除。
 */
function isTypeableKey(e: KeyboardEvent): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return false
  return e.key.length === 1
}

async function handleDocKeyDown(e: KeyboardEvent) {
  if (isInSidebar(e)) return
  // 输入框内 Backspace/Ctrl+C 保留控件自身行为（如搜索框、重命名输入）
  if (isInEditableInput(e)) return
  // 非 Ctrl/Cmd+V 键击一律清 Shift+V 标志，避免 keydown 后 paste 未触发导致残留污染
  if ((e.key === 'v' || e.key === 'V') && (e.ctrlKey || e.metaKey)) {
    pasteShiftHeld = e.shiftKey
  } else {
    pasteShiftHeld = false
  }
  // Ctrl/Cmd+K = 把当前文本选区包成外链（ADR-0071）。
  // 编辑态在 Editor 的 wrapper 上就被拦下并 stopPropagation，走不到这里；
  // 这一支只服务渲染态（编辑器已失活）的单块文本选区。
  const isLinkKey = (e.key === 'k' || e.key === 'K') && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey
  if (isLinkKey) {
    if (!linkState.value?.enabled) return
    e.preventDefault()
    e.stopPropagation()
    toolbarRef.value?.openLinkEditor()
    return
  }
  // 选中态下直接打字 = 「先删除选区，再在落点续写」。
  // 块选区与跨块文本选区都不是编辑态（焦点在 body），不接管的话字符无声消失 ——
  // 表现就是「选中了一块，敲键盘毫无反应」。删除是异步的（要等落点编辑挂载 + 聚焦），
  // 字符无处可落，等落点激活后寄存到 editorStore，由 `focusActiveEditor` 挂载后补写。
  // IME 起手键（Process / keyCode 229）的字符进不了组词，只做删除 + 激活：
  // 光标就此落下，后续输入正常进编辑器，代价是这一下没有字。
  if (isTypeableKey(e) || e.isComposing || e.keyCode === 229) {
    const typed = isTypeableKey(e) ? e.key : ''
    if (selection.textRange.value) {
      e.preventDefault()
      const deleted = await selection.deleteTextSelection(props.pageId)
      if (deleted) {
        editorStore.activateBlock(deleted.id, deleted.cursorPos)
        if (typed) editorStore.setPendingTypedText(typed)
      }
      return
    }
    if (selection.anchorIds.size > 0) {
      e.preventDefault()
      await deleteSelectedBlocks(typed)
      return
    }
  }
  // Ctrl/Cmd+X（不带 Shift/Alt）：剪切的字面授权只有这一 chord，其余组合交还原生行为
  const isCutKey = (e.key === 'x' || e.key === 'X') && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey
  if (e.key === 'Backspace' || e.key === 'Delete' || isCutKey) {
    // 键盘删除/剪切分派表：{Backspace, Delete, Ctrl+X} × {格选区, 文本选区, 块选区}（#95 / #96）。
    // 格选区最具体，先判——表格是原子块，选中即清空格内容（表结构不变）。
    if (selection.cellSelection.value) {
      e.preventDefault()
      if (isCutKey) await selection.copyCellSelectionToClipboard(props.pageId)
      await selection.deleteCellSelection(props.pageId)
      return
    }
    if (isCutKey) copySelectionToClipboard('cut')
    if (selection.textRange.value) {
      e.preventDefault()
      const deleted = await selection.deleteTextSelection(props.pageId)
      // 裁剪/合并后的落点：光标就地进编辑态，可直接接着打字
      if (deleted) editorStore.activateBlock(deleted.id, deleted.cursorPos)
      return
    }
    const selected = [...selection.anchorIds]
    if (selected.length > 0) {
      e.preventDefault()
      await deleteSelectedBlocks()
      return
    }
    // 无 comind 选区：Backspace/Delete 交 PM 原生处理（Ctrl+A 全文档 AllSelection 亦走此路）。
    // PM 删除后 AllSelection 映射穿过整篇替换仍非折叠 ⇒ 原生 ::selection 罩住清空后的空段落，
    // 画出整行色带（2026-10-22 用户截图）。PM 事务落地后把选区折到末尾收口。
    requestAnimationFrame(collapseResidualNativeSelection)
  }
  if (e.key === 'Escape') {
    // 格选区（表格原子块）：先撤选区，并把仍处编辑态的表格退回渲染态。
    // 出格那刻格内 textarea 已失焦（否则输入法工具栏会一直闪），格内 Esc 收不到，
    // 退出编辑只能在这里收口，与格内 Esc 同口径。
    if (selection.cellSelection.value) {
      const { blockId } = selection.cellSelection.value
      selection.clearCellSelection()
      if (editorStore.activeBlockId === blockId) editorStore.deactivateBlock()
      return
    }
    // 无格选区：Esc 层层退出——先撤跨块/文本选区；原本就没有选区时，退出块激活。
    // （ADR-0070：点块外空白不再取消激活，Esc 是唯一的键盘退出出口，必须在这里补上。）
    const hadCrossSelection = selection.anchorIds.size > 0
    selection.clearSelection()
    selection.clearTextSelection()
    if (!hadCrossSelection && editorStore.activeBlockId) {
      editorStore.clearLastEditPoint()
      editorStore.deactivateBlock()
    }
    return
  }
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    // 分割线选中态 + 方向键：退出块选区，把光标交给相邻可聚焦块。
    // 分割线没有文本光标，选中态是它唯一的落点；方向键是「接着写」的键盘近路
    //（与点击热区上下 6px 边缘同一语义）。
    const ordered = sortByDocumentOrderIds([...selection.anchorIds], blockStore.blocks)
    if (ordered.length === 1) {
      const block = blockStore.getBlock(ordered[0])
      if (block?.type === 'divider') {
        e.preventDefault()
        const target = e.key === 'ArrowDown'
          ? blockStore.findNextFocusableBlock(block.id)
          : blockStore.findPreviousFocusableBlock(block.id)
        if (target) {
          selection.clearSelection()
          selection.clearTextSelection()
          if (e.key === 'ArrowDown') editorStore.activateBlock(target.id, 1)
          else editorStore.activateBlock(target.id)
        }
        return
      }
    }
  }
  if (e.key === 'Enter') {
    // 跨块选区态下按 Enter：在当前选中块【上方】插入空文本块并聚焦。
    // image/embed 等无编辑态块无法用行内 Enter 建块，此分支补齐该路径
    // （首块为 image 时也能在其上方新建 block）。
    const ordered = sortByDocumentOrderIds([...selection.anchorIds], blockStore.blocks)
    if (ordered.length > 0 && isNoEditTextBlock(ordered[0])) {
      e.preventDefault()
      const newBlock = await blockStore.insertBlockAtCursor(ordered[0], 1, false)
      if (newBlock) {
        selection.clearSelection()
        selection.clearTextSelection()
        editorStore.activateBlock(newBlock.id, 1)
      }
      return
    }
  }
  if (e.key === 'Tab') {
    // 与普通文本 block 一致：Tab=缩进，Shift-Tab=反缩进。
    // 文本块在编辑器内由 EnterAsBlockExtension 处理；无编辑态块（image/embed 等）
    // 选中后无激活编辑器，Tab 落到此处，按选中的块缩进/反缩进。
    const ordered = sortByDocumentOrderIds([...selection.anchorIds], blockStore.blocks)
    if (ordered.length > 0 && isNoEditTextBlock(ordered[0])) {
      e.preventDefault()
      if (e.shiftKey) {
        await blockStore.outdent(ordered[0])
      } else {
        await blockStore.indent(ordered[0])
      }
      return
    }
  }
  if ((e.key === 'c' || e.key === 'C') && (e.ctrlKey || e.metaKey)) {
    // 格选区优先（表格原子块 → TSV），其次文本选区、块选区（三者互斥，只会命中其一）
    if (selection.cellSelection.value) {
      e.preventDefault()
      void selection.copyCellSelectionToClipboard(props.pageId)
      return
    }
    if (selection.textRange.value || selection.anchorIds.size > 0) {
      e.preventDefault()
      copySelectionToClipboard()
    }
  }
}

/**
 * 捕获阶段拦截 Ctrl/Cmd+Shift+A：在 ProseMirror（TipTap）处理之前把整页块固化为块选区。
 * 纯 Ctrl/Cmd+A **不**在此拦截 —— 交还 TipTap 原生行为（块内全文选择，再按一次选全文档），
 * 即「还原为原来的 tiptap 内部行为」。
 * 仅处理 BlockList 区域：命中本页块（激活块 / 块选区 / 本页属性区含空白）→ 全选本页块；
 * 非 BlockList 区域交由 App.vue 全局兜底。
 *
 * 注意：keydown 的 e.target 是焦点元素。点击属性区/bullet 等不可聚焦元素后焦点落回 body，
 * 此时回退用 lastClickedBlockId 判断 BlockList 上下文。
 */
/** Ctrl+A 连续两次升级为整页块全选的时间窗（ms） */
const CTRL_A_ESCALATE_MS = 600
/** 上一次纯 Ctrl+A 的落点与时刻（非渲染态，普通对象即可） */
const lastCtrlA = { blockId: null as string | null, at: 0 }

/** 活动块的 PM 选区是否已覆盖整块内容（第一次 Ctrl+A 原生执行后的状态） */
function isActiveBlockFullySelected(): boolean {
  const ae = editorStore.activeEditor
  if (!ae || ae.isDestroyed) return false
  const pmSel = ae.state?.selection
  if (!pmSel || pmSel.empty) return false
  const size = ae.state.doc.content.size
  return pmSel.from <= 1 && pmSel.to >= size - 1
}

/**
 * 纯 Ctrl+A 是否该升级为整页块全选（第二次）。
 *
 * 每块是独立 PM 实例 ⇒ 原生 Ctrl+A 永远困在活动块内，「全文档全选」不接管就永不生效。
 * 判据三重：同一块 + 时间窗内 + 该块已整块选中（后者排掉「Ctrl+A 后又做了别的操作
 * 再 Ctrl+A」的误触发）。
 */
function shouldEscalateToBlockSelectAll(blockId: string): boolean {
  if (lastCtrlA.blockId !== blockId) return false
  if (Date.now() - lastCtrlA.at > CTRL_A_ESCALATE_MS) return false
  return isActiveBlockFullySelected()
}

/** CodeMirror 当前选区是否覆盖整篇代码；空代码视为已覆盖。 */
function isCodeSelectionAll(target: HTMLElement): boolean {
  const editorDom = target.closest('.cm-editor')
  if (!(editorDom instanceof HTMLElement)) return false
  const view = EditorView.findFromDOM(editorDom)
  if (!view) return false
  const { from, to } = view.state.selection.main
  return view.state.doc.length === 0 || (from === 0 && to === view.state.doc.length)
}

/**
 * 把代码块内的 CM 选区设为全文；返回是否找到了活动的 view。
 *
 * `userEvent: 'select.pointer'` 是刻意借用的：CM 只在聚焦、指针拖选或 DOM 已有选区时
 * 把内部选区同步到原生 DOM。只读代码块不可聚焦，纯键盘路径没有指针事件，不加这个
 * 标记就会出现「CM 状态已全选、屏幕上却没有任何选区」。
 */
function selectAllCodeInBlock(blockId: string, target: HTMLElement | null): boolean {
  const editorDom = (target?.closest('.cm-editor') as HTMLElement | null)
    ?? (rootEl.value?.querySelector(`[data-block-id="${blockId}"] .cm-editor`) as HTMLElement | null)
  if (!editorDom) return false
  const view = EditorView.findFromDOM(editorDom)
  if (!view) return false
  view.dispatch({ selection: { anchor: 0, head: view.state.doc.length }, userEvent: 'select.pointer' })
  return true
}

/** 当前表格单元格是否已全选；空单元格没有文本阶段，直接视为已覆盖。 */
function isCellSelectionAll(cell: HTMLElement): boolean {
  if (!cell.textContent) return true
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false
  const range = sel.getRangeAt(0)
  if (!cell.contains(range.startContainer) || !cell.contains(range.endContainer)) return false
  const full = document.createRange()
  full.selectNodeContents(cell)
  return range.compareBoundaryPoints(Range.START_TO_START, full) <= 0
    && range.compareBoundaryPoints(Range.END_TO_END, full) >= 0
}

/** 非 text 块升级为整页块全选：清掉原生文本选区并退出编辑态。 */
function commitPageBlockSelection(e?: KeyboardEvent, codeBlockId?: string) {
  if (e) {
    e.preventDefault()
    e.stopPropagation()
  }
  // 代码块：CM 内部选区与原生 Selection 都要收掉，否则块高亮下面还压着一层代码选字
  if (codeBlockId) collapseCodeSelection(codeBlockId)
  collapseResidualNativeSelection()
  selection.selectAll(props.pageId, rootBlockId.value)
  editorStore.deactivateBlock()
  lastCtrlA.blockId = null
}

/**
 * 解析 Ctrl(+Shift)+A 的上下文块；null = 不接管（侧栏 / 输入框 / 非本页 / 列表外）。
 * 两个 chord（纯 Ctrl+A 与 Ctrl+Shift+A）共用，避免口径漂移。
 */
function resolveSelectAllContextBlockId(e: KeyboardEvent): string | null {
  if (isInSidebar(e)) return null
  const target = e.target as HTMLElement | null
  // 焦点丢失到 body/document（点击不可聚焦元素后）：回退到最近一次点击的 block 判断上下文
  const isBodyOrDocument = !target || target === document.body || target === document.documentElement
  const selectedIds = Array.from(selection.anchorIds)
  const selectedFallbackId = selectedIds.length === 1 ? selectedIds[0] : null
  const selectedFallback = selectedFallbackId ? blockStore.getBlock(selectedFallbackId) : null
  const preferSelectedFallback = selectedFallback
    && ['image', 'divider', 'table', 'code'].includes(selectedFallback.type)
  const fallbackBlockId = isBodyOrDocument
    ? (preferSelectedFallback ? selectedFallbackId : lastClickedBlockId)
    : null
  const ctxBlockId = fallbackBlockId ?? (
    target && typeof target.closest === 'function'
      ? (target.closest('[data-block-id]') as HTMLElement | null)?.dataset.blockId ?? null
      : null
  )
  if (!ctxBlockId) return null // 非 BlockList 区域交由 App.vue 全局兜底
  const ctxBlock = blockStore.getBlock(ctxBlockId)
  if (!ctxBlock || ctxBlock.pageId !== props.pageId) return null
  // 真实输入框保留控件自身行为；CodeMirror / 表格单元格虽是 contenteditable，
  // 但属于块编辑器，交给下面的非 text 块状态分派。
  if (isInEditableInput(e)) {
    if (e.shiftKey) return null
    const editable = target?.closest('[contenteditable="true"]') as HTMLElement | null
    const isCodeEditor = ctxBlock.type === 'code' && !!editable?.closest('.cm-editor')
    const isTableCell = ctxBlock.type === 'table' && !!editable?.classList.contains('cell-input')
    if (!isCodeEditor && !isTableCell) return null
  }
  return ctxBlockId
}

function handleDocKeyDownCapture(e: KeyboardEvent) {
  const isSelectAllChord = (e.key === 'a' || e.key === 'A') && (e.ctrlKey || e.metaKey)
  if (!isSelectAllChord) return
  const ctxBlockId = resolveSelectAllContextBlockId(e)

  // 纯 Ctrl/Cmd+A：非 text 块按自身选区状态升级；text 块仍按原有双按规则处理。
  //（与 Ctrl+Shift+A 同口径，走 selectAll 固化为块选区）。
  if (!e.shiftKey) {
    if (ctxBlockId) {
      const block = blockStore.getBlock(ctxBlockId)
      if (block?.type === 'image' || block?.type === 'divider') {
        commitPageBlockSelection(e)
        return
      }
      if (block?.type === 'code') {
        if (selection.isBlockSelected(ctxBlockId)) {
          commitPageBlockSelection(e, ctxBlockId)
          return
        }
        const target = e.target as HTMLElement | null
        if (target && isCodeSelectionAll(target)) {
          commitPageBlockSelection(e, ctxBlockId)
          return
        }
        // 第一次：程序化全选代码。只读态 contentDOM 不可聚焦、CM 的 keymap 收不到
        // Ctrl+A，不能指望 native 先选一遍；这里直接改 CM 选区，第二次再按同一判据升级。
        if (selectAllCodeInBlock(ctxBlockId, target)) {
          e.preventDefault()
          e.stopPropagation()
          lastCtrlA.blockId = ctxBlockId
          lastCtrlA.at = Date.now()
        }
        return
      }
      if (block?.type === 'table') {
        if (selection.isBlockSelected(ctxBlockId)) {
          commitPageBlockSelection(e)
          return
        }
        const target = e.target as HTMLElement | null
        const cell = target?.closest<HTMLElement>('.cell-input')
        if (cell && !isCellSelectionAll(cell)) {
          e.preventDefault()
          e.stopPropagation()
          const range = document.createRange()
          range.selectNodeContents(cell)
          const nativeSelection = window.getSelection()
          nativeSelection?.removeAllRanges()
          nativeSelection?.addRange(range)
          return
        }
        if (cell && isCellSelectionAll(cell)) {
          e.preventDefault()
          e.stopPropagation()
          collapseResidualNativeSelection()
          selection.selectBlocks([ctxBlockId])
          editorStore.deactivateBlock()
          lastCtrlA.blockId = null
        }
        return
      }
    }
    if (ctxBlockId && shouldEscalateToBlockSelectAll(ctxBlockId)) {
      e.preventDefault()
      e.stopPropagation()
      // 先撤销第一次 Ctrl+A 留下的块内文本全选（原生 ::selection 高亮）：
      // 块全选态下块内不应再有文本选区叠加（2026-10-22）。折叠后 selectAll
      // 固化为块选区，可见态只有块高亮。
      collapseResidualNativeSelection()
      selection.selectAll(props.pageId, rootBlockId.value)
      // 块全选是「选中若干块」而非「编辑某块」：留在编辑态会让焦点/光标困在原块，
      // 后续按键落进正文而不是块选区。失活编辑器，让焦点回到文档。
      editorStore.deactivateBlock()
      lastCtrlA.blockId = null // 消费掉：第三次 Ctrl+A 重新计为「第一次」
      return
    }
    // 第一次（或不满足升级判据）：记录落点后交还原生
    lastCtrlA.blockId = ctxBlockId
    lastCtrlA.at = Date.now()
    return
  }

  // Ctrl+Shift+A：整页块全选
  if (!ctxBlockId) return
  e.preventDefault()
  e.stopPropagation()
  selection.selectAll(props.pageId, rootBlockId.value)
  editorStore.deactivateBlock()
}

/**
 * 捕获阶段接管 Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y（ADR-0046 D2：统一栈全权接管）。
 *
 * 为什么必须是捕获阶段：TipTap 与 CodeMirror 的按键处理都挂在编辑区自身（目标阶段），
 * 捕获阶段先于它们执行才能把按键拿掉。两者的内置历史由同票一并禁用（Editor.vue
 * `undoRedo:false` / CodeMirrorEditor 去 `history()`+`historyKeymap`）—— 接管与禁用
 * 是一对，中间态会让两个栈互抢（D7 拒绝分阶段）。
 *
 * 豁免面比 Ctrl+Shift+A 窄：原生输入控件（搜索框 / 重命名）保留浏览器自身撤销；CodeMirror
 * 编辑区同样是 contenteditable 但不豁免，它归统一栈。**本实例不接管的落点**（不 preventDefault，
 * 交还原生行为）见 resolveUndoScopePage —— 无栈页块与列表外目标两类（#109 已裁定的边界）。
 */
function handleDocUndoRedoKeyDown(e: KeyboardEvent) {
  const takeover = takeOverUndoRedo(e, resolveUndoScopePage)
  if (!takeover) return
  runUndoRedo(takeover.pageId, takeover.chord).catch((err) => console.error('[undo] 恢复失败:', err))
}

/**
 * 本次按键的撤销作用域页；null = 本实例不接管（按键交还原生行为）。
 * - 焦点在某块内 → 复用全局作用域裁决单一真源 `resolveUndoScopeBlockPage`（B2：
 *   与 App 的全局兜底共用，杜绝两处口径漂移），取该块所属页（含 BlockModal 内的
 *   **他页块**）。是否接管由 takeOverUndoRedo 的 hasStack 门判定：那页有栈
 *   （曾整页加载）才接管；无栈（从未整页加载，memento 无快照可撤）交还原生行为（D6 机制边界）。
 * - 焦点不在块内（底部留白 / 属性区 / 点击不可聚焦元素后焦点落回 body）→ 按实例归属判定；
 *   目标落在本列表之外（页面标题区、右栏等）同样不接管。
 */
function resolveUndoScopePage(e: KeyboardEvent): string | null {
  // 块内焦点：复用全局作用域裁决单一真源（B2：与 App 的全局兜底共用，杜绝口径漂移），
  // 取该块所属页（含 BlockModal 内的**他页块**）。是否接管由 takeOverUndoRedo 的
  // hasStack 门判定：那页有栈（曾整页加载）才接管；无栈（从未整页加载，memento 无快照可撤）
  // 交还原生行为（D6 机制边界）。
  const blockPage = resolveUndoScopeBlockPage(e)
  if (blockPage) return blockPage
  // 非块元素：实例归属判定（仅 BlockList 有此逻辑；App 全局兜底只认块内焦点，无此分支）。
  // 注意：原生输入控件（input/textarea）必须在此再豁免一次 —— 全局裁决对「非块」统一返回
  // null，但本函数有实例归属兜底（下方 return props.pageId），input 焦点不能落到该兜底被接管。
  const target = e.target as HTMLElement | null
  if (!target || typeof target.closest !== 'function') return null
  if (target.closest('input, textarea')) return null
  // 口径同 handleDocPaste 的「DOM 已摘离文档的缓存实例不接管」那一半（ADR-0043）。另一半
  // （按 lastClickedBlockId 校验页归属）只在粘贴需要锚点块时才有意义，撤销作用域恒为
  // props.pageId，故不需要。
  const isBodyOrDocument = target === document.body || target === document.documentElement
  if (rootEl.value && (isBodyOrDocument ? !rootEl.value.isConnected : !rootEl.value.contains(target))) {
    return null
  }
  return props.pageId
}

/**
 * 撤销 / 重做 + 落点（#109）。执行（退出编辑态 → 封口 → 恢复）收口在 useUndoRestore 的
 * runUndoOrRedo，此处只补「落点」：受影响块短暂闪烁 + 光标落进其中一块（D-rollback landing，
 * 2026-09-15 修订：原「受影响块置为块选区」的**持久高亮**改为一次淡出闪烁 —— 落点目的是
 * 「让用户看出撤了什么」，而不是把块留在选中态；且块选区与光标本就互斥 ——
 * `Block/index.vue` 的 `focusActiveEditor` 在通过 isActive 守卫后立刻 `selection.clearSelection()`）。
 * 落点只在本页做 —— 跨页（BlockModal 他页块）恢复只改 store，弹窗经响应式自刷，
 * 本列表的闪烁 / 光标 / 滚动对 props.pageId 之外的页无意义。
 */
async function runUndoRedo(pageId: string, chord: 'undo' | 'redo'): Promise<void> {
  const changed = await runUndoOrRedo(pageId, chord)
  if (!changed || changed.length === 0) return
  if (pageId === props.pageId) landOnChangedBlocks(changed)
}

// 落点闪烁的测量与状态机收口在 useRestoreFlash（#115）：墨迹测量（Range 逐行贴字 /
// 原子元素自身盒）与闪烁窗口、视口重算都在那里，本组件只留落点编排与模板渲染。

/**
 * 落点：受影响块**短暂闪烁** + 光标（编辑态）落进**文档序最后一块**；该块若已在视口内就不滚。
 * 多块时取最后一块 = 光标停在这步改动的末尾，符合「接着往下写」的直觉。
 * 两条信号分工不同、各自独立：闪烁答「这一步改了**哪几块**」（集合，无条件给出），
 * 滚动答「它们**在哪**」（位置，已可见时无需重复告知）—— 故只有滚动按可见性门控。
 *
 * 边界（有意不兜底）：
 * - 目标块若在**折叠祖先**之下（例：BlockModal 里改了折叠子树内的块），主列表里它不渲染
 *   ⇒ 闪不出、光标也落不进。不回退到「最近的可见受影响块」—— 那会把光标放到用户根本
 *   没改过的块上；承载表面（弹窗）经响应式自刷已足以看出撤了什么。
 * - 块内空无一物（空块且无属性）⇒ 量不出墨迹、不画矩形 —— 这是「只亮非空白区域」的直接结果。
 */
/**
 * 闪烁测量的轮次令牌（实例级）：每轮测量领一个号，过期轮的 rAF 回调直接作废。
 * 背景：连发撤销（长按 Ctrl+Z 的键盘自动重复可到 ~30ms）时，上一轮最多还有 2 帧未跑完，
 * 会拿**旧 ids** 覆盖本轮的 flashRects / flashingIds —— 闪烁与落点错位（600ms 后自愈）。
 */
let flashMeasureGeneration = 0

function landOnChangedBlocks(ids: string[]): void {
  // 恢复后 store 里只剩快照内的块：撤销「新建」时受影响块已被软删，sortByDocumentOrderIds
  // 会按块现有文档序把不存在的 id 过滤掉 —— 无可落点块时保持原状即可。
  // 另须排除页面根块：它不参与渲染/选区（同 selectAll 的 excludeRootId 口径），
  // 一旦落上闪烁或光标，会波及整页根。
  const ordered = sortByDocumentOrderIds(
    ids.filter((id) => id !== rootBlockId.value),
    blockStore.blocks,
  )
  if (ordered.length === 0) return

  const target = ordered[ordered.length - 1]
  // 光标落行尾：activateBlock 不带 cursorPos，focusActiveEditor 走 focus('end') 分支。
  // **已有本页编辑态时不落点** —— 撤销历史已按快照把选区恢复回来（可能是「选中某段」），
  // 再 activate 一次会把选区顶到行尾，等于白恢复。别页编辑态本就 `activeId` 非空，同样不抢
  // （与 useUndoRestore.runUndoOrRedo 的「只退**目标页**的编辑态」守卫同口径）。
  const activeId = editorStore.activeBlockId
  if (blockStore.getBlock(target)?.type === 'divider') {
    // 分割线没有光标：撤销/重做恢复它以块选中态承接落点（需求 6.3 / 验收 10）。
    // 不能用 activateBlock —— 它没有编辑器，激活后既无光标也无选区，等于「撤了但看不出来」。
    selection.selectBlocks([target])
  } else if (!activeId) {
    editorStore.activateBlock(target)
  }
  // 滚动目标：光标落在哪就滚哪（恢复的选区可能在另一块，不能让视口停在别处）
  const scrollTargetId =
    activeId && blockStore.getBlock(activeId)?.pageId === props.pageId ? activeId : target
  nextTick(() => {
    // 限定在本实例的渲染树内查：多实例共存时避免滚到弹窗/抽屉里的副本
    const el = rootEl.value?.querySelector(`[data-block-id="${scrollTargetId}"]`)
    if (el && typeof el.scrollIntoView === 'function') {
      // 已可见就不滚（2026-09-15 裁定）：无条件 scrollIntoView({ block: 'center' }) 会在落点
      // 本就在眼前时把视口重新居中 —— 白跳一下。可见性判的是**位置**，与闪烁（集合标识）各管一头，
      // 所以只门控这一句，闪烁仍无条件。getBoundingClientRect 以视口为基准，不必去认滚动容器是谁。
      const rect = el.getBoundingClientRect()
      if (!(rect.bottom > 0 && rect.top < window.innerHeight)) el.scrollIntoView({ block: 'center' })
    }
    // 量矩形放在滚动**之后**：滚动是同步的（全仓无 scroll-behavior: smooth），紧接着读矩形已是新位置；
    // 反过来先量后滚，会把掉出视口的落点画在旧位置上。
    // 但「树已重建」只对块列表 v-for 成立 —— 受影响块若是**活动块**，runUndoOrRedo 先 deactivate
    // 再 activate，TipTap 重挂晚于本 tick（真机实测：本 tick 量到 0 墨迹，或量到重挂前的旧短文本
    // = 「只盖一行」的病历）。故连量 3 次（首量 + 2 帧），重挂尘埃落定后的最终布局胜出；
    // flashChangedBlocks 整体替换语义下重入安全，量到的矩形最多晚 2 帧（仍在 600ms 窗口内）。
    flashMeasureGeneration += 1
    const myGeneration = flashMeasureGeneration
    const measureWhenSettled = (left: number): void => {
      if (myGeneration !== flashMeasureGeneration) return
      flashChangedBlocks(ordered)
      if (left > 0) requestAnimationFrame(() => measureWhenSettled(left - 1))
    }
    measureWhenSettled(2)
  })
}

// ── 粘贴分发控制器（ADR-0025 D13 + ADR-0026 D8） ──
// 捕获阶段拦截 document paste，集中决策：
// ① Ctrl/Cmd+Shift+V → 放行（TipTap 单 block 纯文本，D9）
// ② 内部 MIME → 一律 pasteBlocks（复制与粘贴两端均为 block 语义，D1/D13）
// ③ 外部源 + block 级上下文（有选区 / 非行内 / 空 block）→ external-paste-parse 拆分
// ④ 外部源 + 行内光标（块内有文本、无选区）→ 放行（TipTap 单 block，image 钩子先消费）
/** Shift+V 标志：由 keydown 记录，paste 事件消费后复位 */
let pasteShiftHeld = false
/** 行内光标上下文：目标在 contenteditable 内且该编辑区有文本（空块视为 block 级上下文） */
function isInlineCaretContext(e: ClipboardEvent): boolean {
  const target = e.target as HTMLElement | null
  if (!target || typeof target.closest !== 'function') return false
  const editable = target.closest('[contenteditable="true"]') as HTMLElement | null
  if (!editable) return false
  return (editable.textContent ?? '').trim().length > 0
}

/** 粘贴锚点：文档序最后一个选中块；无选区时取聚焦块；皆无 → 页尾追加 */
function resolvePasteAnchor(): string | null {
  if (selection.anchorIds.size > 0) {
    const anchors = sortByDocumentOrderIds(selection.anchorIds, blockStore.blocks)
    return anchors[anchors.length - 1] ?? null
  }
  return editorStore.activeBlockId
}

/** 落 chip 后异步抓网页标题换 alias（ADR-0067 D8：用户改过则不覆盖；meta.title 同时存档） */
async function fillChipAliasAsync(blockId: string, url: string): Promise<void> {
  await fetchAndApplyChipMeta(blockId, url)
}

/**
 * 键入裸网址成 chip 后抓标题（WebLinkChipExtension 派发 `web-link-chip-created`，
 * 冒泡到列表根）。此前只有粘贴路径抓取，键入的 chip 永远顶着 URL/域名占位别名
 * （ADR-0067 D8 的缺口，2026-11-27 用户报障：baidu 的标题抓不到）。
 */
function onChipCreatedFromTyping(e: Event): void {
  const url = (e as CustomEvent<{ url?: string }>).detail?.url
  if (!url) return
  // 块锚点取事件源头（编辑器 DOM 就在块内）：比读「当前活动块」稳——事件派发到
  // 冒泡完之间焦点完全可能已经迁走（Enter 建块、多栏切换），锚错块会把标题存到别人头上
  const host = (e.target as Element | null)?.closest?.('[data-block-id]')
  const blockId = host?.getAttribute('data-block-id') || editorStore.activeBlockId
  if (blockId) void fetchAndApplyChipMeta(blockId, url)
}

async function handleDocPaste(e: ClipboardEvent) {
  // 侧边栏粘贴不进入主文档分发（无编辑上下文，避免误粘到主文档）
  if (isInSidebar(e)) return
  // 焦点丢失到 body/document（点击 sidebar/空白等不可聚焦区域后）：回退最近点击上下文，
  // 最近一次点击不在本页（lastClickedBlockId 已被清空）→ 不分发，避免误粘到主文档
  const target = e.target as HTMLElement | null
  const isBodyOrDocument = !target || target === document.body || target === document.documentElement
  // 多实例归属（粘贴即建页实测回归，ADR-0043）：paste 捕获监听对所有已挂载 BlockList 实例都触发——
  // RouterView KeepAlive 缓存 /ideas 今日面板后其实例与当前页并存、document 监听仍存活，
  // 会让缓存实例二次 ensure（toast 双弹）并二次 pasteBlocks（今日 ideas 页莫名多 block）。
  // 事件落点不在本实例渲染树内、或本实例 DOM 已摘离文档（KeepAlive 缓存态）→ 非本实例的粘贴，忽略。
  if (rootEl.value) {
    if (isBodyOrDocument ? !rootEl.value.isConnected : !rootEl.value.contains(target)) return
  }
  if (isBodyOrDocument) {
    const ctx = lastClickedBlockId ? blockStore.getBlock(lastClickedBlockId) : null
    if (!ctx || ctx.pageId !== props.pageId) return
  }
  // 输入框/非 TipTap contenteditable 内粘贴走浏览器默认（文本进输入框）
  if (isInEditableInput(e)) return
  // 先消费 Shift+V 标志（无论粘贴分发与否），避免残留污染下一次普通粘贴
  const wasShiftPaste = pasteShiftHeld
  pasteShiftHeld = false
  // D9：Shift+V 纯文本粘贴，交还默认行为（单 block 落文本）
  if (wasShiftPaste) return

  const data = e.clipboardData
  if (!data) return

  // 粘贴即建页（ADR-0043）：对剪贴板可读文本提取 [[目标]] 并 Ensure 建页（幂等、与键入同源），
  // 使随后块保存抽链命中、Link 边与图谱边成立——[[x]] 粘贴语义统一为「声明页面」。
  const ensurePages = ensureWikiLinkTargets({
    plain: data.getData('text/plain'),
    html: data.getData('text/html'),
  })

  // 真实键盘粘贴的取数顺序（实测结论，见 COMIND_REF_COMMENT_PREFIX / COMIND_HTML_MARKER）：
  // 1. text/html 里带 v3 引用注释 → 复制出来的块引用（id + 顺序），**同步**就能判定并吞掉默认行为；
  // 2. 事件 clipboardData 里直接带自定义格式 → 老环境/合成事件（v2 完整载荷或 v3 引用 JSON）；
  // 3. 没有、但 html 带 v2 标记 → 本应用复制的整棵子树载荷，自定义格式只对异步
  //    `navigator.clipboard.read()` 可见；`await` 之前必须同步 preventDefault，
  //    否则默认粘贴已执行，文本会多插一遍；
  // 4. 都没有 → 外部内容，走 HTML / 纯文本解析。
  let refs = readClipboardRefs(mime => data.getData(mime))
  let internalJson = ''
  let defaultSwallowed = false
  if (refs) {
    e.preventDefault()
    defaultSwallowed = true
  } else {
    internalJson = readInternalPayloadJson(mime => data.getData(mime))
    if (!internalJson && hasInternalClipboardHint(data.getData('text/html'))) {
      e.preventDefault()
      defaultSwallowed = true
      internalJson = await readOsClipboardInternalJson()
      // 异步读回来的也可能是 v3 引用形态（同源 read 拿到的 MIME 内容）
      refs = parseRefsJson(internalJson)
      if (refs) internalJson = ''
    }
  }

  // 引用形态先按 id 回库取块：取不到（源块已删/被搬走）就明说，绝不粘出残缺子树
  let payload: { blocks: BlockClipPayload[]; op: BlockClipboardOp; fromPageId: string | null } | null
  if (refs) {
    const blocks = await blockStore.resolveClipRefs(refs)
    if (blocks.length === 0) {
      editorStore.showToast('源块已删除，无法粘贴')
      return
    }
    payload = { blocks, op: refs.op, fromPageId: refs.fromPageId }
  } else {
    payload = resolveClipboardPayload(mime => data.getData(mime), internalJson)
  }
  // 无结构化内容（如纯图片）→ 放行默认行为（image 钩子在编辑态先消费）
  if (!payload || payload.blocks.length === 0) return
  const forest = payload.blocks

  // 内部载荷才可能带意图；外部内容一律当复制（`resolveClipboardPayload` 已归一）。
  const hasInternal = !!internalJson || !!refs
  // 外部内容 + 行内光标（块内有文本、无选区）→ TipTap 默认行内粘贴（ADR-0026 D1）；
  // 但「默认行为已被吞掉」时不能再交还默认，否则这次粘贴会静默丢失（标记命中、异步取数失败）。
  if (!hasInternal && !defaultSwallowed && selection.anchorIds.size === 0 && isInlineCaretContext(e)) {
    void ensurePages.then(({ created }) => notifyCreatedPages(created, editorStore.showToast))
    return
  }

  // 整段恰为一个网址 → 落 text 块里的 markdown 外链 chip（ADR-0067 D7）。
  // content 存 `[域名](url)`，抓到网页标题后异步换 alias（用户改过则不覆盖）。
  // 判定要求「整块内容就是一个 URL」—— 前后缀带文字或含换行的粘贴仍走普通文本。
  if (!hasInternal && forest.length === 1 && selection.anchorIds.size === 0) {
    const pasted = forest[0]!
    const url = pasted.type === 'text' ? webLinkUrlOf(pasted.content) : null
    if (url) {
      e.preventDefault()
      const chipContent = webLinkChipMarkdown(new URL(url).hostname.replace(/^www\./, ''), url)
      const targetId = editorStore.activeBlockId
      const target = targetId ? blockStore.getBlock(targetId) : null
      if (
        target
        && target.pageId === props.pageId
        && target.type === 'text'
        && target.content.trim() === ''
        && blockStore.getChildren(target.id).length === 0
      ) {
        await blockStore.updateBlockContent(target.id, chipContent)
        editorStore.deactivateBlock()
        void fillChipAliasAsync(target.id, url)
        return
      }
      const created = await blockStore.pasteBlocks(
        [{ content: chipContent, type: 'text', format: {}, properties: null, children: [] }],
        { pageId: props.pageId, anchorBlockId: resolvePasteAnchor(), fallbackParentId: rootBlockId.value },
      )
      if (created[0]) void fillChipAliasAsync(created[0].id, url)
      return
    }
  }

  // 空块就地转表（ADR-0061 D4）：整段只产出一个表格 + 无块选区 + 活动块是空 bullet
  // → 口径同 useSlashCommands.insertTable，不新增块、不留空壳
  if (!hasInternal && forest.length === 1 && forest[0]!.type === 'table' && selection.anchorIds.size === 0) {
    const targetId = editorStore.activeBlockId
    const target = targetId ? blockStore.getBlock(targetId) : null
    if (
      target
      && target.pageId === props.pageId
      && target.type === 'text'
      && target.content.trim() === ''
      && blockStore.getChildren(target.id).length === 0
    ) {
      e.preventDefault()
      await blockStore.updateBlockContent(target.id, '')
      await blockStore.updateBlockType(target.id, 'table')
      await blockStore.updateBlockFormat(target.id, forest[0]!.format ?? {})
      editorStore.activateBlock(target.id)
      return
    }
  }

  e.preventDefault()
  // 块级粘贴：ensure 先于块落库完成，保存抽链必然命中
  const { created } = await ensurePages
  notifyCreatedPages(created, editorStore.showToast)
  const anchorBlockId = resolvePasteAnchor()
  // 剪切载荷且源块在本库仍软删 ⇒ 这次是「搬走同一个块」（id 不变），否则新建副本。
  // 两种情况落点一致，所以不用分支，只有收尾（下面对空锚点的清理）要区分。
  const outcome = await blockStore.pasteBlocksWithOp(forest, {
    pageId: props.pageId,
    anchorBlockId,
    fallbackParentId: rootBlockId.value,
  }, payload.op, payload.fromPageId)
  // 搬移要回报一句：块从源页消失了，用户需要知道它去了哪、为什么回收站里有一份。
  // 降级为新建时**不提示** —— 跨机/跨库本来就拿不到源行，那不是异常。
  if (outcome.moved) {
    const title = pageStore.getPage(props.pageId)?.title
    const count = outcome.blocks.length
    editorStore.showToast(title ? `已移动 ${count} 个块到「${title}」` : `已移动 ${count} 个块`)
    // 两页撤销配成一步：否则要换到源页再按一次 Ctrl+Z，且在错误的顺序下会出现
    // 同一个 id 在两页并存（见 restoreEntry 的快照 id 剔除）
    linkCrossPageMove(outcome.movedFromPageId, props.pageId)
  }
  // 分割线相邻去重（需求 6.5）：剪贴板里带分割线、或锚点本身就是分割线时，
  // 把「与既有线相邻」的那条并掉 —— 同一位置不允许连续两块。
  if (outcome.blocks.length > 0) {
    const anchorIsDivider = !!anchorBlockId && blockStore.getBlock(anchorBlockId)?.type === 'divider'
    if (anchorIsDivider || forest.some(isDividerPayload)) {
      const parents = new Set<string | null>(outcome.blocks.map(b => b.parentId))
      await blockStore.collapseAdjacentDividers(props.pageId, parents)
    }
  }
  // 粘贴目标为空活动块（无选区）：插入后清掉空壳，避免残留空行（仅限本页块）。
  // 搬移时同样适用 —— 被清掉的是锚点空壳，不是搬来的块。
  if (outcome.blocks.length > 0 && !selection.anchorIds.size && anchorBlockId) {
    const anchorBlock = blockStore.getBlock(anchorBlockId)
    if (
      anchorBlock
      && anchorBlock.pageId === props.pageId
      && anchorBlock.content.trim() === ''
      && anchorBlock.type === 'text'
    ) {
      editorStore.deactivateBlock()
      await blockStore.deleteBlock(anchorBlockId)
    }
  }
}

// ── 提供给子 Block 组件 ──
const selection = useCrossBlockSelection()
provide<CrossBlockSelection>('crossBlockSelection', selection)
provide('onDragEnd', handleDragEnd)

/**
 * 程序化块选中（插入分割线后「直接进入选中态」）：插入入口（斜杠菜单等）在 BlockList
 * 之外，拿不到本实例的选区，经 editorStore 交接一个块 id。只认本页块；双 pane 同页时
 * 两边各自选中，视觉一致。请求用完即清。
 */
watch(
  () => editorStore.pendingBlockSelect,
  (request) => {
    if (!request) return
    const block = blockStore.getBlock(request.blockId)
    editorStore.clearBlockSelectionRequest()
    if (!block || block.pageId !== props.pageId) return
    selection.clearTracking()
    selection.clearTextSelection()
    selection.selectBlocks([block.id])
  },
)

// ── 文本选区覆盖层高亮（ADR-0035 D4）──
const highlightRects = ref<SelectionRect[]>([])

function refreshTextHighlight() {
  const tr = selection.textRange.value
  // 传入本 pane 的 .block-root-list 根作为作用域：多 pane 同页时同一 data-block-id 有多份 DOM，
  // 不限定作用域会经 document.querySelector 命中第一个（左侧）实例，高亮错画到左 pane。
  highlightRects.value = tr ? selectionClientRects(tr.anchor, tr.head, rootEl.value) : []
}

/**
 * 绘制用的行矩形：把左右同缘、纵向相切的行压成一条。
 *
 * 逐行画在 DPR=1 时看不出来（相切处正好拼满），但 Windows 125%/150% 缩放、浏览器
 * 缩放时行边界落在分数设备像素上，两层的覆盖率会差一点或多一点 —— 表现为各条行缝处
 * 忽隐忽现的浅缝 / 深线。压成单层后段内没有任何内部边界。定位用的 `highlightRects[0]`
 * 仍取原始矩形（首行带），工具条位置不受影响。
 */
const highlightPaintRects = computed(() => mergeSelectionRects(highlightRects.value))

/**
 * 暴露角 → CSS `border-radius` 四值。
 *
 * 半径与块描边同一个 token（`--radius-sm`）：色带与块卡片的外轮廓因此同心。
 * 非暴露角给 0 —— 见 `exposedRectCorners`：相切的行矩形之间不能出弧，否则整段
 * 被切成「一节一节」。
 */
function cornerRadiusOf(corners: RectCorners | undefined): string | undefined {
  if (!corners) return undefined
  return [corners.tl, corners.tr, corners.br, corners.bl]
    .map((exposed) => (exposed ? 'var(--radius-sm)' : '0'))
    .join(' ')
}

/** 文本选区：合并后的段 + 逐角圆角标记 */
const textSelectionPaint = computed(() => {
  const rects = highlightPaintRects.value
  const corners = exposedRectCorners(rects)
  return rects.map((rect, i) => ({ ...rect, borderRadius: cornerRadiusOf(corners[i]) }))
})

// ── 块选区覆盖层（ADR-0065）：替代 `.block.cb-selected::after` 的逐块遮罩 ──
// 逐块遮罩是「一块一层半透明」，相邻块相切处同样会因分数设备像素漏缝或叠色；
// 这里把每个选中块的**行带**量成视口矩形，按连续段合并成单层再画。
const blockSelectionRects = ref<SelectionRect[]>([])

/**
 * 块选区覆盖层的坐标基准：rootEl 内容盒（absolute，随内容滚动）。
 *
 * 覆盖层挂在 rootEl 内而不是 Teleport body：fixed + 视口坐标的画法里，测量→绘制
 * 比『滚动』晚一帧以上，快速滚动时色块与块瞬时错位（ADR-0065 勘误）。改内容坐标后
 * 滚动由合成器整层搬动覆盖层，与块零时差；裁剪交给滚动容器的 overflow 天然完成。
 * rootEl 无 border / padding-top，rect 原点即 absolute 坐标系原点。
 */
function refreshBlockSelection() {
  const root = rootEl.value
  if (!root) {
    blockSelectionRects.value = []
    return
  }
  const blockEls = Array.from(root.querySelectorAll<HTMLElement>('.block[data-block-id]'))
  const rootRect = root.getBoundingClientRect()
  const rects: SelectionRect[] = []
  const rowBoxOf = (el: HTMLElement): DOMRect => {
    // 只认表格块自身（.table-block 内）的 .table-scroll：查询块内嵌 TableView 的
    // .table-scroll 被 .query-block 视觉裁剪，布局盒是裁剪前的全高，做不了行盒基准
    const table = el.querySelector<HTMLElement>(':scope > .block-row .table-block .table-scroll')
    const tableBox = table?.getBoundingClientRect()
    if (tableBox && tableBox.height > 0) return tableBox
    const row = el.querySelector<HTMLElement>(':scope > .block-row')
    const rowBox = row?.getBoundingClientRect()
    return rowBox && rowBox.height > 0 ? rowBox : el.getBoundingClientRect()
  }
  const selectionInsetOfNeighbor = (el: HTMLElement | undefined): number => {
    if (!el) return 0
    const blockId = el.getAttribute('data-block-id')
    if (!blockId || !selection.isBlockSelected(blockId) || !(rowBoxOf(el).height > 0)) return 0
    // 图片块只有描边、没有选区色带，因此相邻色块要让出完整 4px 间隙。
    return blockStore.getBlock(blockId)?.type === 'image' ? 4 : 2
  }
  for (let blockIndex = 0; blockIndex < blockEls.length; blockIndex++) {
    const el = blockEls[blockIndex]
    const blockId = el.getAttribute('data-block-id')
    if (!blockId) continue
    const block = blockStore.getBlock(blockId)
    if (!block || block.pageId !== props.pageId || !selection.isBlockSelected(blockId)) continue
    // 图片块的选中态由 ImageRender 自身的描边表达，不再铺选区色带（与跨块文本选区一致）
    if (block.type === 'image') continue
    // 逐块都画：量的是各自的**文字行带**，父子块的色带纵向不重叠，不会叠出更深的色
    // （旧实现量 `.block` 盒含子树全高，才需要「只取根选中块」）。
    // 不按视口 skip：滚动不再触发重算，skip 会让滚入视口的新块漏色带；
    // 重算只发生在选中集合 / 尺寸（RO）/ resize / 布局变化上，全量测量可承受。
    // 横向一律铺**本块正文列**（`.block-content` 的左右缘）：左缘不取行带墨迹
    // （`.block-text` 有 4px 内边距，有字块会比空白块/代码块偏右 4px），右缘不取
    // `.block` 盒（比正文列多出 10px 的滚动条留白）。嵌套子块取其自身正文列，天然带缩进。
    const col = el.querySelector<HTMLElement>(':scope > .block-row .block-content')
    const colBox = col?.getBoundingClientRect()
    if (!colBox || !(colBox.width > 0)) continue
    const rowBox = rowBoxOf(el)
    const inkRects = applyBlockSelectionGaps(
      blockInkRects(el),
      rowBox,
      selectionInsetOfNeighbor(blockEls[blockIndex - 1]),
      selectionInsetOfNeighbor(blockEls[blockIndex + 1]),
    )
    for (const ink of inkRects) {
      if (!(ink.height > 0)) continue
      rects.push({
        left: colBox.left - rootRect.left,
        top: ink.top - rootRect.top,
        width: colBox.width,
        height: ink.height,
      })
    }
  }
  blockSelectionRects.value = mergeSelectionRects(rects)
}

/** 块选区：合并后的段 + 逐角圆角标记（与块描边同半径） */
const blockSelectionPaint = computed(() => {
  const rects = blockSelectionRects.value
  const corners = exposedRectCorners(rects)
  return rects.map((rect, i) => ({ ...rect, borderRadius: cornerRadiusOf(corners[i]) }))
})

// 覆盖层几何测量较重；同一帧内的多次触发（选中集合、滚动、布局、RO）合并成一次。
const blockSelectionRefresh = createFrameScheduler(refreshBlockSelection)
function scheduleBlockSelectionRefresh() {
  blockSelectionRefresh.schedule()
}

/** 滚动：文本高亮 / 闪烁层仍是视口坐标，必须跟着滚。块选区已改内容坐标，滚动不用重算。 */
function handleViewportScroll() {
  refreshTextHighlight()
  refreshFlashRects()
}

/** resize / 布局变化：视口宽度或内容布局变了，三层都要重算。 */
function handleViewportResize() {
  handleViewportScroll()
  scheduleBlockSelectionRefresh()
}

/**
 * 网页链接 chip 的悬浮条触发（ADR-0067 D2）：chip 是 v-html 出来的裸 span，
 * 没法在组件里绑事件，只能在列表根上做委托。
 */
const {
  show: showChipToolbar,
  scheduleHide: hideChipToolbar,
  hide: hideChipToolbarNow,
  setRangeSelectionActive: setChipRangeSelection,
  setBlockSelectionActive: setChipBlockSelection,
} = useWebLinkChipToolbar()

function onChipMouseOver(e: MouseEvent): void {
  // 拖拽建立选区期间不弹网页链接浮条（即使指针刚好扫过 chip）
  if (isSelectionDragging.value) return
  const target = e.target as HTMLElement | null
  const chip = target?.closest?.('.web-link-chip') as HTMLElement | null
  if (!chip || !rootEl.value?.contains(chip)) return
  // 同一 chip 内的 mouseover 冒泡不重复触发定位
  if (chip.contains(e.relatedTarget as Node | null)) return
  const blockEl = chip.closest('[data-block-id]') as HTMLElement | null
  const blockId = blockEl?.dataset.blockId
  const url = chip.dataset.chipUrl
  if (!blockId || !url) return
  const rect = chip.getBoundingClientRect()
  const title = chip.dataset.chipTitle || url
  showChipToolbar({
    blockId,
    kind: 'chip',
    url,
    title,
    left: rect.left,
    top: rect.top,
    view: title === url ? 'link' : 'title',
  })
}

function onChipMouseOut(e: MouseEvent): void {
  const chip = (e.target as HTMLElement | null)?.closest?.('.web-link-chip') as HTMLElement | null
  if (!chip) return
  const next = e.relatedTarget as Node | null
  if (next && chip.contains(next)) return
  hideChipToolbar()
}

/** 布局变更（折叠侧栏 / 侧栏开合 / 拖 pane 分隔条）：不派发 window resize，但视口矩形已失效 */
let offLayoutChange: (() => void) | null = null

/**
 * 跨块文本选区：拖选越过 chip 后编辑器已失活，DOM 的 `selectionchange` 不再可靠，
 * 这条 range 是「选区存在」的唯一信号 —— 同步给悬浮条（选区在则让位给 InlineFormatToolbar），
 * 并当场收掉可能已浮出的那条。
 */
watch(() => selection.textRange.value, (tr) => {
  refreshTextHighlight()
  setChipRangeSelection(!!tr)
  if (tr) hideChipToolbarNow()
})

// 选中集合变化（含拖拽 tracking 阶段逐帧变化）：块渲染可能同帧还没落地，故 post 刷。
// 用 id 串做签名而不是 watch 同一个 Set：state 每次转移都换新对象，但只有「哪些块被选中」
// 变了才需要重量几何。
const blockSelectionSignature = computed(() => {
  const ids: string[] = []
  for (const block of blockStore.getBlocksByPage(props.pageId)) {
    if (selection.isBlockSelected(block.id)) ids.push(block.id)
  }
  return ids.join(',')
})
// 只观察选中块：图片块虽然不铺色带，但它的高度变化会推动后续块，必须一并观察。
let blockSelectionObserver: ResizeObserver | null = null
function syncBlockSelectionObserver() {
  blockSelectionObserver?.disconnect()
  blockSelectionObserver = null
  const root = rootEl.value
  if (!root || typeof ResizeObserver === 'undefined') return
  // 观察全部渲染块（不只选中块）：非选中块的高度变化（iframe 异步撑高 / 图片懒加载）
  // 会推动选中块移动；滚动不再兜底重算，RO 是唯一的位移触发源。
  const targets = Array.from(root.querySelectorAll<HTMLElement>('.block[data-block-id] > .block-row'))
  if (!targets.length) return
  blockSelectionObserver = new ResizeObserver(scheduleBlockSelectionRefresh)
  for (const el of targets) blockSelectionObserver.observe(el)
}

watch(blockSelectionSignature, (signature) => {
  setChipBlockSelection(!!signature)
  syncBlockSelectionObserver()
  scheduleBlockSelectionRefresh()
}, { flush: 'post' })

// ── 跨块文本选区工具条（ADR-0035 D4 的配套能力）──
// 内容区拖拽超过阈值后编辑器已失活，TipTap 的工具条无从出现；这里按选区覆盖的
// 每个块切出本地偏移，直接读写 block.format.inlineMarks（正文不动）。
interface RangeSegment {
  block: Block
  /** 本地偏移，encoded 口径（与 format.inlineMarks 同源） */
  from: number
  to: number
}

const rangeSegments = computed<RangeSegment[]>(() => {
  const tr = selection.textRange.value
  if (!tr) return []
  const blocks = blockStore.getBlocksByPage(props.pageId)
  const byId = new Map(blocks.map(b => [b.id, b]))
  const { start, end, middleBlockIds } = normalizeTextRange(blocks, tr)

  const segments: RangeSegment[] = []
  const push = (block: Block | undefined, from: number, to: number) => {
    // 表格等原子块 content 为空，没有可着色的正文
    if (!block || block.type === 'table' || block.content.length === 0) return
    const lo = Math.max(0, Math.min(block.content.length, Math.trunc(from)))
    const hi = Math.max(lo, Math.min(block.content.length, Math.trunc(to)))
    if (hi > lo) segments.push({ block, from: lo, to: hi })
  }
  const toEncoded = (block: Block, offset: number) =>
    renderedOffsetToEncodedOffset(block.content, block.renderSegments, offset)

  const startBlock = byId.get(start.blockId)
  const endBlock = byId.get(end.blockId)
  if (startBlock && endBlock && startBlock.id === endBlock.id) {
    push(startBlock, toEncoded(startBlock, start.offset), toEncoded(endBlock, end.offset))
    return segments
  }
  if (startBlock) push(startBlock, toEncoded(startBlock, start.offset), startBlock.content.length)
  for (const id of middleBlockIds) {
    const block = byId.get(id)
    if (block) push(block, 0, block.content.length)
  }
  if (endBlock) push(endBlock, 0, toEncoded(endBlock, end.offset))
  return segments
})

/** 选区在所有覆盖块上统一为同一 token 才返回它（工具条激活态口径） */
function commonColorToken(
  segments: RangeSegment[],
  runs: InlineMarkRange[][],
  key: 'color' | 'background',
): string {
  let token = ''
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!
    const value = rangeColorToken(
      runs[i]!,
      segment.from,
      segment.to,
      key,
      segment.block.content.length,
    )
    if (!value) return ''
    if (!token) token = value
    else if (token !== value) return ''
  }
  return token
}

/**
 * 代码块是 CodeMirror 纯文本，行内格式（粗斜体/颜色/链接）对它无意义。
 * 选区只要触及 code 块，就不给通用文本浮条喂 range —— 浮条收起，但选区本身
 * （高亮/复制/删除）照常，故不能改选区状态，只能在这里掐浮条的唯一信号。
 */
/**
 * 正在拖拽建立选区（文本或块级），或已按下、手势已武装。
 *
 * 期间任何浮层都不得出现：格式工具条要等 mouseup 后再弹，块左侧的入口按钮也不浮出。
 * 用「武装 + 拖拽中」两个状态而不是只看拖拽标志 —— 按下后指针刚移动的几像素里还没有
 * 选区，但用户已经在拖拽语境里了。
 */
const isSelectionDragging = computed(() =>
  selection.isDragging.value
  || selection.dragStartBlockId.value !== null
  || selection.textDragAnchor.value !== null
  || selection.isTextDragging.value)

// 拖拽一开始就把已打开的网页链接浮条收掉：拖拽期间不允许任何浮层留在屏幕上
watch(isSelectionDragging, (dragging) => {
  if (dragging) hideChipToolbarNow()
})

/** 行内格式工具条只服务文字落点：落点在这些块上时没有可格式化的文字目标 */
const NO_INLINE_FORMAT_TYPES = new Set<string>(['image', 'divider', 'table'])

const formatToolbarRange = computed(() => {
  // 拖拽过程中不弹格式工具条：选区落定（mouseup）后再出现
  if (isSelectionDragging.value) return null
  const tr = selection.textRange.value
  if (!tr) return null
  const blocks = blockStore.getBlocksByPage(props.pageId)
  // 落点（head）是非文本块：例如从文字拖到图片上，工具条不应锚在起点文字块上方
  const headBlock = blocks.find(block => block.id === tr.head.blockId)
  if (headBlock && NO_INLINE_FORMAT_TYPES.has(headBlock.type)) return null
  return textRangeIncludesBlockType(blocks, tr, 'code') ? null : tr
})

const rangeFormat = computed<InlineMarkAttrs | null>(() => {
  const segments = rangeSegments.value
  if (segments.length === 0) return null
  const runs = segments.map(segment => readInlineMarks(segment.block.format, segment.block.content.length))

  const attrs: InlineMarkAttrs = {}
  for (const key of ['bold', 'italic', 'underline', 'strike'] as const) {
    const active = segments.every((segment, i) =>
      rangeHasAttr(runs[i]!, segment.from, segment.to, key, segment.block.content.length))
    if (active) attrs[key] = true
  }
  const color = commonColorToken(segments, runs, 'color')
  if (color) attrs.color = color
  const background = commonColorToken(segments, runs, 'background')
  if (background) attrs.background = background
  return attrs
})

/**
 * 跨块选区的对齐（工具条激活态）：所有覆盖块一致才显示那一项，否则按默认左对齐。
 * 与 `rangeFormat` 同口径 —— 都是「选区在所有这些块上是否同一状态」。
 */
const rangeAlign = computed<BlockAlign>(() => {
  const segments = rangeSegments.value
  if (segments.length === 0) return 'left'
  const first = blockAlignOf(segments[0]!.block.format)
  return segments.every(segment => blockAlignOf(segment.block.format) === first) ? first : 'left'
})

/**
 * 覆盖块的**对齐**一变，正文就横向重排：高亮矩形与工具条位置都是拖拽时量的 DOM 实测值，
 * 而 `textRange` 本身没变 ⇒ 不重量的话，文字已经居中、蓝带和工具条还钉在原位。
 * 等 DOM 落定（nextTick）再量，否则量到的仍是旧位置。
 */
watch(
  () => rangeSegments.value.map(segment => `${segment.block.id}:${blockAlignOf(segment.block.format)}`).join('|'),
  () => { void nextTick(refreshTextHighlight) },
)

/** 对齐按块生效：写覆盖到的每一块（已经是目标值的跳过，不产生无谓落库） */
function applyRangeAlign(value: BlockAlign) {
  for (const segment of rangeSegments.value) {
    if (blockAlignOf(segment.block.format) === value) continue
    void blockStore.updateBlockFormat(segment.block.id, { align: value })
  }
}

/** 工具条动作：逐块切换格式；正文未变时 store 只更新 format 并调度保存 */
function applyRangeMark(key: InlineMarkKey, token: string | null) {  for (const segment of rangeSegments.value) {
    const textLength = segment.block.content.length
    const marks = readInlineMarks(segment.block.format, textLength)
    let next: InlineMarkRange[]
    if (key === 'color' || key === 'background') {
      const current = rangeColorToken(marks, segment.from, segment.to, key, textLength)
      if (token && current !== token) {
        const patch: InlineMarkAttrs = {}
        patch[key] = token
        next = setInlineMarkRange(marks, segment.from, segment.to, patch, textLength)
      } else {
        next = clearInlineMarkRange(marks, segment.from, segment.to, [key], textLength)
      }
    } else if (rangeHasAttr(marks, segment.from, segment.to, key, textLength)) {
      next = clearInlineMarkRange(marks, segment.from, segment.to, [key], textLength)
    } else {
      const patch: InlineMarkAttrs = {}
      patch[key] = true
      next = setInlineMarkRange(marks, segment.from, segment.to, patch, textLength)
    }
    if (sameInlineMarks(marks, next)) continue
    void blockStore.updateBlockContent(segment.block.id, segment.block.content, {
      commitTags: false,
      inlineMarks: next,
    })
  }
}

/** 选区浮层句柄：Ctrl+K 经它打开链接面板（定位与二级互斥都在浮层内部） */
const toolbarRef = ref<InstanceType<typeof InlineFormatToolbar> | null>(null)

/**
 * 「添加链接」的三态（与 wrapPageRefState 同一条判据链）。
 *
 * 差别只有两处：标题判据换 `linkTitleRejectionHint`（`|` 在链接标题里合法，页名不行）；
 * 置灰文案说「链接文字」而不是「页面名」。「覆盖已渲染单元」照旧拦 —— 把一段已有
 * chip / 标签包进标题位，产出的字面里带语法字符，渲染时必定断链。
 */
const linkState = computed<{ enabled: boolean; hint?: string; text: string } | null>(() => {
  const tr = selection.textRange.value
  if (!tr) return null
  if (tr.anchor.blockId !== tr.head.blockId) return null

  const block = blockStore.getBlock(tr.anchor.blockId)
  if (!block || block.type !== 'text') return null

  const lo = Math.min(tr.anchor.offset, tr.head.offset)
  const hi = Math.max(tr.anchor.offset, tr.head.offset)
  if (hi <= lo) return null

  const blocker = firstNonPlainUnitInRange(block.content, block.renderSegments, lo, hi)
  if (blocker) {
    const label = NON_PLAIN_UNIT_LABEL[blocker.kind]
    const named = blocker.visible ? ` ${blocker.visible}` : ''
    return { enabled: false, hint: `选区覆盖了${label}${named}，不能作为链接文字`, text: '' }
  }

  // 标题判的是**要写进 `[ ]` 的那份原文**（编码切片），不是屏幕上的渲染字面
  const encLo = renderedOffsetToEncodedOffset(block.content, block.renderSegments, lo)
  const encHi = renderedOffsetToEncodedOffset(block.content, block.renderSegments, hi)
  const raw = block.content.slice(encLo, encHi)
  const hint = linkTitleRejectionHint(raw)
  return hint ? { enabled: false, hint, text: raw } : { enabled: true, text: raw }
})

/**
 * 把渲染态的单块选区包成 `[文字](url)`。
 *
 * 与 wrapRangeAsPageRef 同一条写回链，只把规划器换成 `planTextRangeLinkWrap`
 * （那个保留选区的行内格式）。收场同样必须 flushSave：写回时 `renderSegments`
 * 已过时被清掉，不立刻落库的话块会停在裸字面态，用户以为没生效。
 */
async function wrapRangeAsInlineLink(title: string, url: string) {
  const tr = selection.textRange.value
  if (!tr) return
  const plan = planTextRangeLinkWrap(blockStore.getBlocksByPage(props.pageId), tr, title, url)
  if (!plan) return

  await blockStore.updateBlockContent(plan.blockId, plan.content, { inlineMarks: plan.inlineMarks })

  // 收场与 wrapRangeAsPageRef 同口径：结束选区（浮条随之关闭）、光标落 `)` 之后。
  // `caretOffset` 是**内容偏移**（`lo + 字面长度` = `)` 的下一位），而 `activateBlock`
  // 收的是 **ProseMirror 文档位置**（首位之前 = 1），所以必须 +1；少这一步光标停在
  // 隐藏尾巴 `(` 前面，虽看着在 chip 末尾，接着打字却写进了隐藏语法里。
  //
  // 先丢掉拖选留下的点击坐标：`focusActiveEditor` 的优先级是「点击坐标 > cursorPos」，
  // 而这份坐标来自**选区起点那次 mousedown**（渲染态拖选必然留下它，键盘选则没有）。
  // 不清的话本轮 cursorPos 直接被它顶掉，光标落在鼠标按下处，`consumeCursorPos` 也
  // 不会被消费（`pendingCursorPos` 一直挂着）。
  selection.clearTextSelection()
  editorStore.consumeClickCoords()
  editorStore.activateBlock(plan.blockId, plan.caretOffset + 1)
  void blockStore.flushSave(plan.blockId)
}

/**
 * 「转为页面引用」按钮的状态（D1/D2/D3）。
 *
 * - 跨 block → `null`：没有单一页名语义，能力**永不成立**，不渲染（置灰会误导
 *   用户去改文本再试）。
 * - 单块但选区覆盖已渲染单元（`[[X]]` / `#tag` / `@日期`）→ 置灰：编码层的原文
 *   带语法字符，包裹会产出 `[[[[X]]]]` 这类断链，而屏幕上完全看不出来。
 * - 单块纯文本但字面非法（含 `[ ] |`、换行、空白）→ 置灰。
 * - 全部成立 → 可点。
 *
 * 用**渲染偏移**判单元、用**编码切片**判字面：前者是用户眼见，后者才是要写进
 * `[[ ]]` 的那份原文。
 */
const wrapPageRefState = computed<{ enabled: boolean; hint?: string } | null>(() => {
  const tr = selection.textRange.value
  if (!tr) return null
  if (tr.anchor.blockId !== tr.head.blockId) return null

  const block = blockStore.getBlock(tr.anchor.blockId)
  // 表格等原子块的 content 不承载正文，没有「单块文本」可包
  if (!block || block.type !== 'text') return null

  const lo = Math.min(tr.anchor.offset, tr.head.offset)
  const hi = Math.max(tr.anchor.offset, tr.head.offset)
  // 零长选区（点击残留）没有可包的文字：不渲染按钮。以前会跌进下面的
  // 「覆盖了单元」分支，给出一个指向完全错误方向的提示。
  if (hi <= lo) return null

  const blocker = firstNonPlainUnitInRange(block.content, block.renderSegments, lo, hi)
  if (blocker) {
    const label = NON_PLAIN_UNIT_LABEL[blocker.kind]
    const named = blocker.visible ? ` ${blocker.visible}` : ''
    return { enabled: false, hint: `选区覆盖了${label}${named}，不能作为页面名` }
  }

  const encLo = renderedOffsetToEncodedOffset(block.content, block.renderSegments, lo)
  const encHi = renderedOffsetToEncodedOffset(block.content, block.renderSegments, hi)
  const hint = pageNameRejectionHint(block.content.slice(encLo, encHi))
  if (hint) return { enabled: false, hint }
  return { enabled: true }
})

/**
 * 就地把选区文本包成 `[[页名]]`（D4–D7）。
 *
 * 体感约束：**内容必须立刻变**。曾经把 `await createPage(name)` 放在写回之前，
 * 真机上那是一次 SQLite 落库往返，用户点完按钮到看见包裹结果之间的空白期就是他
 * 抱怨的「延迟」。现在写回在前（本地改 `block.content` 是同步的），页面与落库都
 * 甩到后台 —— 顺序仍然正确，因为提交时点建页（`create_missing_pages`）会在这次
 * 写回的保存里按 title 建页并补 link，前端那次 createPage 只负责让侧栏与 `[[`
 * 搜索立刻可见，失败也不影响引用成立。
 */
async function wrapRangeAsPageRef() {
  const tr = selection.textRange.value
  if (!tr) return
  const block = blockStore.getBlock(tr.anchor.blockId)
  if (!block) return

  const lo = Math.min(tr.anchor.offset, tr.head.offset)
  const hi = Math.max(tr.anchor.offset, tr.head.offset)
  const encLo = renderedOffsetToEncodedOffset(block.content, block.renderSegments, lo)
  const encHi = renderedOffsetToEncodedOffset(block.content, block.renderSegments, hi)

  const check = validatePageName(block.content.slice(encLo, encHi))
  if (!check.ok) {
    editorStore.showToast(check.message, 'error')
    return
  }
  const name = check.name

  // 补空与 `[[` 补全插页同源（inline-unit-pad 单源）：本功能属于「插入新单元」语义，
  // 左右邻居按编码原文判，块首/已有空白不补，`((type))` 收尾不补左。
  const padded = padUnitForContent(block.content, encLo, encHi, `[[${name}]]`)
  const result = await blockStore.replaceTextRange(props.pageId, tr, padded)
  if (!result) return

  // 收场：结束选区（浮条随之关闭）、光标落 `]]` 之后，可直接接着写。
  // 丢掉拖选留下的点击坐标：它比 cursorPos 优先，不清会让光标落回鼠标按下处。
  selection.clearTextSelection()
  editorStore.consumeClickCoords()
  editorStore.activateBlock(result.id, result.cursorPos)

  // 立刻落库，不等 300ms 防抖：写回时 `renderSegments` 被清空（索引已过时），
  // 不 flush 的话块会停在裸 `[[页名]]` 的纯文本态，用户以为没生效。
  void blockStore.flushSave(result.id)

  // 页面实例放后台（幂等）：只为让侧栏「最近」与 `[[` 补全立刻可见，
  // 引用成立不依赖它——同一次保存里 Rust 会按 title 建页并补 link。
  void pageStore
    .getOrCreatePageByTitle(name)
    .catch((err: unknown) =>
      editorStore.showToast(`页面「${name}」未能创建：${(err as Error).message}`, 'error'),
    )
}

// ── 拖放指示器（模块级共享状态，渲染一次） ──
// 所有 Block 的 useBlockDragDrop 写入同一组 ref，这里统一渲染单个 <BlockDropIndicator>，
// 复现原全局 .drop-indicator DOM 元素行为，避免跨容器拖拽时残留指示器。
const {
  style: indicatorStyle,
  cssClass: indicatorClass,
  visible: indicatorVisible
} = useSharedDropIndicator()

// ── 监听结构变化重建树（#118 D2：结构签名 watch，免疫式收口）──
// 签名读面 = buildTree 的全部输入（id / parentId / pos / pageId / 块对象身份 / 数组身份），
// 不读 content / format / renderSegments ⇒ 打字、格式、renderSegments 写回不触发重建。
// 任何结构写 —— 替换、push、原地 mutate、回滚赋值 —— 必使签名变化 ⇒ 树重建，
// 正确性长在读侧派生里，不依赖写方「记得 bump」（不变量哨兵：BlockList.structure-sync.test.ts）。
const structureSig = computed(() =>
  blockStore.blocks.map((b) => [b.id, b.parentId, b.pos, b.pageId, b])
)
watch(structureSig, () => {
  syncFromStore()
})

// ── 页面 ID 变化时清除选区，树同步由结构签名 watch 触发 ──
watch(() => props.pageId, (newId, oldId) => {
  if (newId !== oldId) {
    selection.clearSelection()
    selection.clearTextSelection()
    syncFromStore()
  }
})

// ── 撤销栈（ADR-0046）：本页整页加载完成后建立/接管（幂等）──
// 收口在 BlockList 内部而不是各调用方：/page（Page/index.vue）与 /ideas（IdeasList.vue）
// 两处都各自加载页面，若各自接线必然漂移。前置条件是**整页已加载** —— 残缺快照会在撤销时
// 把未加载的块当「新增」软删。isPageFullyLoaded 读的是非响应式 Set，故用「页 id + 块数」
// 这个派生值作观察源（既随 blocks 变化重算，又不会在「切到块数相同的另一页」时漏触发）；
// 块数为 0 同样不建栈（空快照入栈 = 撤销时整页被软删）。
watch(
  () => {
    const count = blockStore.getBlocksByPage(props.pageId).length
    if (!blockStore.isPageFullyLoaded(props.pageId)) return ''
    return count > 0 ? `${props.pageId}:${count}` : ''
  },
  (key) => {
    if (key) ensureStack(props.pageId)
  },
  { immediate: true },
)

onMounted(() => {
  syncFromStore()
  document.addEventListener('mousemove', handleDocMouseMove)
  document.addEventListener('mouseup', handleDocMouseUp)
  document.addEventListener('keydown', handleDocKeyDown)
  document.addEventListener('keydown', handleDocKeyDownCapture, true)
  document.addEventListener('keydown', handleDocUndoRedoKeyDown, true)
  document.addEventListener('paste', handleDocPaste, true)
  rootEl.value?.addEventListener('mouseover', onChipMouseOver)
  rootEl.value?.addEventListener('mouseout', onChipMouseOut)
  rootEl.value?.addEventListener(CHIP_CREATED_EVENT, onChipCreatedFromTyping)
  // 文本选区覆盖层高亮需随滚动/缩放重绘（视口矩形会失效）；块选区走 resize/layout 路径
  document.addEventListener('scroll', handleViewportScroll, true)
  window.addEventListener('resize', handleViewportResize)
  // 折叠侧栏只改内容容器宽度，不派发 resize：不订阅就是「高亮整段留在旧坐标」（见 layout-change.ts）
  offLayoutChange = onLayoutChange(handleViewportResize)
  // 重挂载（切 tab / 切 pane）后选中集合可能没变，签名 watcher 不会触发，这里补一记
  syncBlockSelectionObserver()
  nextTick(scheduleBlockSelectionRefresh)
})

onBeforeUnmount(() => {
  document.removeEventListener('mousemove', handleDocMouseMove)
  document.removeEventListener('mouseup', handleDocMouseUp)
  document.removeEventListener('keydown', handleDocKeyDown)
  document.removeEventListener('keydown', handleDocKeyDownCapture, true)
  document.removeEventListener('keydown', handleDocUndoRedoKeyDown, true)
  document.removeEventListener('paste', handleDocPaste, true)
  rootEl.value?.removeEventListener('mouseover', onChipMouseOver)
  rootEl.value?.removeEventListener('mouseout', onChipMouseOut)
  rootEl.value?.removeEventListener(CHIP_CREATED_EVENT, onChipCreatedFromTyping)
  document.removeEventListener('scroll', handleViewportScroll, true)
  window.removeEventListener('resize', handleViewportResize)
  offLayoutChange?.()
  offLayoutChange = null
  blockSelectionRefresh.cancel()
  blockSelectionObserver?.disconnect()
  blockSelectionObserver = null
})
</script>

<template>
  <div
    ref="rootEl"
    class="block-root-list"
    :class="{ 'is-selection-dragging': isSelectionDragging, 'has-block-selection': !!blockSelectionSignature }"
    @mousedown="handleBlankAreaMousedown"
    @click="handleBlankAreaClick"
  >
    <!-- 根级任务进度条：顶层 block（页面根 block 的子 block）含任务项时显示在列表顶部 -->
    <TaskProgressBar
      v-if="rootTaskProgress"
      :done="rootTaskProgress.done"
      :total="rootTaskProgress.total"
      class="block-list-task-progress"
    />

    <!-- 根级拖拽列表：与 Block 子级列表共用同一实现（BlockDraggableList），
         接线只有一份，避免两处配置漂移。落库由 @drag-end 统一接管。 -->
    <BlockDraggableList
      v-model="tree"
      :page-id="pageId"
      :parent-id="null"
      :depth="0"
      @drag-end="handleDragEnd"
    />
    <!-- 底部留白由根容器自身的 padding-bottom 承担（单击落在根上即进末尾空块），
         不再单独渲染命中层：单独一层会被根容器的布局压掉宽度。 -->

    <!-- 拖放指示器：模块级共享状态，整个 BlockList 只渲染一次。
         由各 Block 的 useBlockDragDrop.handleDragMove 写入共享 ref。 -->
    <BlockDropIndicator
      :style="indicatorStyle"
      :css-class="indicatorClass"
      :visible="indicatorVisible"
    />

    <!-- 网页链接悬浮条（ADR-0067）：chip 与卡片/预览块共用一条 -->
    <WebLinkToolbar />

    <!-- 块选区覆盖层（ADR-0065）：连续段合并成单层矩形，替代逐块的 `.cb-selected::after`。
         挂在 rootEl 内用 absolute + 内容坐标：滚动时合成器整层搬动，与块零时差；
         裁剪交给滚动容器的 overflow，不再手动按视口裁一刀。 -->
    <div
      v-for="(rect, i) in blockSelectionPaint"
      :key="`block-sel-${i}`"
      class="block-selection-rect"
      :style="{ top: `${rect.top}px`, left: `${rect.left}px`, width: `${rect.width}px`, height: `${rect.height}px`, borderRadius: rect.borderRadius }"
    />

    <!-- 文本选区覆盖层高亮（ADR-0035 D4）：Teleport 到 body，避免 transform 祖先困住 fixed 定位（ADR-0032 铁律 2） -->
    <Teleport to="body">
      <div
        v-for="(rect, i) in textSelectionPaint"
        :key="i"
        class="text-selection-rect"
        :style="{ top: `${rect.top}px`, left: `${rect.left}px`, width: `${rect.width}px`, height: `${rect.height}px`, borderRadius: rect.borderRadius }"
      />
    </Teleport>

    <!-- 跨块文本选区工具条：选区由本组件持有（编辑器在拖拽越阈值后已失活），
         定位复用与高亮同一份矩形；格式按块回写 block.format.inlineMarks。 -->
    <InlineFormatToolbar
      ref="toolbarRef"
      :range="formatToolbarRange"
      :range-rect="highlightRects[0] ?? null"
      :range-format="rangeFormat"
      :block-align="rangeAlign"
      :wrap-page-ref="wrapPageRefState"
      :link="linkState"
      @apply-range="applyRangeMark"
      @apply-align="applyRangeAlign"
      @wrap-page-ref="wrapRangeAsPageRef"
      @add-link="wrapRangeAsInlineLink"
    />

    <!-- 落点闪烁层（#109）：矩形与上一层同理 Teleport 到 body —— fixed 定位会被 transform 祖先困住。
         矩形量的是「内容区 + 属性区」的墨迹（测量收口在 useRestoreFlash，#115），只覆盖有内容的非空白区域。
         淡出时长由 UNDO_FLASH_MS 单源下发（#115）：与 JS 清空计时共用同一常量，不会漂。 -->
    <Teleport to="body">
      <div
        v-for="(rect, i) in flashRects"
        :key="i"
        class="restore-flash-rect"
        :style="{ top: `${rect.top}px`, left: `${rect.left}px`, width: `${rect.width}px`, height: `${rect.height}px`, animationDuration: `${UNDO_FLASH_MS}ms` }"
      />
    </Teleport>
  </div>
</template>

<style lang="scss" scoped>
/* 根容器类名与列表行 `.block-list`（BulletRender 的 marker + 正文两列）彻底分开：
   同名时全局列表行样式 `display:flex + align-items:baseline` 会把本容器当行处理，
   底部留白与末尾空行都会被 baseline 行布局压掉。 */
.block-root-list {
  /* 块选区覆盖层（absolute）的定位原点；无 z-index，不新建层叠上下文，
     覆盖层与块内容的 z 序仍在根上下文比较（见 .block-selection-rect 注释） */
  position: relative;
  padding-left: 0;
  /* 40px 自身留白 + 原 .page-body 的 space-6 gap（已由 Backlinks 的 margin-top 承担，
     见 _page.scss）——留白因此连续可命中，单击任意位置都能落到末尾空行。 */
  padding-bottom: calc(40px + var(--space-6));
  min-height: 100px;
}

/* 根级任务进度条（列表顶部）：左缘对齐根级 block 的 bullet 圆点左缘
   （bullet 列宽 20px − 圆点 6px 后居中 → 左缘 7px）；与下方列表间隔一个 space-3 */
.block-list-task-progress {
  margin: var(--space-2) 0 var(--space-3) 0px;
}

/* 块选区覆盖层（ADR-0065）：一个连续段一条矩形，段内没有内部边界 —— DPR≠1 时
   才不会在块缝处漏细缝 / 叠深色（逐块 ::after 的老做法必然复发，见 _block.scss）。
   absolute 挂在 rootEl 内随内容滚动（勘误：fixed + 视口坐标在快速滚动时与块错位一帧以上），
   裁剪由滚动容器的 overflow 完成。层级钉在 chrome 之下（$z-sticky - 1）：盖住块内
   全部内容（含 sticky 表头），但 bullet / 拖拽柄 / 表格行列条 / 文本选区矩形不被染色。 */
.block-selection-rect {
  position: absolute;
  pointer-events: none;
  background: var(--selection-bg);
  z-index: calc(var(--z-sticky) - 1);
}

/* 文本选区覆盖层高亮：position:fixed + 视口矩形，pointer-events 穿透。
   圆角由绘制层按「暴露角」逐矩形写进 inline border-radius（见 `cornerRadiusOf`）：
   相切的行矩形之间保持直角，弧只出现在整段外轮廓上。 */
.text-selection-rect {
  position: fixed;
  pointer-events: none;
  background: var(--selection-bg);
  z-index: var(--z-sticky);
}

/* 撤销 / 重做落点的闪烁矩形：与文本选区同色（同为「这段内容」的提示），一次淡出后由
   useRestoreFlash 的计时器清空矩形列表；时长由模板 inline style 从 UNDO_FLASH_MS
   单源下发（#115），此处不再写死。 */
.restore-flash-rect {
  position: fixed;
  pointer-events: none;
  background: var(--selection-bg);
  border-radius: var(--radius-sm);
  z-index: var(--z-sticky);
  animation: restore-flash-fade ease-out forwards;
}

@keyframes restore-flash-fade {
  from {
    opacity: 1;
  }

  to {
    opacity: 0;
  }
}
</style>
