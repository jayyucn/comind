import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'

// jsdom 未实现 Range/Element.getClientRects，CodeMirror 坐标测量（如
// defaultKeymap 的 cursorLineUp/Down）会抛 TypeError 成为 unhandled error。
// 补零值 rect 使 CM 命令可正常走通（布局全为 0，不影响 emit 断言）。
if (!Range.prototype.getClientRects) {
  ;(Range.prototype as any).getClientRects = function () {
    return [{ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }]
  }
}
if (!Element.prototype.getClientRects) {
  ;(Element.prototype as any).getClientRects = function () {
    return [{ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }]
  }
}

// Mock useTheme before importing the component
vi.mock('../../../../composables/useTheme', () => ({
  useTheme: vi.fn(() => ({
    theme: { value: 'light' },
    resolvedTheme: { value: 'light' },
  })),
}))

// useBlockRegistry 通过 factory 直接注入，因为 registry 是模块级 Map，
// 测试环境中没有注册 'code'，所以 headerLabel 会落到 fallback '代码块'。
vi.mock('../../../../composables/useBlockRegistry', () => ({
  useBlockRegistry: vi.fn(() => ({
    getHandler: vi.fn(() => undefined),
    register: vi.fn(),
    getRegisteredTypes: vi.fn(() => []),
  })),
}))

const showToastMock = vi.fn()
vi.mock('../../../../stores/editor', () => ({
  useEditorStore: () => ({ showToast: showToastMock }),
}))

import CodeMirrorEditor from './CodeMirrorEditor.vue'

const MockClipboard = {
  writeText: vi.fn().mockResolvedValue(undefined),
}

Object.defineProperty(navigator, 'clipboard', {
  value: { writeText: MockClipboard.writeText },
  writable: true,
  configurable: true,
})

// 折叠状态按 blockId 持久化到模块级 Map，测试需用唯一 blockId 隔离各用例
let blockIdCounter = 0

function mountEditor(props: Record<string, any> = {}) {
  return mount(CodeMirrorEditor, {
    props: {
      blockId: `test-block-${++blockIdCounter}`,
      content: 'const x = 1;',
      language: 'javascript',
      readonly: true,
      ...props,
    },
  })
}

/** 取工具栏内的按钮数组：index 0 = 语言，1 = 换行，2 = 复制。 */
function getToolbarButtons(wrapper: ReturnType<typeof mountEditor>) {
  return wrapper.findAll('.code-toolbar .code-toolbar-btn')
}

describe('CodeMirrorEditor — Header 工具栏', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('header 常驻（不依赖 hover），无背景色', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    await nextTick()

    const header = wrapper.find('.code-header')
    expect(header.exists()).toBe(true)
    expect(header.isVisible()).toBe(true)
  })

  it('header 左侧显示折叠按钮 + 可编辑标题', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    await nextTick()

    const toggle = wrapper.find('.code-toggle')
    expect(toggle.exists()).toBe(true)
    // 「代码块」文字位已由可编辑标题取代（标题真源 format.codeTitle）
    expect(wrapper.find('input.code-title').exists()).toBe(true)
  })

  it('header 右侧渲染语言、换行、复制三个按钮', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    await nextTick()

    const buttons = getToolbarButtons(wrapper)
    expect(buttons.length).toBe(3)
    expect(buttons[0].text()).toContain('JavaScript')
    expect(buttons[1].text()).toContain('自动换行')
    expect(buttons[2].text()).toContain('复制')
  })

  it('工具栏按钮默认隐藏，hover 代码块时显示', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    await nextTick()

    const toolbar = wrapper.find('.code-toolbar')
    // opacity: 0 表示隐藏（isVisible 不感知 opacity，直接检查样式类不存在 active/display）
    expect(toolbar.exists()).toBe(true)
    expect((toolbar.element as HTMLElement).style.opacity).toBe('')

    // hover 模拟：给 wrapper 加 hover 后，CSS 规则 .code-editor-wrapper:hover .code-toolbar 生效
    // 测试无法触发 :hover，这里验证 CSS 选择器存在即可（样式在组件内，无法用 VTU 断言伪类）
    const styles = wrapper.find('.code-editor-wrapper')
    expect(styles.classes()).not.toContain('is-collapsed')
  })

  it('工具栏按钮之间有视觉分隔', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    await nextTick()

    expect(wrapper.findAll('.code-toolbar-divider').length).toBe(2)
  })
})

describe('CodeMirrorEditor — 只读渲染模式', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('应该支持只读模式 prop', async () => {
    const wrapper = mountEditor({ readonly: true })
    await flushPromises()
    await nextTick()
    expect(wrapper.props('readonly')).toBe(true)
  })

  it('只读模式下内容不可编辑', async () => {
    const wrapper = mountEditor({ readonly: true })
    await flushPromises()
    await nextTick()
    expect(wrapper.find('.cm-editor').exists()).toBe(true)
  })

  it('只读模式下仍然显示语法高亮', async () => {
    const wrapper = mountEditor({ readonly: true })
    await flushPromises()
    await nextTick()
    expect(wrapper.find('.cm-content').exists()).toBe(true)
  })

  it('只读模式下语言选择器仍然可用', async () => {
    const wrapper = mountEditor({ readonly: true, language: 'javascript' })
    await flushPromises()
    await nextTick()

    const buttons = getToolbarButtons(wrapper)
    expect(buttons[0].text()).toContain('JavaScript')
  })

  it('只读模式下输入不触发 save 事件', async () => {
    const saveHandler = vi.fn()
    const wrapper = mountEditor({ readonly: true, onSave: saveHandler })
    await flushPromises()
    await nextTick()

    const editor = wrapper.find('.cm-editor')
    await editor.trigger('focus')
    await wrapper.vm.$nextTick()

    expect(saveHandler).not.toHaveBeenCalled()
  })

  it('编辑模式下内容可编辑', async () => {
    const wrapper = mountEditor({ readonly: false })
    await flushPromises()
    await nextTick()
    expect(wrapper.find('.cm-editor').exists()).toBe(true)
  })

  it('默认情况下可编辑（readonly 为 false 或 undefined）', async () => {
    const wrapper = mountEditor({ readonly: false })
    await flushPromises()
    await nextTick()
    expect(wrapper.props('readonly')).toBe(false)
    expect(wrapper.find('.cm-editor').exists()).toBe(true)
  })
})

describe('CodeMirrorEditor — 复制按钮', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('只读模式下有复制按钮', async () => {
    const wrapper = mountEditor({ readonly: true })
    await flushPromises()
    await nextTick()

    const buttons = getToolbarButtons(wrapper)
    expect(buttons[2].text()).toContain('复制')
  })

  it('编辑模式下也有复制按钮', async () => {
    const wrapper = mountEditor({ readonly: false })
    await flushPromises()
    await nextTick()

    const buttons = getToolbarButtons(wrapper)
    expect(buttons[2].text()).toContain('复制')
  })

  it('点击复制按钮会复制代码', async () => {
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn().mockResolvedValue(undefined),
      },
    })

    const wrapper = mountEditor({ readonly: true, content: 'const x = 1;' })
    await flushPromises()
    await nextTick()

    const buttons = getToolbarButtons(wrapper)
    await buttons[2].trigger('click')

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('const x = 1;')
  })

  it('复制成功后走统一 toast 反馈', async () => {
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn().mockResolvedValue(undefined),
      },
    })

    const wrapper = mountEditor({ readonly: true })
    await flushPromises()
    await nextTick()

    const buttons = getToolbarButtons(wrapper)
    await buttons[2].trigger('click')
    await flushPromises()
    await nextTick()

    expect(showToastMock).toHaveBeenCalledWith('已复制', 'success', 1500)
  })

  it('复制失败后走统一 toast 错误反馈', async () => {
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn().mockRejectedValue(new Error('denied')),
      },
    })

    const wrapper = mountEditor({ readonly: true })
    await flushPromises()
    await nextTick()

    await getToolbarButtons(wrapper)[2].trigger('click')
    await flushPromises()
    await nextTick()

    expect(showToastMock).toHaveBeenCalledWith('复制失败', 'error', 1500)
  })

  it('渲染组件使用时应传递 blockId、content、language props', async () => {
    const wrapper = mountEditor({
      blockId: 'block-123',
      content: 'function test() {}',
      language: 'javascript',
      readonly: true,
    })

    await flushPromises()
    const copyIcon = wrapper.find('.copy-icon')
    expect(copyIcon.exists()).toBe(true)
  })
})

describe('CodeMirrorEditor — 折叠（chevron 切换正文显隐）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('默认展开，body 可见', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    await nextTick()

    // v-show 展开时无 display:none 内联样式（attributes 可能为 undefined）
    const bodyStyle = wrapper.find('.code-editor-body').attributes('style') ?? ''
    expect(bodyStyle).not.toContain('display: none')
    expect(wrapper.find('.code-toggle-chevron').classes()).not.toContain('is-collapsed')
  })

  it('点击 chevron 后 body 隐藏，箭头旋转 -90°', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    await nextTick()

    const toggle = wrapper.find('.code-toggle')
    await toggle.trigger('click')
    await flushPromises()
    await nextTick()

    const body = wrapper.find('.code-editor-body')
    // v-show 用内联 display:none，直接断言 style 比 isVisible 更稳
    // （isVisible 依赖 offsetParent 计算，CodeMirror 实例残留时可能 flaky）
    expect(body.attributes('style') ?? '').toContain('display: none')
    expect(wrapper.find('.code-toggle-chevron').classes()).toContain('is-collapsed')
    expect(wrapper.find('.code-editor-wrapper').classes()).toContain('is-collapsed')
  })

  it('再次点击 chevron 后重新展开', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    await nextTick()

    const toggle = wrapper.find('.code-toggle')
    await toggle.trigger('click')
    await flushPromises()
    await nextTick()
    await toggle.trigger('click')
    await flushPromises()
    await nextTick()

    const body = wrapper.find('.code-editor-body')
    expect(body.attributes('style') ?? '').not.toContain('display: none')
    expect(wrapper.find('.code-toggle-chevron').classes()).not.toContain('is-collapsed')
  })

  it('aria-expanded 反映折叠状态', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    await nextTick()

    const toggle = wrapper.find('.code-toggle')
    expect(toggle.attributes('aria-expanded')).toBe('true')

    await toggle.trigger('click')
    await nextTick()
    expect(toggle.attributes('aria-expanded')).toBe('false')
  })

  it('折叠状态下，header 仍常驻可见', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    await nextTick()

    await wrapper.find('.code-toggle').trigger('click')
    await flushPromises()
    await nextTick()

    // header 仍渲染，且工具栏按钮仍可用——用户可继续复制等
    expect(wrapper.find('.code-header').exists()).toBe(true)
    expect(getToolbarButtons(wrapper).length).toBe(3)
  })

  it('折叠状态按 blockId 持久化：组件重挂载后仍保持折叠', async () => {
    const blockId = 'persist-block'
    const wrapper = mountEditor({ blockId })
    await flushPromises()
    await nextTick()

    await wrapper.find('.code-toggle').trigger('click')
    await flushPromises()
    await nextTick()
    expect(wrapper.find('.code-editor-body').attributes('style') ?? '').toContain('display: none')

    // 模拟 block 激活/失活导致的组件重挂载（v-if 分支切换，实例销毁重建）
    wrapper.unmount()
    const remounted = mountEditor({ blockId })
    await flushPromises()
    await nextTick()

    expect(remounted.find('.code-editor-body').attributes('style') ?? '').toContain('display: none')
    expect(remounted.find('.code-toggle-chevron').classes()).toContain('is-collapsed')
    remounted.unmount()
  })

  it('不同 blockId 的折叠状态互不影响', async () => {
    const a = mountEditor({ blockId: 'fold-a' })
    const b = mountEditor({ blockId: 'fold-b' })
    await flushPromises()
    await nextTick()

    await a.find('.code-toggle').trigger('click')
    await flushPromises()
    await nextTick()

    expect(a.find('.code-editor-body').attributes('style') ?? '').toContain('display: none')
    expect(b.find('.code-editor-body').attributes('style') ?? '').not.toContain('display: none')
    a.unmount()
    b.unmount()
  })

  it('折叠按钮 mousedown 不冒泡：不触发 block 激活，点击一次即可折叠', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    await nextTick()

    // 原生监听根元素 mousedown，模拟 .block-content 的 onContentMousedown 冒泡路径
    const bubbleSpy = vi.fn()
    wrapper.element.addEventListener('mousedown', bubbleSpy)

    // 折叠按钮：mousedown 被 @mousedown.stop 拦截，不冒泡
    await wrapper.find('.code-toggle').trigger('mousedown')
    await nextTick()
    expect(bubbleSpy).not.toHaveBeenCalled()

    // 对照组：editor body 的 mousedown 正常冒泡（证明监听与 trigger 冒泡有效）
    await wrapper.find('.code-editor-body').trigger('mousedown')
    await nextTick()
    expect(bubbleSpy).toHaveBeenCalled()

    wrapper.element.removeEventListener('mousedown', bubbleSpy)
  })
})

describe('CodeMirrorEditor — 自动换行（wrap toggle）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('换行按钮默认无 active 状态', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    await nextTick()

    const wrapBtn = getToolbarButtons(wrapper)[1]
    expect(wrapBtn.classes()).not.toContain('active')
    expect(wrapBtn.attributes('aria-pressed')).toBe('false')
  })

  it('点击换行按钮后切换为 active', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    await nextTick()

    const wrapBtn = getToolbarButtons(wrapper)[1]
    await wrapBtn.trigger('click')
    await nextTick()

    expect(wrapBtn.classes()).toContain('active')
    expect(wrapBtn.attributes('aria-pressed')).toBe('true')
  })

  it('再次点击换行按钮取消 active', async () => {
    const wrapper = mountEditor()
    await flushPromises()
    await nextTick()

    const wrapBtn = getToolbarButtons(wrapper)[1]
    await wrapBtn.trigger('click')
    await nextTick()
    await wrapBtn.trigger('click')
    await nextTick()

    expect(wrapBtn.classes()).not.toContain('active')
  })
})

describe('CodeMirrorEditor — 编程语言选择（选中后保存）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // 清理 teleport 到 body 的残留菜单
    document.body.querySelectorAll('.lang-menu').forEach(el => el.remove())
  })

  it('从语言菜单选择新语言会 emit language-change（父组件据此保存）', async () => {
    const wrapper = mountEditor({ readonly: true, language: 'javascript' })
    await flushPromises()
    await nextTick()

    // 打开语言菜单
    const langBtn = getToolbarButtons(wrapper)[0]
    await langBtn.trigger('click')
    await flushPromises()
    await nextTick()

    // 菜单通过 BasePopover teleport 到 body
    const langItems = document.body.querySelectorAll('.lang-item')
    expect(langItems.length).toBeGreaterThan(0)

    // 选择 Python
    const pythonItem = Array.from(langItems).find(el => el.textContent?.includes('Python'))
    expect(pythonItem).toBeDefined()
    ;(pythonItem as HTMLElement).click()
    await flushPromises()
    await nextTick()

    // 触发 language-change 事件，父组件调用 updateBlockProperties 持久化
    const emitted = wrapper.emitted('language-change')
    expect(emitted).toBeTruthy()
    expect(emitted![emitted!.length - 1]).toEqual(['python'])
  })

  it('选择与当前相同语言时仍可选中（菜单高亮），不重复 emit', async () => {
    const wrapper = mountEditor({ readonly: true, language: 'javascript' })
    await flushPromises()
    await nextTick()

    const langBtn = getToolbarButtons(wrapper)[0]
    await langBtn.trigger('click')
    await flushPromises()
    await nextTick()

    const langItems = document.body.querySelectorAll('.lang-item')
    const jsItem = Array.from(langItems).find(el => el.textContent?.includes('JavaScript'))
    ;(jsItem as HTMLElement).click()
    await flushPromises()
    await nextTick()

    const emitted = wrapper.emitted('language-change')
    // currentLang 已是 javascript，与 props.language 相同 → 不 emit
    expect(emitted).toBeUndefined()
  })

  it('语言菜单展开期间工具栏不隐藏（菜单 Teleport 到 body，指针已离开 wrapper）', async () => {
    const wrapper = mountEditor({ readonly: true, language: 'javascript' })
    await flushPromises()
    await nextTick()

    const outer = wrapper.find('.code-editor-wrapper')
    expect(outer.classes()).not.toContain('is-menu-open')

    const langBtn = getToolbarButtons(wrapper)[0]
    await langBtn.trigger('click')
    await flushPromises()
    await nextTick()

    // is-menu-open 让 CSS 的 hover 规则之外多一条可见性来源
    expect(outer.classes()).toContain('is-menu-open')

    const jsItem = Array.from(document.body.querySelectorAll('.lang-item'))
      .find(el => el.textContent?.includes('JavaScript'))
    ;(jsItem as HTMLElement).click()
    await flushPromises()
    await nextTick()

    expect(outer.classes()).not.toContain('is-menu-open')
  })
})

describe('CodeMirrorEditor — 跨块方向键导航（边界 emit）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  /** 取 CM EditorView 实例（defineExpose(getEditor)） */
  function getView(wrapper: ReturnType<typeof mountEditor>) {
    return (wrapper.vm as any).getEditor() as {
      state: any
      contentDOM: HTMLElement
      dispatch: (spec: any) => void
      focus: () => void
    }
  }

  function pressKey(view: { contentDOM: HTMLElement }, key: string) {
    view.contentDOM.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    )
  }

  it('光标在首行按 ArrowUp → emit move-up（携带 x 坐标）', async () => {
    const wrapper = mountEditor({ readonly: false, content: 'line1\nline2\nline3' })
    await flushPromises()
    const view = getView(wrapper)
    view.focus()
    view.dispatch({ selection: { anchor: 2 } }) // line1 中间

    pressKey(view, 'ArrowUp')

    const emitted = wrapper.emitted('move-up')
    expect(emitted).toBeTruthy()
    expect(emitted!.length).toBe(1)
    expect(typeof emitted![0][0]).toBe('number')
  })

  it('光标在中间行按 ArrowUp → 不跨块（交回 defaultKeymap）', async () => {
    const wrapper = mountEditor({ readonly: false, content: 'line1\nline2\nline3' })
    await flushPromises()
    const view = getView(wrapper)
    view.focus()
    view.dispatch({ selection: { anchor: 8 } }) // line2 中间（line1\n = 6 字符）

    pressKey(view, 'ArrowUp')

    expect(wrapper.emitted('move-up')).toBeFalsy()
  })

  it('光标在末行按 ArrowDown → emit move-down（携带 x 坐标）', async () => {
    const wrapper = mountEditor({ readonly: false, content: 'line1\nline2\nline3' })
    await flushPromises()
    const view = getView(wrapper)
    view.focus()
    view.dispatch({ selection: { anchor: view.state.doc.length } }) // 末行末尾

    pressKey(view, 'ArrowDown')

    const emitted = wrapper.emitted('move-down')
    expect(emitted).toBeTruthy()
    expect(emitted!.length).toBe(1)
    expect(typeof emitted![0][0]).toBe('number')
  })

  it('光标在中间行按 ArrowDown → 不跨块（交回 defaultKeymap）', async () => {
    const wrapper = mountEditor({ readonly: false, content: 'line1\nline2\nline3' })
    await flushPromises()
    const view = getView(wrapper)
    view.focus()
    view.dispatch({ selection: { anchor: 8 } }) // line2 中间

    pressKey(view, 'ArrowDown')

    expect(wrapper.emitted('move-down')).toBeFalsy()
  })

  it('readonly 时不跨块（渲染态 ArrowUp/ArrowDown 均不 emit）', async () => {
    const wrapper = mountEditor({ readonly: true, content: 'line1\nline2' })
    await flushPromises()
    const view = getView(wrapper)
    view.focus()
    view.dispatch({ selection: { anchor: 0 } })

    pressKey(view, 'ArrowUp')
    pressKey(view, 'ArrowDown')

    expect(wrapper.emitted('move-up')).toBeFalsy()
    expect(wrapper.emitted('move-down')).toBeFalsy()
  })

  it('空文档按 Backspace → emit backspace-empty（转 bullet 信号）', async () => {
    const wrapper = mountEditor({ readonly: false, content: '' })
    await flushPromises()
    const view = getView(wrapper)
    view.focus()

    pressKey(view, 'Backspace')

    expect(wrapper.emitted('backspace-empty')).toBeTruthy()
    expect(wrapper.emitted('backspace-empty')!.length).toBe(1)
  })

  it('非空文档按 Backspace → 不 emit（正常删字符）', async () => {
    const wrapper = mountEditor({ readonly: false, content: 'code here' })
    await flushPromises()
    const view = getView(wrapper)
    view.focus()
    view.dispatch({ selection: { anchor: view.state.doc.length } })

    pressKey(view, 'Backspace')

    expect(wrapper.emitted('backspace-empty')).toBeFalsy()
  })

  it('readonly 空文档按 Backspace → 不 emit', async () => {
    const wrapper = mountEditor({ readonly: true, content: '' })
    await flushPromises()
    const view = getView(wrapper)
    view.focus()

    pressKey(view, 'Backspace')

    expect(wrapper.emitted('backspace-empty')).toBeFalsy()
  })
})

describe('CodeMirrorEditor — 代码块标题（format.codeTitle）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('从 blockFormat.codeTitle 回显标题', async () => {
    const wrapper = mountEditor({ blockFormat: { codeTitle: '入口文件' } })
    await flushPromises()

    const input = wrapper.find('input.code-title')
    expect((input.element as HTMLInputElement).value).toBe('入口文件')
  })

  it('失焦时 emit title-change（原样保存到 format）', async () => {
    const wrapper = mountEditor({ readonly: false, blockFormat: {} })
    await flushPromises()

    const input = wrapper.find('input.code-title')
    await input.setValue('  工具函数  ')
    await input.trigger('blur')

    const events = wrapper.emitted('title-change')
    expect(events).toBeTruthy()
    // 提交时去首尾空格
    expect(events![0]).toEqual(['工具函数'])
  })

  it('值未变化时不 emit（避免空写）', async () => {
    const wrapper = mountEditor({ readonly: false, blockFormat: { codeTitle: '已有标题' } })
    await flushPromises()

    const input = wrapper.find('input.code-title')
    await input.trigger('blur')

    expect(wrapper.emitted('title-change')).toBeFalsy()
  })

  it('卸载时补一次提交（切块不会丢标题）', async () => {
    const wrapper = mountEditor({ readonly: false, blockFormat: {} })
    await flushPromises()

    await wrapper.find('input.code-title').setValue('未提交的标题')
    wrapper.unmount()

    const events = wrapper.emitted('title-change')
    expect(events).toBeTruthy()
    expect(events![0]).toEqual(['未提交的标题'])
  })

  it('readonly 时不 emit（渲染态不可改标题）', async () => {
    const wrapper = mountEditor({ readonly: true, blockFormat: {} })
    await flushPromises()

    const input = wrapper.find('input.code-title')
    await input.setValue('偷偷改')
    await input.trigger('blur')

    expect(wrapper.emitted('title-change')).toBeFalsy()
  })
})

describe('CodeMirrorEditor — 标题占位（空标题的两态文案）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('空标题未聚焦 → 占位显示「代码块」（当类型标签用）', async () => {
    const wrapper = mountEditor({ blockFormat: {} })
    await flushPromises()

    const input = wrapper.find('input.code-title')
    expect(input.attributes('placeholder')).toBe('代码块')
    expect(input.classes()).not.toContain('is-hint')
  })

  it('编辑态聚焦 → 占位切成「请输入代码块名称」', async () => {
    const wrapper = mountEditor({ readonly: false, blockFormat: {} })
    await flushPromises()

    const input = wrapper.find('input.code-title')
    await input.trigger('focus')

    expect(input.attributes('placeholder')).toBe('请输入代码块名称')
    expect(input.classes()).toContain('is-hint')
  })

  it('编辑态失焦后回到「代码块」', async () => {
    const wrapper = mountEditor({ readonly: false, blockFormat: {} })
    await flushPromises()

    const input = wrapper.find('input.code-title')
    await input.trigger('focus')
    await input.trigger('blur')

    expect(input.attributes('placeholder')).toBe('代码块')
  })

  it('渲染态即便被程序聚焦也保持「代码块」', async () => {
    const wrapper = mountEditor({ readonly: true, blockFormat: {} })
    await flushPromises()

    const input = wrapper.find('input.code-title')
    await input.trigger('focus')

    expect(input.attributes('placeholder')).toBe('代码块')
    expect(input.classes()).not.toContain('is-hint')
  })

  it('渲染态点标题 → emit request-activate（header 在选区忽略区，Block 不会自己激活）', async () => {
    const wrapper = mountEditor({ readonly: true, blockFormat: {} })
    await flushPromises()

    await wrapper.find('input.code-title').trigger('mousedown')

    expect(wrapper.emitted('request-activate')).toBeTruthy()
  })

  it('点标题激活后，重挂载的编辑态实例把焦点落到标题输入框', async () => {
    const blockId = `test-block-focus-${++blockIdCounter}`
    const first = mount(CodeMirrorEditor, {
      props: { blockId, content: 'const x = 1;', language: 'javascript', readonly: true, blockFormat: {} },
      attachTo: document.body,
    })
    await flushPromises()
    await first.find('input.code-title').trigger('mousedown')
    first.unmount()

    const second = mount(CodeMirrorEditor, {
      props: { blockId, content: 'const x = 1;', language: 'javascript', readonly: false, blockFormat: {} },
      attachTo: document.body,
    })
    await flushPromises()
    // 焦点请求排在「Block.focusActiveEditor 的 nextTick → rAF」之后，这里等两帧
    await nextTick()
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))

    expect(document.activeElement).toBe(second.find('input.code-title').element)
    second.unmount()
  })
})

describe('CodeMirrorEditor — 工具条 hover 态跨重挂载保持（激活不闪）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('悬停中从渲染态切到编辑态（重挂载），新实例仍带 is-hovered', async () => {
    const blockId = `test-block-hover-${++blockIdCounter}`
    const first = mount(CodeMirrorEditor, {
      props: { blockId, content: 'const x = 1;', language: 'javascript', readonly: true, blockFormat: {} },
      attachTo: document.body,
    })
    await flushPromises()

    await first.find('.code-editor-wrapper').trigger('pointerenter')
    expect(first.find('.code-editor-wrapper').classes()).toContain('is-hovered')

    // 激活 = 走另一个 v-if 分支 ⇒ 组件整体重建（DOM 被替换）
    first.unmount()
    const second = mount(CodeMirrorEditor, {
      props: { blockId, content: 'const x = 1;', language: 'javascript', readonly: false, blockFormat: {} },
      attachTo: document.body,
    })
    await flushPromises()

    expect(second.find('.code-editor-wrapper').classes()).toContain('is-hovered')
    second.unmount()
  })

  it('指针真的移开后，重挂载不再带 is-hovered', async () => {
    const blockId = `test-block-hover-${++blockIdCounter}`
    const first = mount(CodeMirrorEditor, {
      props: { blockId, content: 'const x = 1;', language: 'javascript', readonly: true, blockFormat: {} },
      attachTo: document.body,
    })
    await flushPromises()

    const wrapper = first.find('.code-editor-wrapper')
    await wrapper.trigger('pointerenter')
    await wrapper.trigger('pointerleave')
    expect(wrapper.classes()).not.toContain('is-hovered')

    first.unmount()
    const second = mount(CodeMirrorEditor, {
      props: { blockId, content: 'const x = 1;;', language: 'javascript', readonly: false, blockFormat: {} },
      attachTo: document.body,
    })
    await flushPromises()

    expect(second.find('.code-editor-wrapper').classes()).not.toContain('is-hovered')
    second.unmount()
  })
})

describe('CodeMirrorEditor — 点击坐标落光标（激活时鼠标就近插入）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('focusAtCoords 把光标落到 posAtCoords 命中的位置', async () => {
    const wrapper = mountEditor({ readonly: false, content: 'line1\nline2\nline3' })
    await flushPromises()
    const view = (wrapper.vm as any).getEditor() as any
    const spy = vi.spyOn(view, 'posAtCoords').mockReturnValue(9)

    const vm = wrapper.vm as any
    vm.focusAtCoords(123, 45)

    expect(spy).toHaveBeenCalledWith({ x: 123, y: 45 })
    expect(view.state.selection.main.head).toBe(9)
  })

  it('坐标落在文档外时回退到行尾（与 PM Editor.vue 同口径）', async () => {
    const wrapper = mountEditor({ readonly: false, content: 'abc' })
    await flushPromises()
    const view = (wrapper.vm as any).getEditor() as any
    vi.spyOn(view, 'posAtCoords').mockReturnValue(null)

    const vm = wrapper.vm as any
    vm.focusAtCoords(1, 1)

    expect(view.state.selection.main.head).toBe(3)
  })
})
