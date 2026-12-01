import type { Editor } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import type { Ref } from 'vue'

import { DATE_REF_CLICK_EVENT, type DateRefClickPayload } from '../../extensions/DateRefExtension'
import type { DateRefKindSelectEvent } from '../../extensions/DateRefTriggerExtension'
import { INLINE_TAG_CLICK_EVENT, type InlineTagClickPayload } from '../../extensions/InlineTagExtension'
import {
  closeRelationshipMenuByEditor,
  notifyRelationshipMenuSelect,
} from '../../extensions/RelationshipTriggerExtension'
import { WIKI_LINK_CLICK_EVENT, type WikiLinkClickPayload } from '../../extensions/WikiLinkExtension'
import { getRelationshipLabel } from '../../types/relationship'
import { docToText } from '../../utils/editor-text'

export interface RelationshipMenuApi {
  open: (opts: {
    view: EditorView
    position: { x: number; y: number }
    range: { from: number; to: number }
    initialQuery?: string
    onSelect: (type: string) => void
  }) => void
  close: () => void
}

/** PageLinkMenu 暴露的实例方法（供 DOM 事件表调用） */
export interface WikiLinkMenuApi {
  confirmSelect: () => void
  close: () => void
  selectNext: () => void
  selectPrev: () => void
}

/** TagMenu 暴露的实例方法（供 DOM 事件表调用） */
export interface TagMenuApi {
  confirmSelect: () => void
  close: () => void
  selectNext: () => void
  selectPrev: () => void
}

/** date-ref 面板打开配置（DateRefClickPayload + 弹出位置） */
export type DateRefPanelConfig = DateRefClickPayload & { position: { x: number; y: number } }

export interface EditorEventCtx {
  emit: (event: string, ...args: unknown[]) => void
  getEditor: () => Editor | undefined
  /** 正文 + 行内格式；缺省时退回 getText()（无格式）。 */
  getContentPayload?: () => { text: string; marks: unknown }
  props: { blockId: string }
  menuVisible: Ref<boolean>
  menuPosition: Ref<{ x: number; y: number }>
  menuRange: Ref<{ from: number; to: number }>
  menuQuery: Ref<string>
  menuRef: Ref<WikiLinkMenuApi | null>
  /** wiki-link 菜单锚点（光标所在 DOM 元素），供 PageLinkMenu 内的 BasePopover 避让/翻转（ADR-0038）。 */
  menuAnchorEl: Ref<HTMLElement | null>
  // ── tag 菜单（#tag 选择，类比 wiki-link）──
  tagMenuVisible: Ref<boolean>
  tagMenuPosition: Ref<{ x: number; y: number }>
  tagMenuRange: Ref<{ from: number; to: number }>
  tagMenuQuery: Ref<string>
  tagMenuRef: Ref<TagMenuApi | null>
  /** tag 菜单锚点（光标所在 DOM 元素），供 TagMenu 内的 BasePopover 避让/翻转（ADR-0038）。 */
  tagMenuAnchorEl: Ref<HTMLElement | null>
  kindSelectorVisible: Ref<boolean>
  kindSelectorPosition: Ref<{ left: number; top: number; bottom: number }>
  kindSelectorRange: Ref<{ from: number; to: number }>
  // Vue 的 ref() 会对类实例做 UnwrapRef 深展开（丢失 EditorView 的内部成员），
  // 此处只写不读，用 unknown 接收调用方各形态的 view ref，避免边界处类型不可赋值。
  kindSelectorView: Ref<unknown>
  relMenu: RelationshipMenuApi
  openDateRefPanel: (cfg: DateRefPanelConfig, source: string) => void
  closeWikiLinkMenuByEditor: () => void
  closeTagMenuByEditor: () => void
  /** inline `#tag` chip 点击 → 标签聚合页（编辑态与渲染态同口径，ADR-0050 D7） */
  navigateToTag: (tagId: string) => void
  /** `[[wiki link]]` 点击 → 页面导航（编辑态与渲染态同口径） */
  navigateToPage: (pageName: string) => void
  /** `[[wiki link]]` Ctrl/⌘+Click → 在另一栏打开目标页（ADR-0059） */
  openPageInOtherPane: (pageName: string) => void
}

/**
 * 声明式事件表：把 Editor 内 14 个手抄的 DOM CustomEvent handler 收敛到一处。
 * 调用方用 `useDomEvents(view.dom, createEditorEvents(ctx))` 统一注册/清理。
 *
 * 保留 DOM CustomEvent 传输通道（TipTap 扩展够不到父 Vue 组件实例，
 * 且载荷是 ProseMirror 运行时引用需按引用直达）——见 docs/adr/0016。
 * 本函数本身不依赖任何 Vue 组件实例，因此可在测试中以 stub ctx 直接驱动。
 */
export function createEditorEvents(ctx: EditorEventCtx): Record<string, (e: Event) => void> {
  function handleRelationshipTrigger(event: Event) {
    const customEvent = event as CustomEvent<{
      view: EditorView
      position: number
      range: { from: number; to: number }
      relationshipType: string
    }>
    const { view, position, range } = customEvent.detail
    const coords = view.coordsAtPos(position)

    ctx.relMenu.open({
      view,
      position: { x: coords.left, y: coords.bottom + 6 },
      range,
      initialQuery: '',
      onSelect: (newType) => {
        const editor = ctx.getEditor()
        if (!editor) return
        const { state, view: edView } = editor
        const tr = state.tr

        // 检查光标后面是否有自动补全的 ))
        const docSize = state.doc.content.size
        let endPos = range.to
        if (endPos + 2 <= docSize) {
          const afterText = state.doc.textBetween(endPos, endPos + 2)
          if (afterText === '))' || afterText === '））') {
            endPos += 2
          }
        }

        // 替换从 range.from 到 endPos 的内容为 ((label))（编辑态显示中文；保存时 encode 转回 type）
        const label = getRelationshipLabel(newType)
        tr.insertText(`((${label}))`, range.from, endPos)

        // 设置光标到末尾
        let newCursorPos = range.from + label.length + 4 // (( + label + ))
        // 原子单元口径（inline-unit-keyboard 选择闸门）：编辑既有 typed 单元的类型段时，
        // 紧随的 [[X]] 使 `((label))[[X]]` 构成完整单元 —— 光标跳到单元之后，
        // 不停在其内部（否则下一输入会劈开单元）
        const rest = tr.doc.textBetween(newCursorPos, tr.doc.content.size, '\n', '\u0000')
        const followLink = rest.match(/^\[\[[^\]]*\]\]/)
        if (followLink) newCursorPos += followLink[0].length
        tr.setSelection(TextSelection.create(tr.doc, newCursorPos))

        edView.dispatch(tr)
        notifyRelationshipMenuSelect()
        closeRelationshipMenuByEditor()
      },
    })
  }

  function handleRelationshipClose(_event: Event) {
    // 扩展在 '(( ' 模式被破坏时（Backspace / 输入字符 / 转义）
    // 派发此事件，关闭关系菜单 UI。
    ctx.relMenu.close()
  }

  function handleDateRefTrigger(event: Event) {
    const customEvent = event as CustomEvent<{
      view: EditorView
      position: number
      range: { from: number; to: number }
      kind: 'schedule' | 'deadline'
    }>
    const { view, position, range, kind } = customEvent.detail
    const coords = view.coordsAtPos(position)

    // PM 节点不携带 blockId，需借助 .block[data-block-id] 包裹层从 DOM 解析
    let blockId: string | null
    try {
      const domAt = view.domAtPos(position)
      let domEl: Node | null = domAt.node
      if (domEl && domEl.nodeType === Node.TEXT_NODE) domEl = domEl.parentElement
      // 用可选调用而非 instanceof Element：测试与跨 realm 场景下可能是非 Element 的假节点
      const blockEl = (domEl as Element | null)?.closest?.('[data-block-id]') as HTMLElement | null
      blockId = blockEl?.dataset?.blockId ?? null
    } catch {
      blockId = null
    }

    ctx.openDateRefPanel(
      {
        blockId: blockId || '',
        from: range.from,
        to: range.to,
        kind,
        iso: new Date().toISOString().slice(0, 10),
        recurrence: 'none',
        leadMinutes: 0,
        position: { x: coords.left, y: coords.bottom + 6 },
      },
      'editor',
    )
  }

  function handleDateRefClick(event: Event) {
    const customEvent = event as CustomEvent<DateRefClickPayload>
    const { from, to, kind, iso, recurrence, leadMinutes } = customEvent.detail

    const target = event.target as HTMLElement
    const rect = target.getBoundingClientRect()

    ctx.openDateRefPanel(
      {
        blockId: ctx.props.blockId || '',
        from,
        to,
        kind,
        iso,
        recurrence,
        leadMinutes,
        position: { x: rect.left, y: rect.bottom + 6 },
      },
      'editor',
    )
  }

  // 编辑态 inline `#tag` chip 点击 → 标签聚合页（InlineTagExtension 派发；
  // 与渲染态 handleContentClick 的 .block-tag 分支同口径，ADR-0050 D7）
  function handleInlineTagClick(event: Event) {
    const { tagId } = (event as CustomEvent<InlineTagClickPayload>).detail
    if (!tagId) return
    ctx.navigateToTag(tagId)
  }

  // 编辑态 `[[wiki link]]` 点击 → 页面导航（WikiLinkExtension 派发；
  // 与渲染态 handleContentClick 的 .block-link 分支同口径）。
  // Ctrl/⌘+Click 时分流到另一栏（ADR-0059）。
  function handleWikiLinkClick(event: Event) {
    const { page, openInOtherPane } = (event as CustomEvent<WikiLinkClickPayload>).detail
    if (!page) return
    if (openInOtherPane) {
      ctx.openPageInOtherPane(page)
      return
    }
    ctx.navigateToPage(page)
  }

  function handleDateRefKindSelect(event: Event) {
    const customEvent = event as CustomEvent<DateRefKindSelectEvent>
    const { view, range, coords } = customEvent.detail
    ctx.kindSelectorView.value = view
    ctx.kindSelectorRange.value = range
    ctx.kindSelectorPosition.value = { left: coords.left, top: coords.top, bottom: coords.bottom }
    ctx.kindSelectorVisible.value = true
  }

  function handleDateRefKindSelectClose(_event: Event) {
    ctx.kindSelectorVisible.value = false
  }

  function handleWikiLinkTrigger(event: Event) {
    const customEvent = event as CustomEvent<{
      view: EditorView
      position: number
      range: { from: number; to: number }
      query: string
    }>

    const { view, position, range, query } = customEvent.detail
    const coords = view.coordsAtPos(position)

    // 由 ProseMirror 文本位置反查光标所在 DOM 元素作为 BasePopover 避让锚点（ADR-0038）。
    // 文本节点取其父元素；反查失败则置 null，PageLinkMenu 回退到 position 模式。
    try {
      const node = view.domAtPos(position).node
      ctx.menuAnchorEl.value =
        node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement)
    } catch {
      ctx.menuAnchorEl.value = null
    }

    ctx.menuPosition.value = { x: coords.left, y: coords.bottom + 8 }
    ctx.menuRange.value = range
    ctx.menuQuery.value = query
    ctx.menuVisible.value = true
  }

  function handleWikiLinkUpdate(event: Event) {
    const customEvent = event as CustomEvent<{
      query: string
    }>

    ctx.menuQuery.value = customEvent.detail.query
  }

  function handleWikiLinkClose() {
    ctx.menuVisible.value = false
    ctx.closeWikiLinkMenuByEditor()
  }

  function handleWikiLinkMenuEnter() {
    ctx.menuRef.value?.confirmSelect()
  }

  function handleWikiLinkMenuEscape() {
    ctx.menuRef.value?.close()
  }

  function handleWikiLinkMenuArrowDown() {
    ctx.menuRef.value?.selectNext()
  }

  function handleWikiLinkMenuArrowUp() {
    ctx.menuRef.value?.selectPrev()
  }

  // ── tag 菜单（#tag 选择，类比 wiki-link）──────────────────────

  function handleTagTrigger(event: Event) {
    const customEvent = event as CustomEvent<{
      view: EditorView
      position: number
      range: { from: number; to: number }
      query: string
    }>

    const { view, position, range, query } = customEvent.detail
    const coords = view.coordsAtPos(position)

    try {
      const node = view.domAtPos(position).node
      ctx.tagMenuAnchorEl.value =
        node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement)
    } catch {
      ctx.tagMenuAnchorEl.value = null
    }

    ctx.tagMenuPosition.value = { x: coords.left, y: coords.bottom + 8 }
    ctx.tagMenuRange.value = range
    ctx.tagMenuQuery.value = query
    ctx.tagMenuVisible.value = true
  }

  function handleTagUpdate(event: Event) {
    const customEvent = event as CustomEvent<{ query: string }>
    ctx.tagMenuQuery.value = customEvent.detail.query
  }

  function handleTagClose() {
    ctx.tagMenuVisible.value = false
    ctx.closeTagMenuByEditor()
  }

  function handleTagMenuEnter() {
    ctx.tagMenuRef.value?.confirmSelect()
  }

  function handleTagMenuEscape() {
    ctx.tagMenuRef.value?.close()
  }

  function handleTagMenuArrowDown() {
    ctx.tagMenuRef.value?.selectNext()
  }

  function handleTagMenuArrowUp() {
    ctx.tagMenuRef.value?.selectPrev()
  }

  function handleEnterAsBlock(event: Event) {
    const customEvent = event as CustomEvent<{ type: string; pos?: number; x?: number }>
    switch (customEvent.detail.type) {
      case 'split':
        ctx.emit('split', customEvent.detail.pos ?? 0)
        break
      case 'delete':
        ctx.emit('delete')
        break
      case 'merge':
        ctx.emit('merge')
        break
      case 'indent':
        ctx.emit('indent')
        break
      case 'outdent':
        ctx.emit('outdent')
        break
      case 'moveUp':
        ctx.emit('moveUp', customEvent.detail.x)
        break
      case 'moveDown':
        ctx.emit('moveDown', customEvent.detail.x)
        break
      case 'moveLeft':
        ctx.emit('moveLeft', customEvent.detail.x)
        break
      case 'moveRight':
        ctx.emit('moveRight', customEvent.detail.x)
        break
      case 'toDivider':
        // 空段落输入 `---` 后的回车/空格：块侧负责转类型并续建空段落
        ctx.emit('toDivider')
        break
      case 'toCallout':
        // 空段落输入 `|` 后的空格：块侧清字面并设 format.callout，光标留在块内
        ctx.emit('toCallout')
        break
      case 'exitEdit':
        ctx.emit('exitEdit')
        break
      case 'save': {
        const editor = ctx.getEditor()
        if (editor) {
          const payload = ctx.getContentPayload?.()
          if (payload) {
            ctx.emit('save', payload.text, undefined, payload.marks)
          } else {
            // 兜底也走落库口径：TipTap 的 getText 会跳过 hardBreak（段内换行丢失）。
            ctx.emit('save', docToText(editor.state.doc))
          }
        }
        break
      }
    }
  }

  /**
   * Delete 在行尾的「下方可删」询问。事件是 cancelable 的：块侧**同步**判定
   * 下方是否紧邻无文本编辑态叶块（image / divider）并 preventDefault，
   * 扩展据此决定是否接管这次按键。
   */
  function handleDeleteNextBlock(event: Event) {
    ctx.emit('deleteNext', event)
  }

  return {
    'delete-next-block': handleDeleteNextBlock,
    'wiki-link-trigger': handleWikiLinkTrigger,
    'wiki-link-update': handleWikiLinkUpdate,
    'wiki-link-close': handleWikiLinkClose,
    'wiki-link-menu-enter': handleWikiLinkMenuEnter,
    'wiki-link-menu-escape': handleWikiLinkMenuEscape,
    'wiki-link-menu-arrowdown': handleWikiLinkMenuArrowDown,
    'wiki-link-menu-arrowup': handleWikiLinkMenuArrowUp,
    'tag-trigger': handleTagTrigger,
    'tag-update': handleTagUpdate,
    'tag-close': handleTagClose,
    'tag-menu-enter': handleTagMenuEnter,
    'tag-menu-escape': handleTagMenuEscape,
    'tag-menu-arrowdown': handleTagMenuArrowDown,
    'tag-menu-arrowup': handleTagMenuArrowUp,
    'enter-as-block': handleEnterAsBlock,
    'relationship-trigger': handleRelationshipTrigger,
    'relationship-close': handleRelationshipClose,
    'dateRefTrigger': handleDateRefTrigger,
    [DATE_REF_CLICK_EVENT]: handleDateRefClick,
    [INLINE_TAG_CLICK_EVENT]: handleInlineTagClick,
    [WIKI_LINK_CLICK_EVENT]: handleWikiLinkClick,
    'dateRefKindSelect': handleDateRefKindSelect,
    'dateRefKindSelectClose': handleDateRefKindSelectClose,
  }
}
