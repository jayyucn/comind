<script setup lang="ts">
import { defaultKeymap, indentWithTab } from '@codemirror/commands'
import { css } from '@codemirror/lang-css'
import { go } from '@codemirror/lang-go'
import { html } from '@codemirror/lang-html'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { python } from '@codemirror/lang-python'
import { rust } from '@codemirror/lang-rust'
import { sql } from '@codemirror/lang-sql'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { oneDark, oneDarkHighlightStyle } from '@codemirror/theme-one-dark'
import { EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { ChevronDown, TextWrap } from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'

import { useTheme } from '../../../../composables/useTheme'
import { useEditorStore } from '../../../../stores/editor'
import { showCopyFeedback } from '../../../../utils/copy-feedback'
import BasePopover from '../../../common/BasePopover.vue'
import { codeCollapseState } from './code-collapse-state'
import { codeHoverState } from './code-hover-state'
import { codeTitleFocus } from './code-title-focus'

const props = withDefaults(defineProps<{
  blockId: string
  content: string
  language?: string
  readonly?: boolean
  /** 块 format 原样（标题存 `format.codeTitle`，不新增字段定义） */
  blockFormat?: Record<string, unknown>
}>(), {
  language: 'plain',
  readonly: false,
  blockFormat: () => ({}),
})

const emit = defineEmits<{
  (e: 'save', content: string): void
  (e: 'split', cursorPos: number): void
  (e: 'merge'): void
  (e: 'delete'): void
  (e: 'indent'): void
  (e: 'outdent'): void
  (e: 'move-up', x?: number): void
  (e: 'move-down', x?: number): void
  (e: 'backspace-empty'): void
  (e: 'exit-edit'): void
  (e: 'cursor-change', pos: number): void
  (e: 'selection-change', payload: { from: number; to: number; contentChanged: boolean }): void
  (e: 'language-change', lang: string): void
  (e: 'title-change', title: string): void
  (e: 'request-activate'): void
}>()

const editorRef = ref<HTMLDivElement | null>(null)
const wrapperRef = ref<HTMLDivElement | null>(null)
const view = shallowRef<EditorView | null>(null)
const langButtonRef = ref<HTMLButtonElement | null>(null)
const showLangMenu = ref(false)
const menuPosition = ref({ x: 0, y: 0 })
const currentLang = ref(props.language || 'plain')
const editorStore = useEditorStore()
const { resolvedTheme } = useTheme()

/** 折叠（chevron 切换）：按 blockId 持久化到模块级 Map，本页面内组件重挂载后状态不丢失 */
const collapsed = ref(codeCollapseState.get(props.blockId) ?? false)
watch(collapsed, (v) => codeCollapseState.set(props.blockId, v))

/**
 * 指针悬停：让 toolbar 的可见性不只依赖 `:hover`。
 * 激活/失活会整体重挂载本组件，`:hover` 要等下一次鼠标事件才重算 —— 中间那一拍
 * 工具栏会掉下去再浮上来（激活时「闪一下」）。悬停态记在模块级，新实例读回即显示。
 */
const hovered = ref(codeHoverState.get(props.blockId))
function onPointerEnter() {
  hovered.value = true
  codeHoverState.enter(props.blockId)
}
function onPointerLeave() {
  hovered.value = false
  codeHoverState.leave(props.blockId, wrapperRef.value?.isConnected === true)
}
/** 自动换行：仅本地状态，刷新块即重置 */
const wrap = ref(false)

// 代码块标题：真源在 `format.codeTitle`，本地 v-model 只在提交（失焦 / Enter / 卸载）时回写。
// 不回写就会出现「编辑完切走标题消失」——组件随 isActive 切换而重挂载，本地 ref 必丢。
const savedTitle = computed(() => {
  const t = props.blockFormat?.codeTitle
  return typeof t === 'string' ? t : ''
})
const headerLabel = ref(savedTitle.value)
const titleInputRef = ref<HTMLInputElement | null>(null)

// 外部改动（撤销/多栏同步）回灌到输入框；正在输入时不打断
watch(savedTitle, (v) => {
  if (document.activeElement === titleInputRef.value) return
  if (v !== headerLabel.value) headerLabel.value = v
})

function commitTitle() {
  if (props.readonly) return
  const next = headerLabel.value.trim()
  if (next !== headerLabel.value) headerLabel.value = next
  if (next === savedTitle.value) return
  emit('title-change', next)
}

/** 标题聚焦态：空白标题在未聚焦时显示「代码块」（充当类型标签），
 *  聚焦后才露出输入提示，避免每个空标题都顶着一句"请输入…"当装饰。 */
const titleFocused = ref(false)
const titlePlaceholder = computed(() => {
  if (!props.readonly && titleFocused.value) return '请输入代码块名称'
  return '代码块'
})

/** 渲染态点标题：整个 header 都在选区忽略区里，mousedown 会被 Block 层守卫挡掉
 *  （不激活块），标题必须自己请求激活，并把「聚焦我」的意图带到重挂载后的新实例。 */
function onTitleMousedown(e: MouseEvent) {
  if (!props.readonly) return
  e.preventDefault()
  e.stopPropagation()
  codeTitleFocus.request(props.blockId)
  emit('request-activate')
}

const languages = [
  { id: 'plain', label: 'Plain Text' },
  { id: 'javascript', label: 'JavaScript' },
  { id: 'typescript', label: 'TypeScript' },
  { id: 'python', label: 'Python' },
  { id: 'go', label: 'Go' },
  { id: 'rust', label: 'Rust' },
  { id: 'sql', label: 'SQL' },
  { id: 'bash', label: 'Bash' },
  { id: 'json', label: 'JSON' },
  { id: 'html', label: 'HTML/CSS' },
]

const currentLangLabel = computed(() => {
  const lang = languages.find(l => l.id === currentLang.value)
  return lang?.label || 'Plain Text'
})

function getLanguageExtension(lang: string) {
  switch (lang) {
    case 'javascript':
    case 'typescript':
      return javascript({ typescript: lang === 'typescript' })
    case 'python':
      return python()
    case 'json':
      return json()
    case 'html':
    case 'html-css':
      return html()
    case 'css':
      return css()
    case 'sql':
      return sql()
    case 'rust':
      return rust()
    case 'go':
      return go()
    default:
      return []
  }
}

const githubHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: '#cf222e' },
  { tag: tags.operator, color: '#cf222e' },
  { tag: tags.special(tags.variableName), color: '#24292e' },
  { tag: tags.typeName, color: '#6f42c1' },
  { tag: tags.atom, color: '#005cc5' },
  { tag: tags.number, color: '#005cc5' },
  { tag: tags.definition(tags.variableName), color: '#6f42c1' },
  { tag: tags.string, color: '#0a3069' },
  { tag: tags.special(tags.string), color: '#0a3069' },
  { tag: tags.comment, color: '#6a737d' },
  { tag: tags.variableName, color: '#24292e' },
  { tag: tags.tagName, color: '#22863a' },
  { tag: tags.bracket, color: '#24292e' },
  { tag: tags.meta, color: '#e36209' },
  { tag: tags.link, color: '#0a3069', textDecoration: 'underline' },
  { tag: tags.heading, fontWeight: 'bold', color: '#24292e' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strong, fontWeight: 'bold' },
  { tag: tags.bool, color: '#005cc5' },
  { tag: tags.null, color: '#005cc5' },
  { tag: tags.className, color: '#6f42c1' },
  { tag: tags.propertyName, color: '#005cc5' },
  { tag: tags.function(tags.variableName), color: '#6f42c1' },
  { tag: tags.function(tags.propertyName), color: '#6f42c1' },
])

const githubTheme = EditorView.theme({
  '&': {
    fontSize: '14px',
    backgroundColor: '#f6f8fa',
    color: '#24292e',
    border: '1px solid #d0d7de',
    borderRadius: '6px',
  },
  '.cm-content': {
    fontFamily: "'SFMono-Regular', 'Consolas', 'Liberation Mono', 'Menlo', monospace",
    padding: '12px 12px 12px 12px',
    minHeight: '60px',
    caretColor: '#0969da',
    backgroundColor: 'transparent',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--bg-base)',
    color: '#6a737d',
    border: 'none',
    paddingLeft: '8px',
    paddingRight: '8px',
    borderRight: '1px solid #d0d7de',
  },
  '.cm-activeLineGutter': {
    // backgroundColor: '#eff1f3',
    backgroundColor: 'transparent',
  },
  '.cm-activeLine': {
    // backgroundColor: '#eff1f3',
    backgroundColor: 'transparent',

  },
  '.cm-cursor': {
    borderLeftColor: '#0969da',
  },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': {
    // backgroundColor: '#b6d5f5',
    backgroundColor: 'transparent',
  },
  '.cm-scroller': {
    overflow: 'auto',
  },
  '.cm-line': {
    padding: '0 4px',
  },
})

/** 取 pos 的屏幕水平坐标。jsdom（单测）或隐藏态下测量可能抛错，回退 0（仅用于跨块落列提示） */
function caretLeft(v: EditorView, pos: number): number {
  try {
    return v.coordsAtPos(pos)?.left ?? 0
  } catch {
    return 0
  }
}

function createEditor() {
  if (!editorRef.value) return

  if (view.value) {
    view.value.destroy()
  }

  const extensions = [
    lineNumbers(),
    highlightActiveLine(),
    highlightActiveLineGutter(),
    // 内置撤销历史已禁用（ADR-0046 D2）：`history()` 状态字段与 `historyKeymap`
    // （Mod-z / Mod-y / Mod-u 的绑定位都在其中）一并去掉 —— 代码块编辑态的 Ctrl+Z
    // 统一归 BlockList 的 document 捕获处理器，不留第二个栈（D7 拒绝中间态）。
    EditorView.editable.of(!props.readonly),
    ...(wrap.value ? [EditorView.lineWrapping] : []),
    keymap.of([
      // 跨块上下导航：光标在首/末「视觉行」时交给 Block 层（词处理器模型，
      // 与 PM 端 EnterAsBlockExtension 的 endOfTextblock('up'/'down') 语义一致；
      // 视觉行判定在 wrap 开启时同样正确）。不在边界则返回 false，
      // 落入 defaultKeymap 的 cursorLineUp/Down（块内移动 + 原生滚动）。
      {
        key: 'ArrowUp',
        run: () => {
          if (props.readonly) return false
          const v = view.value
          if (!v) return false
          const head = v.state.selection.main.head
          if (head <= v.lineBlockAt(0).to) {
            emit('move-up', caretLeft(v, head))
            return true
          }
          return false
        }
      },
      {
        key: 'ArrowDown',
        run: () => {
          if (props.readonly) return false
          const v = view.value
          if (!v) return false
          const head = v.state.selection.main.head
          if (head >= v.lineBlockAt(v.state.doc.length).from) {
            emit('move-down', caretLeft(v, head))
            return true
          }
          return false
        }
      },
      // 空文档按 Backspace → 交给 Block 层转为 text（Notion 惯例）；
      // 非空则返回 false 落入 defaultKeymap 正常删字符。
      {
        key: 'Backspace',
        run: () => {
          if (props.readonly) return false
          const v = view.value
          if (!v || v.state.doc.length !== 0) return false
          emit('backspace-empty')
          return true
        }
      },
      ...defaultKeymap,
      indentWithTab,
      {
        key: 'Mod-]',
        run: () => {
          if (!props.readonly) {
            emit('indent')
          }
          return true
        }
      },
      {
        key: 'Mod-[',
        run: () => {
          if (!props.readonly) {
            emit('outdent')
          }
          return true
        }
      },
      {
        key: 'Mod-ArrowUp',
        run: () => {
          if (!props.readonly) {
            emit('move-up')
          }
          return true
        }
      },
      {
        key: 'Mod-ArrowDown',
        run: () => {
          if (!props.readonly) {
            emit('move-down')
          }
          return true
        }
      },
      {
        key: 'Escape',
        run: () => {
          emit('exit-edit')
          return true
        }
      }
    ]),
    resolvedTheme.value === 'dark' ? oneDark : githubTheme,
    resolvedTheme.value === 'dark' ? syntaxHighlighting(oneDarkHighlightStyle) : syntaxHighlighting(githubHighlightStyle),
    getLanguageExtension(currentLang.value),
    EditorView.updateListener.of((update) => {
      if (update.docChanged && !props.readonly) {
        emit('save', update.state.doc.toString())
      }
      if (update.selectionSet) {
        emit('cursor-change', update.state.selection.main.head)
      }
      // 选区上报（撤销历史用）：与正文改动同事务时标 contentChanged，语义同 Editor.vue
      if (!props.readonly && (update.docChanged || update.selectionSet)) {
        const { from, to } = update.state.selection.main
        emit('selection-change', { from, to, contentChanged: update.docChanged })
      }
    }),
  ]

  const state = EditorState.create({
    doc: props.content,
    extensions
  })

  view.value = new EditorView({
    state,
    parent: editorRef.value
  })
}

async function copyCode() {
  try {
    await navigator.clipboard.writeText(props.content)
    showCopyFeedback(editorStore.showToast, true)
  } catch {
    showCopyFeedback(editorStore.showToast, false)
  }
}

watch(
  () => props.content,
  (newContent) => {
    if (view.value && view.value.state.doc.toString() !== newContent) {
      view.value.dispatch({
        changes: {
          from: 0,
          to: view.value.state.doc.length,
          insert: newContent
        }
      })
    }
  }
)

watch(
  () => props.language,
  (newLang) => {
    if (newLang && newLang !== currentLang.value) {
      currentLang.value = newLang
      createEditor()
    }
  }
)

watch(currentLang, (newLang) => {
  if (view.value && newLang !== props.language) {
    emit('language-change', newLang)
  }
})

watch(
  () => props.readonly,
  () => {
    createEditor()
  }
)

watch(resolvedTheme, () => {
  createEditor()
  nextTick(() => {
    view.value?.focus()
  })
})

/** wrap 切换：lineWrapping extension 不可热插拔，所以重建编辑器；
 *  注意 readonly 模式下没有 watch(readonly) 之后的 nextTick focus，但 wrap
 *  仅影响视觉，不应抢焦点，所以在 nextTick 里把焦点放回。 */
watch(wrap, () => {
  if (!editorRef.value) return
  const hadFocus = view.value?.hasFocus === true
  createEditor()
  if (hadFocus) {
    nextTick(() => view.value?.focus())
  }
})

/** chevron 展开时把焦点放回编辑器，让用户能继续在原位编辑 */
watch(collapsed, (isCollapsed) => {
  if (!isCollapsed) {
    nextTick(() => view.value?.focus())
  }
})

onMounted(() => {
  // 重挂载时把悬停态接回来（`:hover` 此刻还没重算，读它只能兜底）。
  if (codeHoverState.get(props.blockId) || wrapperRef.value?.matches(':hover')) {
    hovered.value = true
    codeHoverState.enter(props.blockId)
  }
  createEditor()
  // 由「点标题激活」进来的：焦点归标题输入框，别让编辑器抢走。
  // 必须排在 `Block.focusActiveEditor`（nextTick → rAF → focus）之后 —— 它是父组件
  // watch(isActive) 起的链路，注册更早；同一帧内 rAF 按注册顺序执行，所以这里再让一层。
  if (codeTitleFocus.consume(props.blockId)) {
    nextTick(() => {
      requestAnimationFrame(() => titleInputRef.value?.focus())
    })
    return
  }
  if (view.value) {
    view.value.focus()
  }
})

onBeforeUnmount(() => {
  // 卸载不会派发 input 的 change 事件（切块 / 失活重挂载），这里补一次提交
  commitTitle()
  if (view.value) {
    view.value.destroy()
  }
})

function selectLanguage(lang: string) {
  currentLang.value = lang
  showLangMenu.value = false
  createEditor()
  nextTick(() => {
    view.value?.focus()
  })
}

function updateMenuPosition() {
  if (langButtonRef.value) {
    const rect = langButtonRef.value.getBoundingClientRect()
    menuPosition.value = {
      x: rect.left,
      y: rect.bottom + 4,
    }
  }
}

function toggleMenu() {
  showLangMenu.value = !showLangMenu.value
  if (showLangMenu.value) {
    updateMenuPosition()
  }
}

function syncContent(content: string, pos?: number) {
  if (view.value) {
    view.value.dispatch({
      changes: {
        from: 0,
        to: view.value.state.doc.length,
        insert: content
      }
    })
    if (pos !== undefined) {
      view.value.dispatch({
        selection: { anchor: pos }
      })
    }
  }
}

function focus(pos?: number | 'start' | 'end') {
  if (view.value) {
    view.value.focus()
    if (typeof pos === 'number') {
      // 钳进合法区间：撤销/重做恢复的是撤销前的位置，内容可能已被撤短
      view.value.dispatch({
        selection: { anchor: Math.max(0, Math.min(pos, view.value.state.doc.length)) }
      })
    } else if (pos === 'start') {
      view.value.dispatch({
        selection: { anchor: 0 }
      })
    } else if (pos === 'end') {
      view.value.dispatch({
        selection: { anchor: view.value.state.doc.length }
      })
    }
  }
}

/** 激活块时按点击坐标落光标（Block.focusActiveEditor 的「点击坐标」分支）。
 *  CM 的 posAtCoords 收 viewport 坐标；null 表示点落在文档外（行号槽/留白），
 *  回退行尾 —— 与 PM Editor.vue 的 focusAtCoords 同口径。 */
function focusAtCoords(x: number, y: number) {
  if (!view.value) return
  const pos = view.value.posAtCoords({ x, y })
  if (pos === null) {
    focus('end')
    return
  }
  view.value.focus()
  view.value.dispatch({ selection: { anchor: pos }, scrollIntoView: true })
}

/** 恢复一段选区（撤销/重做）：from === to 即为折叠光标。两端都钳进合法区间。 */
function focusRange(from: number, to: number) {
  if (!view.value) return
  const len = view.value.state.doc.length
  const f = Math.max(0, Math.min(from, len))
  const t = Math.max(f, Math.min(to, len))
  view.value.focus()
  view.value.dispatch({ selection: { anchor: f, head: t } })
}

function getText() {
  return view.value?.state.doc.toString() ?? ''
}

function markSaved() { }

function getEditor() {
  return view.value
}

defineExpose({ syncContent, focus, focusAtCoords, focusRange, getText, markSaved, getEditor })
</script>

<template>
  <div
    ref="wrapperRef"
    class="code-editor-wrapper"
    :class="{ 'is-collapsed': collapsed, 'is-menu-open': showLangMenu, 'is-hovered': hovered }"
    @pointerenter="onPointerEnter"
    @pointerleave="onPointerLeave"
  >
    <header
      class="code-header"
      data-text-selection-ignore
    >
      <div class="left-content">
        <button
          type="button"
          class="code-toggle"
          :aria-expanded="!collapsed"
          aria-label="折叠代码块"
          @mousedown.stop
          @click.stop="collapsed = !collapsed"
        >
          <span
            class="code-toggle-chevron"
            :class="{ 'is-collapsed': collapsed }"
          ><ChevronDown /></span>
        </button>
        <input
          ref="titleInputRef"
          v-model="headerLabel"
          type="text"
          class="code-title"
          :class="{ 'is-hint': !readonly && titleFocused }"
          :readonly="readonly"
          :tabindex="readonly ? -1 : 0"
          aria-label="代码块标题"
          :placeholder="titlePlaceholder"
          @mousedown="onTitleMousedown"
          @focus="titleFocused = true"
          @change="commitTitle"
          @blur="titleFocused = false; commitTitle()"
          @keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
        >
      </div>

      <div class="code-toolbar">
        <button
          ref="langButtonRef"
          type="button"
          class="code-toolbar-btn"
          @click.stop="toggleMenu"
        >
          <span>{{ currentLangLabel }}</span>
          <span class="code-toolbar-arrow">▾</span>
        </button>
        <span
          class="code-toolbar-divider"
          aria-hidden="true"
        />
        <button
          type="button"
          class="code-toolbar-btn"
          :class="{ active: wrap }"
          :aria-pressed="wrap"
          @click.stop="wrap = !wrap"
        >
          <TextWrap :size="14" />
          自动换行
        </button>
        <span
          class="code-toolbar-divider"
          aria-hidden="true"
        />
        <button
          type="button"
          class="code-toolbar-btn"
          title="复制"
          @click.stop="copyCode"
        >
          <svg
            class="copy-icon"
            viewBox="0 0 16 16"
            width="14"
            height="14"
            fill="currentColor"
            aria-hidden="true"
          >
            <path
              d="M0 6.75C0 5.784.784 5 1.75 5h1.5a.75.75 0 0 1 0 1.5h-1.5a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 0 0 .25-.25v-1.5a.75.75 0 0 1 1.5 0v1.5A1.75 1.75 0 0 1 9.25 16h-7.5A1.75 1.75 0 0 1 0 14.25Z"
            />
            <path
              d="M5 1.75C5 .784 5.784 0 6.75 0h7.5C15.216 0 16 .784 16 1.75v7.5A1.75 1.75 0 0 1 14.25 11h-7.5A1.75 1.75 0 0 1 5 9.25Zm1.75-.25a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25Z"
            />
          </svg>
          <span class="code-toolbar-text">复制</span>
        </button>
        <BasePopover
          :visible="showLangMenu"
          :position="menuPosition"
          :anchor-el="langButtonRef"
          placement="bottom"
          @close="showLangMenu = false"
        >
          <div class="lang-menu">
            <div
              v-for="lang in languages"
              :key="lang.id"
              :class="['lang-item', { active: lang.id === currentLang }]"
              @click="selectLanguage(lang.id)"
            >
              {{ lang.label }}
            </div>
          </div>
        </BasePopover>
      </div>
    </header>
    <div
      v-show="!collapsed"
      class="code-editor-body"
    >
      <div
        ref="editorRef"
        class="code-editor-container"
      />
    </div>
  </div>
</template>

<style scoped>
.code-editor-wrapper {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm, 6px);
  overflow: hidden;
  /* 头部透明（不设背景），仅正文代码区有底色 */
}

/* ── Header（透明，无底色）── */
.code-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2, 8px);
  padding: 4px 6px 4px 4px;
  background: transparent;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  /* 头部是纯交互区（折叠开关 / 语言 / 换行 / 复制），拖拽不应选中文字 */
  user-select: none;
}

.code-editor-wrapper:not(.is-collapsed) .code-header {
  border-bottom: 1px solid var(--border);
}

/* ── Left content ── */
.left-content {
  display: flex;
  align-items: center;
  gap: var(--space-1, 4px);
  flex: 1 1 auto;
  min-width: 0;
}

/* 标题输入：外观就是 header 上的一段文字（无边框、无底色、无轮廓），
 * 否则会落回原生 input 的白底 + 灰框，暗色主题下尤其刺眼。
 * 宽度吃满 header 剩余空间（左侧只有折叠按钮，右侧让给工具栏）。 */
.code-title {
  flex: 1 1 auto;
  width: 100%;
  min-width: 0;
  padding: 2px 4px;
  border: none;
  border-radius: 4px;
  background: transparent;
  outline: none;
  appearance: none;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: var(--text-xs);
  line-height: inherit;
}

/* 空标题：未聚焦时占位文字当类型标签用（与 header 同色），
 * 聚焦后才是弱化提示（--text-tertiary） */
.code-title::placeholder {
  color: var(--text-secondary);
}

.code-title.is-hint::placeholder {
  color: var(--text-tertiary);
}

.code-title:focus {
  color: var(--text-primary);
}

/* 渲染态：标题作为「进编辑态」的入口可点，但不接受 Tab 聚焦（readonly 元素默认进
 * 键盘序列，会平白多一个焦点停靠点） */
.code-title[readonly] {
  cursor: text;
  caret-color: transparent;
}



/* 左侧折叠按钮 */
.code-toggle {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1, 4px);
  padding: 2px 6px;
  background: transparent;
  border: none;
  border-radius: 4px;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: var(--font-medium);
  cursor: pointer;
}

.code-toggle:hover {
  background: var(--bg-active);
  color: var(--text-primary);
}

.code-toggle-chevron {
  display: inline-block;
  font-size: 10px;
  transition: transform var(--dur-base) var(--ease-out);
}

.code-toggle-chevron.is-collapsed {
  transform: rotate(-90deg);
}

/* 右侧工具栏：hover 才显示（与原来 hover 浮层一致）。
 * visibility 随 opacity 一起隐藏，否则 opacity:0 的按钮仍可 Tab 聚焦。
 * 语言菜单 Teleport 到 body —— 指针移进菜单就不再 hover 本 wrapper，若不额外兜住，
 * 工具栏会在菜单展开期间整条消失，锚点按钮跟着没了。
 * is-hovered 是 `:hover` 的跨重挂载副本：激活/失活会换掉整个节点，`:hover` 要等下一次
 * 鼠标事件才重算，只靠伪类会闪一下。 */
.code-toolbar {
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  gap: var(--space-1, 4px);
  opacity: 0;
  visibility: hidden;
  transition: opacity var(--dur-base), visibility var(--dur-base);
}

.code-editor-wrapper:hover .code-toolbar,
.code-editor-wrapper.is-hovered .code-toolbar,
.code-editor-wrapper.is-menu-open .code-toolbar {
  opacity: 1;
  visibility: visible;
}

.code-toolbar-btn {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1, 4px);
  padding: 3px 8px;
  background: transparent;
  border: none;
  border-radius: 4px;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  cursor: pointer;
  transition: background var(--dur-fast), color var(--dur-fast);
}

.code-toolbar-btn:hover {
  background: var(--bg-active);
  color: var(--text-primary);
}

.code-toolbar-btn.active {
  color: var(--accent);
  background: var(--accent-subtle);
}

.code-toolbar-btn.active:hover {
  background: var(--accent-bg);
  color: var(--accent-hover);
}

.code-toolbar-arrow {
  font-size: 9px;
  opacity: 0.7;
}

.code-toolbar-divider {
  width: 1px;
  height: 14px;
  background: var(--border);
  margin: 0 2px;
}

.code-toolbar-text {
  margin-left: 2px;
}

.copy-icon {
  width: 14px;
  height: 14px;
}

/* ── Editor body ── */
.code-editor-body {
  background: var(--bg-base);
}

/* 行号（num）区域：两个主题统一用 --bg-base（githubTheme 的 .cm-gutters 只在浅色生效，oneDark 自带背景需覆盖） */
.code-editor-body :deep(.cm-gutters) {
  background-color:  var(--bg-base); 
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
}

.code-editor-body :deep(.cm-activeLineGutter) {
  background: transparent;
}

.code-editor-body :deep(.cm-editor) {
  background: transparent;
}

.code-editor-container {
  min-height: 60px;
}

/* 代码内容左右边距：统一覆盖浅色/深色主题（githubTheme 与 oneDark 的 .cm-content padding 不一致） */
.code-editor-body :deep(.cm-editor .cm-content) {
  padding-right: var(--space-5, 20px);
}

/* 隐藏 .cm-editor 浏览器默认 focus outline（激活态会在 header 下边缘显示为异常虚线） */
.code-editor-body :deep(.cm-editor) {
  outline: none;
  border: none;
}

/* ── Language menu ── */
.lang-menu {
  min-width: 140px;
  overflow: hidden;
}

.lang-item {
  padding: 8px 12px;
  font-size: var(--text-sm);
  color: var(--text-secondary);
  cursor: pointer;
  transition: background var(--dur-base);
}

.lang-item:hover {
  background: var(--bg-hover);
}

.lang-item.active {
  background: var(--accent-subtle);
  font-weight: var(--font-medium);
  color: var(--accent);
  border-left: 2px solid var(--accent);
  padding-left: 10px;
}
</style>
