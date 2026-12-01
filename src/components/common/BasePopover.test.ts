import { describe, it, expect, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import BasePopover from './BasePopover.vue'

/** jsdom 不做布局，offsetWidth/Height 恒为 0；测试中在面板元素上覆盖 getter 模拟真实尺寸。 */
function fakeSize(el: HTMLElement, w: number, h: number) {
  Object.defineProperty(el, 'offsetWidth', { configurable: true, get: () => w })
  Object.defineProperty(el, 'offsetHeight', { configurable: true, get: () => h })
}

/** 弹层 teleport 到 body，需从 document.body 取元素。 */
function panelEl(): HTMLElement | null {
  return document.body.querySelector('[data-testid="base-popover"]') as HTMLElement | null
}

describe('BasePopover — 悬浮菜单不参与正文选区', () => {
  it('面板根节点标记为选区忽略区（拖拽选字经过时不被一并选中）', async () => {
    const w = mount(BasePopover, {
      props: { visible: true, position: { x: 10, y: 10 } },
      slots: { default: '<span>菜单</span>' },
      attachTo: document.body,
    })
    await w.vm.$nextTick()
    expect(panelEl()?.hasAttribute('data-text-selection-ignore')).toBe(true)
    w.unmount()
    // Transition 离场在 jsdom 里不会立刻摘节点，手动清掉，避免影响后续用例的 panelEl()
    document.body.querySelectorAll('[data-testid="base-popover"]').forEach((n) => n.remove())
  })
})

describe('BasePopover 视口收边（ADR-0009）', () => {
  afterEach(() => {
    document.body.querySelectorAll('[data-testid="base-popover-overlay"]').forEach((n) => n.remove())
  })

  it('右侧溢出时反向贴边，不超出视口', async () => {
    const w = mount(BasePopover, {
      props: { visible: true, position: { x: 99999, y: 50 } },
      slots: { default: '<div style="width:300px;height:200px">p</div>' },
      attachTo: document.body,
    })
    const panel = panelEl()!
    fakeSize(panel, 300, 200)
    await w.vm.$nextTick()
    await w.vm.$nextTick()
    const vw = window.innerWidth
    expect(panel.style.left).toBe(`${Math.min(99999, vw - 300 - 8)}px`)
    w.unmount()
  })

  it('不溢出时保持原始左锚点', async () => {
    const w = mount(BasePopover, {
      props: { visible: true, position: { x: 120, y: 50 } },
      slots: { default: '<div style="width:300px;height:200px">p</div>' },
      attachTo: document.body,
    })
    const panel = panelEl()!
    fakeSize(panel, 300, 200)
    await w.vm.$nextTick()
    await w.vm.$nextTick()
    expect(panel.style.left).toBe('120px')
    w.unmount()
  })

  it('底部溢出时反向贴边', async () => {
    const w = mount(BasePopover, {
      props: { visible: true, position: { x: 100, y: 99999 } },
      slots: { default: '<div style="width:300px;height:200px">p</div>' },
      attachTo: document.body,
    })
    const panel = panelEl()!
    fakeSize(panel, 300, 200)
    await w.vm.$nextTick()
    await w.vm.$nextTick()
    const vh = window.innerHeight
    expect(panel.style.top).toBe(`${Math.min(99999, vh - 200 - 8)}px`)
    w.unmount()
  })

  it('未提供锚点时交回 CSS（不内联定位）', async () => {
    const w = mount(BasePopover, {
      props: { visible: true },
      slots: { default: '<div>p</div>' },
      attachTo: document.body,
    })
    const panel = panelEl()!
    expect(panel.style.left).toBe('')
    expect(panel.style.top).toBe('')
    w.unmount()
  })
})

describe('BasePopover 锚点避让（ADR-0038）', () => {
  afterEach(() => {
    document.body.querySelectorAll('[data-testid="base-popover-overlay"]').forEach((n) => n.remove())
    document.body.querySelectorAll('div').forEach((n) => {
      if (n.parentElement === document.body) n.remove()
    })
  })

  function fakeAnchor(r: { left: number; top: number; right: number; bottom: number }) {
    const el = document.createElement('div')
    document.body.appendChild(el)
    el.getBoundingClientRect = () =>
      ({
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.right - r.left,
        height: r.bottom - r.top,
        x: r.left,
        y: r.top,
        toJSON() {},
      }) as DOMRect
    return el
  }

  it('底部放置：起点对齐且不溢出时落在输入框下方', async () => {
    const anchor = fakeAnchor({ left: 100, top: 500, right: 200, bottom: 520 })
    const w = mount(BasePopover, {
      props: { visible: true, anchorEl: anchor, placement: 'bottom' },
      slots: { default: '<div style="width:300px;height:200px">p</div>' },
      attachTo: document.body,
    })
    const panel = panelEl()!
    fakeSize(panel, 300, 200)
    await w.vm.$nextTick()
    await w.vm.$nextTick()
    expect(panel.style.left).toBe('100px')
    expect(panel.style.top).toBe('524px') // 520 + ANCHOR_GAP(4)
    w.unmount()
    anchor.remove()
  })

  it('输入框贴近视口底部、面板放下方会溢出时翻到上方', async () => {
    const anchor = fakeAnchor({ left: 100, top: 700, right: 200, bottom: 720 })
    const w = mount(BasePopover, {
      props: { visible: true, anchorEl: anchor, placement: 'bottom' },
      slots: { default: '<div style="width:300px;height:200px">p</div>' },
      attachTo: document.body,
    })
    const panel = panelEl()!
    fakeSize(panel, 300, 200)
    await w.vm.$nextTick()
    await w.vm.$nextTick()
    // 720+4+200=924 > 760(视口高)-8 → 翻到上方：700-200-4=496
    expect(panel.style.top).toBe('496px')
    expect(panel.style.left).toBe('100px')
    w.unmount()
    anchor.remove()
  })

  it('右侧放置空间不足时翻到左侧', async () => {
    const anchor = fakeAnchor({ left: 900, top: 100, right: 1000, bottom: 140 })
    const w = mount(BasePopover, {
      props: { visible: true, anchorEl: anchor, placement: 'right' },
      slots: { default: '<div style="width:300px;height:200px">p</div>' },
      attachTo: document.body,
    })
    const panel = panelEl()!
    fakeSize(panel, 300, 200)
    await w.vm.$nextTick()
    await w.vm.$nextTick()
    // 1000+4+300=1304 > 1024-8 → 翻到左侧：900-300-4=596
    expect(panel.style.left).toBe('596px')
    expect(panel.style.top).toBe('100px') // 侧向不带 -center 时仍与锚点顶边对齐
    w.unmount()
    anchor.remove()
  })

  it('左侧居中放置（left-center）：纵向与锚点居中', async () => {
    const anchor = fakeAnchor({ left: 400, top: 300, right: 500, bottom: 340 })
    const w = mount(BasePopover, {
      props: { visible: true, anchorEl: anchor, placement: 'left-center' },
      slots: { default: '<div style="width:300px;height:200px">p</div>' },
      attachTo: document.body,
    })
    const panel = panelEl()!
    fakeSize(panel, 300, 200)
    await w.vm.$nextTick()
    await w.vm.$nextTick()
    // 400-300-4=96；top = 300 + 40/2 − 200/2 = 220
    expect(panel.style.left).toBe('96px')
    expect(panel.style.top).toBe('220px')
    w.unmount()
    anchor.remove()
  })

  it('左侧居中放置空间不足时落到下方（不翻到右侧）', async () => {
    const anchor = fakeAnchor({ left: 100, top: 300, right: 200, bottom: 340 })
    const w = mount(BasePopover, {
      props: { visible: true, anchorEl: anchor, placement: 'left-center' },
      slots: { default: '<div style="width:300px;height:200px">p</div>' },
      attachTo: document.body,
    })
    const panel = panelEl()!
    fakeSize(panel, 300, 200)
    await w.vm.$nextTick()
    await w.vm.$nextTick()
    // 左侧只剩 100(<300+4+8) → 落到下方：left 对齐锚点左缘 100，top = 340+4
    expect(panel.style.left).toBe('100px')
    expect(panel.style.top).toBe('344px')
    w.unmount()
    anchor.remove()
  })

  it('面板高于两侧可用空间时翻到空间更大一侧并裁剪高度、不遮锚点', async () => {
    // 复现「翻转后还是遮挡调用方」：锚点居中、面板很高，上下都放不下。
    // 应翻到空间更大的上方，并把高度裁到可用空间内，使面板底沿不越过锚点顶沿。
    const anchor = fakeAnchor({ left: 100, top: 400, right: 200, bottom: 420 })
    const w = mount(BasePopover, {
      props: { visible: true, anchorEl: anchor, placement: 'bottom' },
      slots: { default: '<div style="width:300px;height:700px">p</div>' },
      attachTo: document.body,
    })
    const panel = panelEl()!
    fakeSize(panel, 300, 700)
    // jsdom 下 scrollHeight 默认 0，需覆盖以反映真实内容高度（naturalH 依据它，避免高度抖动）
    Object.defineProperty(panel, 'scrollHeight', { configurable: true, get: () => 700 })
    await w.vm.$nextTick()
    await w.vm.$nextTick()
    // 上方可用 = 400 - GAP(4) - EDGE(8) = 388；面板裁到 388 高，贴视口顶渲染，
    // 底沿 = 8 + 388 = 396 < 锚点顶 400 → 不遮锚点
    expect(panel.style.maxHeight).toBe('388px')
    expect(panel.style.top).toBe('8px')
    expect(panel.style.left).toBe('100px')
    w.unmount()
    anchor.remove()
  })

  it('光标点锚点：面板被夹高后仍按自然高度判定，不撤销裁剪高度', async () => {
    // 复现斜杠命令面板闪动：光标点无宽度，夹高后实测高度(557) < 内容高度(640)。
    // 旧逻辑用实测高度算 top，再用自然高度判 fits，零宽锚点的横向不相交恒为真，
    // 于是误判「放得下」→ 撤掉 maxHeight → 面板长高 → RO 再夹高，形成自激回环。
    const caretRect = () => new DOMRect(594, 569, 0, 0)
    const w = mount(BasePopover, {
      props: { visible: true, anchorEl: caretRect, placement: 'bottom' },
      slots: { default: '<div style="width:280px;height:640px">p</div>' },
      attachTo: document.body,
    })
    const panel = panelEl()!
    fakeSize(panel, 280, 640)
    Object.defineProperty(panel, 'scrollHeight', { configurable: true, get: () => 640 })
    await w.vm.$nextTick()
    await w.vm.$nextTick()
    // 上方可用 = 569 - GAP(4) - EDGE(8) = 557
    expect(panel.style.maxHeight).toBe('557px')
    expect(panel.style.top).toBe('8px')
    expect(panel.style.left).toBe('594px')

    // 模拟夹高后的实测高度变化（真实浏览器由 ResizeObserver 触发 measure）
    fakeSize(panel, 280, 557)
    ;(w.vm as unknown as { measure: () => void }).measure()
    await w.vm.$nextTick()
    expect(panel.style.maxHeight).toBe('557px')
    expect(panel.style.top).toBe('8px')
    w.unmount()
  })

  it('矩形锚点（光标点）：按矩形定位，布局变化时由 getter 实时重算', async () => {
    let caretLeft = 240
    const caretRect = () => new DOMRect(caretLeft, 300, 0, 0)
    const w = mount(BasePopover, {
      props: { visible: true, anchorEl: caretRect, placement: 'bottom' },
      slots: { default: '<div style="width:200px;height:100px">p</div>' },
      attachTo: document.body,
    })
    const panel = panelEl()!
    fakeSize(panel, 200, 100)
    await w.vm.$nextTick()
    await w.vm.$nextTick()
    expect(panel.style.left).toBe('240px')
    expect(panel.style.top).toBe('304px') // 300 + ANCHOR_GAP(4)

    // 光标横向移动后重测必须读到新矩形；若锚点是整行段落，left 会永远停在行首
    caretLeft = 420
    window.dispatchEvent(new Event('resize'))
    await w.vm.$nextTick()
    expect(panel.style.left).toBe('420px')
    w.unmount()
  })

  it('矩形锚点在非模态模式下不误判为外部元素', async () => {
    const caretRect = () => new DOMRect(150, 200, 0, 0)
    const w = mount(BasePopover, {
      props: { visible: true, modal: false, anchorEl: caretRect, placement: 'bottom' },
      slots: { default: '<div>p</div>' },
      attachTo: document.body,
    })
    await w.vm.$nextTick()
    await w.vm.$nextTick()
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    await w.vm.$nextTick()
    expect(w.emitted('close')).toHaveLength(1)
    w.unmount()
  })

  it('anchorEl 解析为 null 时不内联定位（交回 CSS）', async () => {
    const w = mount(BasePopover, {
      props: { visible: true, anchorEl: null, placement: 'bottom' },
      slots: { default: '<div>p</div>' },
      attachTo: document.body,
    })
    const panel = panelEl()!
    expect(panel.style.left).toBe('')
    expect(panel.style.top).toBe('')
    w.unmount()
  })
})

describe('BasePopover 并发实例隔离（模块级共享状态校验）', () => {
  afterEach(() => {
    document.body.querySelectorAll('[data-testid="base-popover-overlay"]').forEach((n) => n.remove())
  })

  it('两个并发实例各自注册独立的 scroll 监听（无共享状态干扰）', async () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    const a = mount(BasePopover, {
      props: { visible: true, anchorEl: document.createElement('div'), placement: 'bottom' },
      attachTo: document.body,
    })
    const b = mount(BasePopover, {
      props: { visible: true, anchorEl: document.createElement('div'), placement: 'bottom' },
      attachTo: document.body,
    })
    // 等 watch(immediate) 的 nextTick 链把 attachListeners 跑完
    await a.vm.$nextTick()
    await a.vm.$nextTick()
    await b.vm.$nextTick()
    await b.vm.$nextTick()
    // 若变量真是模块级，第二实例的 attachListeners 会因 `if (onScroll) return` 早退，
    // 只注册 1 个 scroll 监听；per-instance 则应各自注册（>=2）。
    const scrollAdds = addSpy.mock.calls.filter((c) => c[0] === 'scroll').length
    expect(scrollAdds).toBeGreaterThanOrEqual(2)
    addSpy.mockRestore()
    a.unmount()
    b.unmount()
  })
})

describe('BasePopover 非模态（modal=false）', () => {
  afterEach(() => {
    document.body.querySelectorAll('[data-testid="base-popover"]').forEach((n) => n.remove())
  })

  it('不铺 overlay；点面板内不关闭，点面板外关闭', async () => {
    const w = mount(BasePopover, {
      props: { visible: true, modal: false, position: { x: 10, y: 10 } },
      slots: { default: '<button type="button">内</button>' },
      attachTo: document.body,
    })
    // watch(immediate) → nextTick 链里才挂 document mousedown
    await w.vm.$nextTick()
    await w.vm.$nextTick()

    expect(document.body.querySelector('[data-testid="base-popover-overlay"]')).toBeNull()
    const panel = document.body.querySelector('[data-testid="base-popover"]') as HTMLElement
    expect(panel).not.toBeNull()

    panel.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    await w.vm.$nextTick()
    expect(w.emitted('close')).toBeUndefined()

    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    await w.vm.$nextTick()
    expect(w.emitted('close')).toHaveLength(1)

    w.unmount()
  })

  it('移除：卸载后 document 上不再有 mousedown 监听', async () => {
    const w = mount(BasePopover, {
      props: { visible: true, modal: false, position: { x: 10, y: 10 } },
      attachTo: document.body,
    })
    await w.vm.$nextTick()
    await w.vm.$nextTick()
    const removeSpy = vi.spyOn(document, 'removeEventListener')
    w.unmount()
    const removed = removeSpy.mock.calls.filter(c => c[0] === 'mousedown').length
    expect(removed).toBeGreaterThanOrEqual(1)
    removeSpy.mockRestore()
  })
})

describe('BasePopover 非模态（modal=false）', () => {
  afterEach(() => {
    document.body.querySelectorAll('[data-testid="base-popover"]').forEach((n) => n.remove())
    document.body.querySelectorAll('.test-submenu').forEach((n) => n.remove())
  })

  it('豁免选择器内的元素算作「面板内部」：点它不关闭', async () => {
    const submenu = document.createElement('div')
    submenu.className = 'test-submenu'
    document.body.appendChild(submenu)

    const w = mount(BasePopover, {
      props: {
        visible: true,
        modal: false,
        position: { x: 10, y: 10 },
        ignoreOutsideSelector: '.test-submenu',
      },
      attachTo: document.body,
    })
    await w.vm.$nextTick()
    await w.vm.$nextTick()

    submenu.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    await w.vm.$nextTick()
    expect(w.emitted('close')).toBeUndefined()

    // 豁免只对选择器内的元素成立，外部仍然关闭
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    await w.vm.$nextTick()
    expect(w.emitted('close')).toHaveLength(1)

    w.unmount()
  })
})
