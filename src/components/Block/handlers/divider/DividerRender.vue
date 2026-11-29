<script setup lang="ts">
/**
 * DividerRender - 分割线块的唯一界面（无编辑态）
 *
 * 无光标叶块：content 恒为空、不接受子块、不承载文本焦点。
 * - 单击热区 = 进入块选区（不产生文本光标）
 * - 点击热区上下 6px 边缘 = 把光标交给相邻段落的行尾/行首（「只想接着写」的近路）
 * - 悬停加深线色、左侧浮出统一入口胶囊（由 Block 外壳提供）
 */
import { computed, inject } from 'vue'

import type { CrossBlockSelection } from '../../../../composables/useCrossBlockSelection'
import { useBlockStore } from '../../../../stores/blocks'
import { useEditorStore } from '../../../../stores/editor'

const props = withDefaults(defineProps<{
  blockId: string
  content: string
  showPlaceholder?: boolean
  blockFormat?: Record<string, unknown>
  fieldValues?: Record<string, unknown>
  // 外壳用它标记「非编辑器渲染器」，不等于无编辑权限；真正的只读表面
  //（Ideas 快照 / 嵌入子树）渲染静态线，不挂本组件。
  readonly?: boolean
}>(), {
  showPlaceholder: false,
  blockFormat: undefined,
  fieldValues: undefined,
  readonly: false,
})

const blockStore = useBlockStore()
const editorStore = useEditorStore()
const selection = inject<CrossBlockSelection | null>('crossBlockSelection', null)

const pageId = computed(() => blockStore.getBlock(props.blockId)?.pageId ?? '')
// 文本拖拽选区不产生块选区，但分割线位于选区内时应与点击选中同观感（线色加深）
const isSelected = computed(() =>
  (selection?.isBlockSelected(props.blockId) ?? false)
  || (selection?.isBlockInTextRange(props.blockId) ?? false))

/** 边缘热区宽度：线本身只有 1px，剩下的高度全是「点得准」的余量 */
const EDGE_HIT = 6

/** 进入块选区（不激活编辑器）。已选中则保持，避免点击已选块反而取消选中 */
function selectSelf() {
  if (!selection || !pageId.value) return
  // 选中块时退出上一个块的编辑态：分割线没有光标，编辑器若还挂着焦点，
  // 键盘输入会继续写进上一块，与「我被选中了」这个唯一状态提示相矛盾。
  if (editorStore.activeBlockId) editorStore.deactivateBlock()
  if (selection.isBlockSelected(props.blockId)) return
  selection.clearSelection()
  selection.toggleBlock(props.blockId, pageId.value)
}

/**
 * 边缘落点：上半区 → 上方段落末尾，下半区 → 下方段落开头。
 * 相邻块若也是分割线则继续跳过（方向键同口径），没有邻居时退回选中本块。
 */
function focusNeighbor(edge: 'top' | 'bottom') {
  const target = edge === 'top'
    ? blockStore.findPreviousFocusableBlock(props.blockId)
    : blockStore.findNextFocusableBlock(props.blockId)
  if (!target) {
    selectSelf()
    return
  }
  // 上方 = 末行（focus('end')）；下方 = 首行（position 1）
  editorStore.activateBlock(target.id, edge === 'bottom' ? 1 : undefined)
}

function onMousedown(e: MouseEvent) {
  if (e.button !== 0) return
  // 分割线没有文本光标：自己接管按下语义，不让外壳走「激活编辑器 / 起文本选区」那条路
  e.preventDefault()
  e.stopPropagation()
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
  const offsetY = e.clientY - rect.top
  if (offsetY < EDGE_HIT) {
    focusNeighbor('top')
    return
  }
  if (offsetY > rect.height - EDGE_HIT) {
    focusNeighbor('bottom')
    return
  }
  if (e.ctrlKey || e.metaKey) {
    selection?.toggleBlock(props.blockId, pageId.value)
    return
  }
  selectSelf()
}

/** 双击 / 长按等同单击：分割线没有「进入编辑」的二级状态 */
function onClick(e: MouseEvent) {
  e.preventDefault()
  e.stopPropagation()
  selectSelf()
}

/** 键盘聚焦与选中态视觉一致：Tab 进来即选中，键盘用户看得出焦点在哪 */
function onFocus() {
  selectSelf()
}
</script>

<template>
  <div
    class="divider-render"
    :class="{ 'is-selected': isSelected }"
    role="separator"
    aria-orientation="horizontal"
    aria-label="分隔线"
    :aria-selected="isSelected"
    tabindex="0"
    @mousedown="onMousedown"
    @click="onClick"
    @focus="onFocus"
  >
    <span class="divider-line" />
  </div>
</template>
