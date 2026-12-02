/**
 * 跨块选区高亮几何回归测试（selection-geometry）
 *
 * 背景：拖拽扫过「无文本节点的块」（空行、图片块）时，高亮曾**整条消失**——旧实现用
 * `Range.compareBoundaryPoints` 判端点先后，而这类块构造不出 Range（返回 null），于是
 * `selectionClientRects` 直接 `return []`，把前面已经选中的文本一并丢弃。
 *
 * jsdom 29 未实现 `Range.getClientRects`（该模块因此长期只有真机验证），这里注入替身，
 * 把「本次 Range 覆盖的块 + 覆盖了多少文字」编码进矩形，让断言落在**选中语义**而非像素
 * 几何上：`top` = 块序号，`left` = `range.toString().length`。
 *
 * 无文本节点的块（空行 / 图片块）没有 Range，改量 `.block-content` 的 bounding rect——
 * 同样替身：`top` = 块序号、`left` = 100、行盒 `500x24`。空白块在其上取「行首窄条带」
 * （左缘 = 内容区左缘 + 内层 padding，宽 `EMPTY_LINE_BAND_WIDTH`）；有内嵌内容（图片）
 * 的块保留整行色带。`data-i = -1` 模拟不可见（折叠子树 `display:none`，量出 0 盒）。
 *
 * DOM 形状照 `BulletRender.vue`：`[data-block-id] > .block-content > .block-text > span`，
 * 内容为空时渲染成 `<span></span>`（无文本节点，与真机一致）。
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import { applyBlockSelectionGaps, atomicUnitSpans, blockInkRects, blockOffsetFromPoint, caretBlockOffsetFromDomSelection, collapsedRangeAtBlockOffset, exposedRectCorners, mergeSelectionRects, selectionClientRects, type SelectionRect } from './selection-geometry'
import type { BlockOffset } from './text-range'

/** 构造一页（数组下标 = 文档序），空串模拟空行 */
function buildPage(contents: string[]): void {
  document.body.innerHTML = `<div class="block-root-list">${contents
    .map(
      (c, i) =>
        `<div data-block-id="b${i}" data-i="${i}"><div class="block-content"><div class="block-text"><span>${c}</span></div></div></div>`
    )
    .join('')}</div>`
  // 真机形态：空块的 `<span>` 里还留着一个 `nodeValue === ""` 的零长文本节点（Vue 空插值）。
  // 不造出来就永远测不到「只判节点存在、误把空块当有文字块」那条畸形路径。
  contents.forEach((c, i) => {
    if (c !== '') return
    document
      .querySelector(`[data-block-id="b${i}"] .block-text span`)
      ?.appendChild(document.createTextNode(''))
  })
}

/** 块内端点：块序号 i + 字符偏移 */
function at(i: number, offset: number): BlockOffset {
  return { blockId: `b${i}`, offset }
}

/** 替身矩形的可读投影：[块序号, 覆盖字数] */
function painted(rects: SelectionRect[]): Array<[number, number]> {
  return rects.map(r => [r.top, r.left])
}

const realGetClientRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
const realGetBoundingClientRect = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'getBoundingClientRect')

/** 全 0 盒（非内容区元素不受替身影响） */
const ZERO_RECT = {
  x: 0, y: 0, left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0,
  toJSON: () => ({}),
}

beforeEach(() => {
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    writable: true,
    value(this: Range) {
      const node = this.startContainer
      const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement)
      const block = el?.closest('[data-block-id]')
      return [
        {
          top: block ? Number(block.getAttribute('data-i')) : -1,
          left: this.toString().length,
          width: 10,
          height: 10,
        },
      ]
    },
  })

  // 无文本节点的块的占位矩形来源：`.block-content` 行盒。jsdom 恒返回全 0 盒，需替身。
  Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    writable: true,
    value(this: HTMLElement) {
      const block = this.classList.contains('block-content') ? this.closest('[data-block-id]') : null
      const i = block ? Number(block.getAttribute('data-i')) : -1
      if (i < 0) return ZERO_RECT
      // `data-h` 模拟高块（图片块），用于验证行带高度不会被整块色带撑爆
      const h = Number(block?.getAttribute('data-h') ?? 24)
      return {
        x: 100, y: i, left: 100, top: i, width: 500, height: h, right: 600, bottom: i + h,
        toJSON: () => ({}),
      }
    },
  })
})

afterEach(() => {
  if (realGetClientRects) Object.defineProperty(Range.prototype, 'getClientRects', realGetClientRects)
  else delete (Range.prototype as { getClientRects?: unknown }).getClientRects
  if (realGetBoundingClientRect) Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', realGetBoundingClientRect)
  else delete (HTMLElement.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect
  window.getSelection()?.removeAllRanges()
  document.body.innerHTML = ''
})

describe('selectionClientRects - 无文本节点的块（空行 / 图片块）补色带', () => {
  test('前提：无文本节点的块构造不出 Range —— 只能靠内容区行盒补占位', () => {
    buildPage(['abc', '', 'def'])
    expect(collapsedRangeAtBlockOffset('b0', 1)).not.toBeNull()
    expect(collapsedRangeAtBlockOffset('b1', 0)).toBeNull()
  })

  test('零长文本节点不算内容：空块仍走行盒占位（真机 `<span>` 内留空文本节点）', () => {
    buildPage(['abc', '', 'def'])
    const span = document.querySelector('[data-block-id="b1"] .block-text span')!
    // 真机上确实存在文本节点，只是长度为 0
    expect(span.firstChild).not.toBeNull()
    expect(span.firstChild!.nodeValue).toBe('')
    expect(painted(selectionClientRects(at(0, 1), at(2, 3)))).toEqual([
      [0, 2],
      [1, 100],
      [2, 3],
    ])
  })

  test('端点停在空行上：前面已选中的文本仍高亮，空行本身也补色带', () => {
    buildPage(['abc', '', 'def'])
    // 首块 1..末 → "bc"；空行无文字但有行盒 → 行首窄条带（left = 100 = 行盒左缘）
    expect(painted(selectionClientRects(at(0, 1), at(1, 0)))).toEqual([
      [0, 2],
      [1, 100],
    ])
  })

  test('空行夹在中间：空行与两侧文本块一样高亮（操作侧会删掉它，视觉必须跟上）', () => {
    buildPage(['abc', '', 'def'])
    expect(painted(selectionClientRects(at(0, 1), at(2, 3)))).toEqual([
      [0, 2],
      [1, 100],
      [2, 3],
    ])
  })

  test('起点落在空行上：空行补色带，相邻文本块从块首开始高亮', () => {
    buildPage(['abc', '', 'def'])
    expect(painted(selectionClientRects(at(1, 0), at(2, 2)))).toEqual([
      [1, 100],
      [2, 2],
    ]) // "de"
  })

  test('整页都是无文本节点的块：每块各补一条行首条带', () => {
    buildPage(['', ''])
    expect(painted(selectionClientRects(at(0, 0), at(1, 0)))).toEqual([
      [0, 100],
      [1, 100],
    ])
  })

  test('空白块 = 行首窄条带：宽度固定，内层 padding 使左缘与文字行带对齐', () => {
    buildPage(['', ''])
    const inner = document.querySelector('[data-block-id="b0"] .block-text') as HTMLElement
    inner.style.paddingLeft = '4px'
    const rects = selectionClientRects(at(0, 0), at(1, 0))
    // 左缘 = 行盒左缘 100 + padding 4 = 104（与文字 Range 矩形同位）；宽度 = 8px 条带
    expect(rects[0]).toEqual({ left: 104, top: 0, width: 8, height: 24 })
  })

  test('图片块：不铺选区色带（选中态由 ImageRender 自身描边表达）', () => {
    document.body.innerHTML =
      '<div class="block-root-list"><div data-block-id="b0" data-i="0"><div class="block-content">' +
      '<div class="image-block"><img src="x.png" alt=""></div></div></div></div>'
    expect(selectionClientRects(at(0, 0), at(0, 0))).toEqual([])
  })

  test('跨块拖拽过代码块：内容区整块，与 Ctrl+A×2 的块选区同口径（不被 CM 行文本切成几行）', () => {
    // 真机形态：CodeMirror 正文是文本节点，旧实现走 Range 逐行路径，只染中卡片里的
    // 几行代码 —— 卡片留白与 header 处各留缺口（2026-11-30 用户截图）。
    document.body.innerHTML =
      '<div class="block-root-list">' +
      '<div data-block-id="b0" data-i="0"><div class="block-content"><div class="block-text"><span>abc</span></div></div></div>' +
      '<div data-block-id="b1" data-i="1" data-h="134"><div class="block-content">' +
      '<div class="code-editor-wrapper">' +
      '<header class="code-header" data-text-selection-ignore><button><span>代码块</span></button></header>' +
      '<div class="code-editor-body"><div class="cm-editor"><div class="cm-content">' +
      '<div class="cm-line">const a = 1</div><div class="cm-line">let b = 2</div>' +
      '</div></div></div></div></div></div></div></div>'
    expect(selectionClientRects(at(0, 1), at(1, 0))).toEqual([
      { left: 2, top: 0, width: 10, height: 10 },
      { left: 100, top: 1, width: 500, height: 134 },
    ])
  })

  test('同块内选代码里的某段：仍按字符精确高亮，不整块染色', () => {
    // 端点在同一代码块时整块铺色会把「只选中 6 个字符」显示成整块选中
    document.body.innerHTML =
      '<div class="block-root-list"><div data-block-id="b0" data-i="0" data-h="134"><div class="block-content">' +
      '<div class="code-editor-wrapper"><div class="code-editor-body"><div class="cm-editor">' +
      '<div class="cm-content"><div class="cm-line">const a = 1</div></div></div></div></div>' +
      '</div></div></div></div>'
    expect(painted(selectionClientRects(at(0, 3), at(0, 9)))).toEqual([[0, 6]])
  })

  test('分割线：铺整块色带（与点击选中的块选区同观感），且不被相邻图片块的高度撑爆', () => {
    document.body.innerHTML =
      '<div class="block-root-list">' +
      '<div data-block-id="b0" data-i="0"><div class="block-content"><div class="block-text"><span>abc</span></div></div></div>' +
      '<div data-block-id="b1" data-i="1"><div class="block-content"><div class="divider-render"><span class="divider-line"></span></div></div></div>' +
      '<div data-block-id="b2" data-i="2" data-h="360"><div class="block-content"><div class="image-block"><img src="x.png" alt=""></div></div></div>' +
      '</div>'
    const rects = selectionClientRects(at(0, 1), at(2, 0))
    // 文本块行带 10px 高（与相邻文本行一致），分割线是终态整块矩形（500x24，不被 360 撑高）
    expect(rects).toEqual([
      { left: 2, top: 0, width: 10, height: 10 },
      { left: 100, top: 1, width: 500, height: 24 },
    ])
  })

  test('行盒高度为 0 的块（折叠子树 / 不可见）不补矩形：不凭空高亮看不见的区域', () => {
    buildPage(['abc', '', 'def'])
    document.querySelector('[data-block-id="b1"]')!.setAttribute('data-i', '-1')
    expect(painted(selectionClientRects(at(0, 1), at(2, 3)))).toEqual([
      [0, 2],
      [2, 3],
    ])
  })
})

describe('selectionClientRects - 端点判序', () => {
  test('同块内反向拖拽：按偏移判序，不塌缩成零宽', () => {
    buildPage(['abcdef'])
    expect(painted(selectionClientRects(at(0, 5), at(0, 2)))).toEqual([[0, 3]]) // "cde"
  })

  test('跨块反向拖拽：与正向结果一致', () => {
    buildPage(['abc', '', 'def'])
    expect(painted(selectionClientRects(at(2, 3), at(0, 1)))).toEqual([
      [0, 2],
      [1, 100],
      [2, 3],
    ])
  })
})

describe('caretBlockOffsetFromDomSelection - shift+click 从光标起选的起点读取', () => {
  test('光标（折叠选区）在文本节点内：返回所在块与 textContent 偏移', () => {
    buildPage(['abc', 'defgh'])
    const text = document.querySelector('[data-block-id="b1"] span')!.firstChild!
    window.getSelection()!.collapse(text, 2)
    expect(caretBlockOffsetFromDomSelection()).toEqual({ blockId: 'b1', offset: 2 })
  })

  test('多文本节点：累计前置节点长度（与 blockOffsetFromPoint 同为 textContent 口径）', () => {
    document.body.innerHTML =
      '<div data-block-id="bx"><div class="block-content"><span>ab</span><em>cde</em><span>f</span></div></div>'
    const emText = document.querySelector('[data-block-id="bx"] em')!.firstChild!
    window.getSelection()!.collapse(emText, 1)
    // "ab" (2) + "c" (1) = 3
    expect(caretBlockOffsetFromDomSelection()).toEqual({ blockId: 'bx', offset: 3 })
  })

  test('非折叠选区取 anchor：PM 原生 shift+click 已把选区延伸到点击处时，anchor 仍是原光标位', () => {
    buildPage(['abc', 'def'])
    const a = document.querySelector('[data-block-id="b0"] span')!.firstChild!
    const b = document.querySelector('[data-block-id="b1"] span')!.firstChild!
    // 模拟 PM 原生 shift+click：base=原光标（b0:1），extent=点击处（b1:2）
    window.getSelection()!.setBaseAndExtent(a, 1, b, 2)
    expect(caretBlockOffsetFromDomSelection()).toEqual({ blockId: 'b0', offset: 1 })
  })

  test('光标不在任何块内容区内（页面空白 / bullet 区）：返回 null', () => {
    buildPage(['abc'])
    window.getSelection()!.collapse(document.body, 0)
    expect(caretBlockOffsetFromDomSelection()).toBeNull()
  })

  test('无 selection（rangeCount 0）：返回 null，调用方退化为普通点击', () => {
    buildPage(['abc'])
    window.getSelection()!.removeAllRanges()
    expect(caretBlockOffsetFromDomSelection()).toBeNull()
  })
})

/**
 * 内联原子单元的渲染偏移量测（喂给 `text-range.snapTextRangeToUnits`）。
 *
 * 与端点同一坐标系：都按 `contentRoot` 下的文本节点累计长度算，故这里断言的是
 * 「单元在渲染文本里的 [start, end)」，与 `blockOffsetFromPoint` 可直接比较。
 */
describe('atomicUnitSpans - 内联原子单元区间', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  function buildWith(innerHtml: string): void {
    document.body.innerHTML =
      `<div class="block-root-list"><div data-block-id="b0"><div class="block-content">` +
      `<div class="block-text">${innerHtml}</div></div></div></div>`
  }

  test('inline `#tag` chip（.block-tag）计入单元，偏移覆盖含 # 的整段', () => {
    // 渲染文本 `这是测试任务 #任务 后面的文字`：`#任务` = [7,10)
    buildWith('<span>这是测试任务 <span class="block-tag">#任务</span> 后面的文字</span>')
    expect(atomicUnitSpans('b0')).toEqual([{ start: 7, end: 10 }])
  })

  test('date-ref（.date-ref）与 wiki link（.block-link）各自计入', () => {
    buildWith('<span>a <span class="date-ref">@2026-10-15</span> b <span class="block-link">[[x]]</span></span>')
    const spans = atomicUnitSpans('b0')
    expect(spans).toHaveLength(2)
    expect(spans[0]).toEqual({ start: 2, end: 13 }) // 渲染文本 offset 2 = '@'
    expect(spans[1]).toEqual({ start: 16, end: 21 })
  })

  test('无单元内容（纯文本块）→ 空数组', () => {
    buildWith('<span>纯文本，没有 chip</span>')
    expect(atomicUnitSpans('b0')).toEqual([])
  })

  test('块不存在 → 空数组（不抛错，调用方无需 try/catch）', () => {
    buildWith('<span>abc</span>')
    expect(atomicUnitSpans('missing-block')).toEqual([])
  })

  test('编辑态（.ProseMirror 在 .block-content 内）同样量得到', () => {
    document.body.innerHTML =
      `<div class="block-root-list"><div data-block-id="b0"><div class="block-content">` +
      `<div class="tiptap ProseMirror"><p>ab <span class="block-tag">#任务</span> cd</p></div>` +
      `</div></div></div>`
    expect(atomicUnitSpans('b0')).toEqual([{ start: 3, end: 6 }])
  })
})

describe('selectionClientRects - 行带归一化与叠层消重（chip 参与选区）', () => {
  /**
   * 脚本化矩形：按块 id 返回该块内各段内联盒的原始矩形。
   * 真机实测（暗色主题）：文字行盒 173.5/24，`#任务` 外盒 175.5/21，
   * `#任务` 内层文本 run 175.5/21（差一个 padding），`@2026-10-21` 外盒 175.5/22。
   */
  function stubRectsByBlock(map: Record<string, Array<{ left: number; top: number; width: number; height: number }>>): void {
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      writable: true,
      value(this: Range) {
        const node = this.startContainer
        const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement)
        const id = el?.closest('[data-block-id]')?.getAttribute('data-block-id') ?? ''
        return map[id] ?? []
      },
    })
  }

  function buildWithBlocks(spans: string[]): void {
    document.body.innerHTML =
      '<div class="block-root-list">' +
      spans
        .map(
          (s, i) =>
            `<div data-block-id="b${i}"><div class="block-content"><div class="block-text"><span>${s}</span></div></div></div>`
        )
        .join('') +
      '</div>'
  }

  test('chip 外盒 + 内层文本 run 重复上报 → 合并成一段，不再叠两层底色', () => {
    buildWithBlocks(['ab <span class="block-tag">#tag</span> cd'])
    stubRectsByBlock({
      b0: [
        { left: 0, top: 100, width: 60, height: 24 }, // 前段文字行盒
        { left: 60, top: 102, width: 40, height: 21 }, // chip 外盒
        { left: 64, top: 102, width: 32, height: 21 }, // chip 内层文本 run
        { left: 100, top: 100, width: 30, height: 24 }, // 后段文字行盒
      ],
    })
    // 旧实现：4 个矩形全部保留，chip 处 55% 半透明叠两层（亮度 128 vs 98）
    expect(selectionClientRects(at(0, 0), at(0, 3))).toEqual([
      { left: 0, top: 100, width: 130, height: 24 },
    ])
  })

  test('chip 矮于行盒 → 钉到行带（top/height 与相邻文字一致）', () => {
    buildWithBlocks(['xy <span class="date-ref">@2026-10-15</span>'])
    stubRectsByBlock({
      b0: [
        { left: 0, top: 100, width: 20, height: 24 },
        { left: 20, top: 102, width: 30, height: 22 },
      ],
    })
    expect(selectionClientRects(at(0, 0), at(0, 3))).toEqual([
      { left: 0, top: 100, width: 50, height: 24 },
    ])
  })

  test('block 内容只有 chip：行带借同选区其它块的行盒高度，不以 chip 内联盒为准', () => {
    buildWithBlocks(['纯文字行', '<span class="block-tag">#tag</span>'])
    stubRectsByBlock({
      b0: [{ left: 0, top: 100, width: 80, height: 24 }],
      b1: [
        { left: 0, top: 202, width: 40, height: 21 },
        { left: 4, top: 202, width: 32, height: 21 },
      ],
    })
    const rects = selectionClientRects(at(0, 0), at(1, 1))
    expect(rects).toHaveLength(2)
    expect(rects[0]).toEqual({ left: 0, top: 100, width: 80, height: 24 })
    // 行中心 (202+223)/2 = 212.5 → 行带 24 高：200.5..224.5；内层 run 被外盒包含 → 并到外盒宽度
    expect(rects[1]).toEqual({ left: 0, top: 200.5, width: 40, height: 24 })
  })

  test('同一块多行：逐行独立成段，不跨行合并、各自对齐行带', () => {
    buildWithBlocks(['abcdef'])
    stubRectsByBlock({
      b0: [
        { left: 0, top: 100, width: 100, height: 24 }, // 第 1 行
        { left: 0, top: 124, width: 50, height: 24 }, // 第 2 行前半
        { left: 50, top: 126, width: 30, height: 21 }, // 第 2 行的 chip 外盒
        { left: 54, top: 126, width: 22, height: 21 }, // 其内层文本 run
      ],
    })
    expect(selectionClientRects(at(0, 0), at(0, 6))).toEqual([
      { left: 0, top: 100, width: 100, height: 24 },
      { left: 0, top: 124, width: 80, height: 24 },
    ])
  })

  test('相邻行带因字体溢出而重叠 1px → 按中点切分，不留叠层细线', () => {
    buildWithBlocks(['abcdef'])
    stubRectsByBlock({
      b0: [
        { left: 0, top: 100, width: 100, height: 24 },
        { left: 0, top: 123, width: 60, height: 24 }, // 与上一行带重叠 1px
      ],
    })
    expect(selectionClientRects(at(0, 0), at(0, 6))).toEqual([
      { left: 0, top: 100, width: 100, height: 23.5 },
      { left: 0, top: 123.5, width: 60, height: 23.5 },
    ])
  })

  test('行内真有横向空隙（> 0.75px）→ 保持两段，不误合并', () => {
    buildWithBlocks(['abcdef'])
    stubRectsByBlock({
      b0: [
        { left: 0, top: 100, width: 20, height: 24 },
        { left: 60, top: 100, width: 20, height: 24 },
      ],
    })
    expect(selectionClientRects(at(0, 0), at(0, 6))).toEqual([
      { left: 0, top: 100, width: 20, height: 24 },
      { left: 60, top: 100, width: 20, height: 24 },
    ])
  })
})

/**
 * 多 pane 同页回归（2026-10-26 真机 bug：拖拽右侧内容、高亮错画到左侧）。
 *
 * 两个 `.block-root-list` 渲染相同的 `data-block-id`，但用不同 `data-i` 区分来源：
 * 左 pane = 真实块序号（0/1），右 pane = 100 + 序号（100/101）。`painted` 投影以
 * `top`（= data-i）为基准，故返回值直接暴露「矩形来自哪个 pane」。
 *
 * 不传 scope → `document.querySelector` 命中第一个（左 pane）实例，是 bug 的复现路径；
 * 传右 pane root → 必须落到右 pane 实例，即修复后的正确行为。
 */
describe('selectionClientRects - 多 pane 同页作用域隔离', () => {
  function buildTwoPanes(contents: string[]) {
    const cell = (id: string, i: number, c: string) =>
      `<div data-block-id="${id}" data-i="${i}"><div class="block-content"><div class="block-text"><span>${c}</span></div></div></div>`
    document.body.innerHTML =
      `<div class="block-root-list">${contents.map((c, i) => cell(`b${i}`, i, c)).join('')}</div>` +
      `<div class="block-root-list">${contents.map((c, i) => cell(`b${i}`, 100 + i, c)).join('')}</div>`
  }

  test('不传 scope：命中第一个（左 pane）实例 —— 这正是 bug 复现路径', () => {
    buildTwoPanes(['abc', 'def'])
    // 注意：修复后正确用法必须传 scope；此处仅固化「无 scope 时行为」以便对照。
    // 端点块只覆盖部分文字：b0 整段(3) + b1 到 offset1 的 "d"(1)。
    expect(painted(selectionClientRects(at(0, 0), at(1, 1)))).toEqual([[0, 3], [1, 1]])
  })

  test('传右 pane root：高亮落在右 pane 实例（修复验证）', () => {
    buildTwoPanes(['abc', 'def'])
    const rightRoot = document.querySelectorAll<HTMLElement>('.block-root-list')[1]
    expect(painted(selectionClientRects(at(0, 0), at(1, 1), rightRoot))).toEqual([[100, 3], [101, 1]])
  })

  test('端点判序在右 pane 作用域内仍然正确', () => {
    buildTwoPanes(['abc', 'def'])
    const rightRoot = document.querySelectorAll<HTMLElement>('.block-root-list')[1]
    // 反向：head(b0,1) 在 anchor(b1,2) 之前 → start=b0,end=b1；矩形仍来自右 pane（100/101）。
    // b0 覆盖 "bc"(2)、b1 覆盖 "de"(2)。
    expect(painted(selectionClientRects(at(1, 2), at(0, 1), rightRoot))).toEqual([[100, 2], [101, 2]])
  })
})

/**
 * 交互 chrome（代码块 header）不得进文本坐标系（2026-11-24 用户截图）。
 *
 * 代码块 header（折叠开关 / 语言 / 自动换行 / 复制）渲染在 `.block-content` **内部**，
 * 旧实现把它当正文文本节点：`collapsedRangeAtBlockOffset(blockId, 0)` 落在 header 首个
 * 文本节点上，于是拖拽时高亮色带铺到工具栏按钮；`textContent` 偏移也被 header 文本撑长，
 * 复制/删除切错字符。修复后 header 带 `data-text-selection-ignore`，整棵子树被跳过。
 *
 * DOM 形状照 `CodeMirrorEditor.vue`：`.block-content > .code-editor-wrapper > .code-header`
 * + `.cm-editor > .cm-content > .cm-line`。
 */
describe('代码块 header（data-text-selection-ignore）不参与文本选区', () => {
  function buildCodeBlock(): void {
    document.body.innerHTML =
      '<div class="block-root-list"><div data-block-id="b0" data-i="0"><div class="block-content">' +
      '<div class="code-editor-wrapper">' +
      '<header class="code-header" data-text-selection-ignore>' +
      '<button class="code-toggle"><span>代码块</span></button>' +
      '<div class="code-toolbar"><button>TypeScript</button><button>自动换行</button><button>复制</button></div>' +
      '</header>' +
      '<div class="code-editor-body"><div class="cm-editor"><div class="cm-content">' +
      '<div class="cm-line">const a = 1</div></div></div></div>' +
      '</div></div></div></div>'
  }

  /** 正文（CM 行）唯一文本节点 */
  function bodyTextNode(): Text {
    return document.querySelector('[data-block-id="b0"] .cm-line')!.firstChild as Text
  }

  test('偏移 0 落在正文首字符（旧实现落在 header 的「代码块」上）', () => {
    buildCodeBlock()
    const range = collapsedRangeAtBlockOffset('b0', 0)
    expect(range).not.toBeNull()
    expect(range!.startContainer).toBe(bodyTextNode())
    expect(range!.startOffset).toBe(0)
  })

  test('光标在 header 内（点语言按钮）→ caretBlockOffsetFromDomSelection 返回 null', () => {
    buildCodeBlock()
    const langText = document.querySelector('.code-toolbar button')!.firstChild as Text
    window.getSelection()!.collapse(langText, 3)
    expect(caretBlockOffsetFromDomSelection()).toBeNull()
  })

  test('正文偏移不被 header 文本撑长：光标在正文首字符返回 offset 0', () => {
    buildCodeBlock()
    window.getSelection()!.collapse(bodyTextNode(), 0)
    expect(caretBlockOffsetFromDomSelection()).toEqual({ blockId: 'b0', offset: 0 })
  })

  test('高亮矩形不含 header 文本：覆盖字符数等于正文选中长度（left = 6）', () => {
    buildCodeBlock()
    // 正文 "const a = 1" 的 [3,9) → "st a =" 共 6 字符
    expect(painted(selectionClientRects(at(0, 3), at(0, 9)))).toEqual([[0, 6]])
  })

  test('坐标命中 header 内按钮：blockOffsetFromPoint 返回 null（拖拽起点被判无效）', () => {
    buildCodeBlock()
    const btn = document.querySelector('.code-toolbar button') as HTMLElement
    // jsdom 无布局，elementFromPoint 恒 null/未实现：直接钉住命中结果
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => btn })
    try {
      expect(blockOffsetFromPoint(10, 10)).toBeNull()
    } finally {
      delete (document as { elementFromPoint?: unknown }).elementFromPoint
    }
  })
})

describe('mergeSelectionRects - 压成单层（DPR≠1 的缝 / 叠）', () => {
  const r = (left: number, top: number, width: number, height: number): SelectionRect => ({ left, top, width, height })

  test('左右同缘且纵向相切 → 合并成一条', () => {
    expect(mergeSelectionRects([r(10, 0, 100, 30), r(10, 30, 100, 30), r(10, 60, 100, 30)]))
      .toEqual([r(10, 0, 100, 90)])
  })

  test('左右缘差半像素以内仍合并（分数坐标的相切）', () => {
    expect(mergeSelectionRects([r(10, 0, 100, 30), r(10.4, 30.2, 99.6, 30)]))
      .toEqual([r(10, 0, 100, 60.2)])
  })

  test('左右缘不同 → 不合并（缩进改变 / 行带宽度不同）', () => {
    const rects = [r(10, 0, 100, 30), r(30, 30, 80, 30)]
    expect(mergeSelectionRects(rects)).toEqual(rects)
  })

  test('中间隔着一个未选块 → 不合并（跳块多选不得被吞成一片）', () => {
    const rects = [r(10, 0, 100, 30), r(10, 90, 100, 30)]
    expect(mergeSelectionRects(rects)).toEqual(rects)
  })

  test('纵向重叠（负缝隙）也合并，且不产生双层', () => {
    // 0..31 与 30..60 取并集 = 0..60
    expect(mergeSelectionRects([r(10, 0, 100, 31), r(10, 30, 100, 30)]))
      .toEqual([r(10, 0, 100, 60)])
  })

  test('零尺寸矩形被丢弃（折叠子树 / 不可见块）', () => {
    expect(mergeSelectionRects([r(10, 0, 100, 0), r(10, 0, 0, 30), r(10, 0, 100, 30)]))
      .toEqual([r(10, 0, 100, 30)])
  })

  test('乱序输入按 top 排序后合并', () => {
    expect(mergeSelectionRects([r(10, 30, 100, 30), r(10, 0, 100, 30)]))
      .toEqual([r(10, 0, 100, 60)])
  })
})

describe('applyBlockSelectionGaps - 相邻块间 4px，选区段外缘不内缩', () => {
  const r = (top: number, height: number, width = 100): SelectionRect => ({ left: 10, top, width, height })

  test('孤立选区段：没有相邻块时保持原始行带', () => {
    const rects = [r(103, 24)]
    expect(applyBlockSelectionGaps(rects, { top: 100, bottom: 130 }, 0, 0)).toEqual(rects)
  })

  test('相邻两块：各让出 2px，外侧边缘不动', () => {
    const first = applyBlockSelectionGaps([r(103, 24)], { top: 100, bottom: 130 }, 0, 2)
    const second = applyBlockSelectionGaps([r(133, 24)], { top: 130, bottom: 160 }, 2, 0)
    expect(first).toEqual([r(103, 25)])
    expect(second).toEqual([r(132, 25)])
    expect(second[0].top - (first[0].top + first[0].height)).toBe(4)
  })

  test('中间块：上下各让出 2px，与前后块各留 4px', () => {
    expect(applyBlockSelectionGaps([r(133, 24)], { top: 130, bottom: 160 }, 2, 2))
      .toEqual([r(132, 26)])
  })

  test('图片块没有色带：相邻色块让出完整 4px', () => {
    const above = applyBlockSelectionGaps([r(103, 24)], { top: 100, bottom: 130 }, 0, 4)
    const below = applyBlockSelectionGaps([r(163, 24)], { top: 160, bottom: 190 }, 4, 0)
    expect(above).toEqual([r(103, 23)])
    expect(below).toEqual([r(164, 23)])
    expect(130 - (above[0].top + above[0].height)).toBe(4)
    expect(below[0].top - 160).toBe(4)
  })

  test('多行块：只调整首行上缘和末行下缘，内部行距不变', () => {
    const rects = [r(103, 24), r(127, 24, 60), r(151, 24)]
    expect(applyBlockSelectionGaps(rects, { top: 100, bottom: 180 }, 2, 2)).toEqual([
      r(102, 25),
      r(127, 24, 60),
      r(151, 27),
    ])
  })
})

describe('exposedRectCorners - 色带圆角只给暴露角（段内保持直角，不切成节）', () => {
  const r = (left: number, top: number, width: number, height: number): SelectionRect => ({ left, top, width, height })
  const all = { tl: true, tr: true, br: true, bl: true }

  test('孤立矩形：四角全暴露', () => {
    expect(exposedRectCorners([r(10, 0, 100, 24)])).toEqual([all])
  })

  test('上下相切的同宽段：上条只圆上两角、下条只圆下两角（拼起来是一条）', () => {
    expect(exposedRectCorners([r(10, 0, 100, 24), r(10, 24, 100, 24)])).toEqual([
      { tl: true, tr: true, br: false, bl: false },
      { tl: false, tr: false, br: true, bl: true },
    ])
  })

  test('末行更短（换行段落）：短行上边与上条相接 → 上两角直角，下两角圆', () => {
    expect(exposedRectCorners([r(10, 0, 100, 24), r(10, 24, 40, 24)])).toEqual([
      { tl: true, tr: true, br: false, bl: false },
      { tl: false, tr: false, br: true, bl: true },
    ])
  })

  test('块间留缝（未相切）：各自四角全圆，与块描边一致', () => {
    expect(exposedRectCorners([r(10, 0, 100, 24), r(10, 30, 100, 24)])).toEqual([all, all])
  })

  test('左右并排且纵向重叠：内侧两角是直角', () => {
    expect(exposedRectCorners([r(10, 0, 50, 24), r(60, 0, 50, 24)])).toEqual([
      { tl: true, tr: false, br: false, bl: true },
      { tl: false, tr: true, br: true, bl: false },
    ])
  })

  test('斜对角相触不算邻接（两角都圆）', () => {
    expect(exposedRectCorners([r(10, 0, 50, 24), r(60, 24, 50, 24)])).toEqual([all, all])
  })

  test('空输入返回空数组', () => {
    expect(exposedRectCorners([])).toEqual([])
  })
})

describe('blockInkRects - 块选区的行带（贴文字行，不铺整块）', () => {
  /** 按原始 HTML 造一个块（替身矩形：行盒 → data-i/top，内容区行盒 → 500x24） */
  function blockEl(inner: string, i = 0): HTMLElement {
    document.body.innerHTML = `<div class="block-root-list"><div data-block-id="b${i}" data-i="${i}"><div class="block-content">${inner}</div></div></div>`
    return document.querySelector<HTMLElement>(`[data-block-id="b${i}"]`)!
  }

  test('文字块：逐行取行盒（高度 = 行盒，不是内容区整块）', () => {
    const el = blockEl('<div class="block-text"><span>abc</span></div>')
    expect(blockInkRects(el)).toEqual([{ left: 3, top: 0, width: 10, height: 10 }])
  })

  test('空白块：退回内容区行盒（仍有一条行带，选中态可见）', () => {
    const el = blockEl('<div class="block-text"><span></span></div>')
    el.querySelector('.block-text span')!.appendChild(document.createTextNode(''))
    expect(blockInkRects(el)).toEqual([{ left: 100, top: 0, width: 500, height: 24 }])
  })

  test('空白块：行高量得出时按行高居中（与有字块同高同位，块间隙才一致）', () => {
    const el = blockEl('<div class="block-text"><span></span></div>', 0)
    el.setAttribute('data-h', '28') // 内容区 28 高（比行带高 4，旧实现正是量这一整盒）
    el.querySelector('.block-text span')!.appendChild(document.createTextNode(''))
    ;(el.querySelector('.block-text') as HTMLElement).style.lineHeight = '24.4px'

    // 行高 24.4 → 取整 24，竖直居中于 0..28 → top 2（有字块的带也是块顶 +2）
    expect(blockInkRects(el)).toEqual([{ left: 100, top: 2, width: 500, height: 24 }])
  })

  test('代码块（内嵌可见内容）：内容区整块，不逐行切', () => {
    const el = blockEl('<div class="cm-editor"><div>const a = 1</div></div>')
    expect(blockInkRects(el)).toEqual([{ left: 100, top: 0, width: 500, height: 24 }])
  })

  test('表格块：只量 .table-scroll 描边内盒，不量含 padding 的内容区', () => {
    const el = blockEl('<div class="table-block"><div class="table-scroll"><table><tr><td>abc</td></tr></table></div></div>')
    const scroll = el.querySelector<HTMLElement>('.table-scroll')!
    Object.defineProperty(scroll, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 100, top: 8, width: 500, height: 120 }),
    })

    expect(blockInkRects(el)).toEqual([{ left: 100, top: 8, width: 500, height: 120 }])
  })

  test('查询块内嵌 TableView 的 .table-scroll 不走描边捷径：量被卡片裁剪后的内容区整块', () => {
    // 真机形态：.query-block 以 max-height + overflow:hidden 视觉裁剪内嵌表格，
    // 其内部 .table-scroll（overflow:visible）的 getBoundingClientRect 返回的是
    // **裁剪前的全高布局盒**——拿它铺色带会越过卡片底部、把整页拉出超长空白
    // （2026-12-02 用户报告：整页全选后底部多出一条远超内容的空白色块）。
    // 只有表格块自身（.table-block 内）的 .table-scroll 才是描边内盒捷径的适用对象。
    document.body.innerHTML =
      '<div class="block-root-list"><div data-block-id="b0" data-i="0" data-h="560">' +
      '<div class="block-content"><div class="query-block"><div class="lib-body">' +
      '<div class="table-scroll"><table><tr><td>abc</td></tr></table></div>' +
      '</div></div></div></div></div>'
    const el = document.querySelector<HTMLElement>('[data-block-id="b0"]')!
    const scroll = el.querySelector<HTMLElement>('.table-scroll')!
    Object.defineProperty(scroll, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 100, top: 8, width: 500, height: 2000, x: 100, y: 8, right: 600, bottom: 2008, toJSON: () => ({}) }),
    })

    // 色带 = 卡片盒（.block-content，560 高 = 视觉裁剪后的占位），不是 2000 的表格布局盒
    expect(blockInkRects(el)).toEqual([{ left: 100, top: 0, width: 500, height: 560 }])
  })

  // 卡片类块（embed / 网页链接 / 查询）同样是「内嵌可见内容」：卡片留白不属于任何文字行盒，
  // 只染字行会在卡片中间掏出缺口（与代码块同一类观感 bug）。用 data-h 造高卡片验证是整块。
  test.each([
    ['嵌入卡片', '<div class="embed-card"><div class="embed-header"><span>标题</span></div></div>'],
    ['网页链接卡', '<div class="web-link"><span class="wl-title-text">标题</span></div>'],
    ['查询块', '<div class="query-block"><span>标题</span></div>'],
  ])('%s：内容区整块铺色，不按文字行切成一条', (_name, html) => {
    document.body.innerHTML =
      `<div class="block-root-list"><div data-block-id="b0" data-i="0" data-h="120"><div class="block-content">${html}</div></div></div>`
    const el = document.querySelector<HTMLElement>('[data-block-id="b0"]')!
    expect(blockInkRects(el)).toEqual([{ left: 100, top: 0, width: 500, height: 120 }])
  })

  test('高亮块（多行）：内容区整块铺色，卡片上下留白不被逐行色带切成条', () => {
    // 真机形态：卡片身份 `is-callout-*` 挂在 `.block-content` 自身，正文在 `.block-text` 内。
    // 卡片的 padding / 图标列不属于任何文字行盒，逐行量会漏掉它们。
    document.body.innerHTML =
      '<div class="block-root-list"><div data-block-id="b0" data-i="0" data-h="72">' +
      '<div class="block-content is-callout-warn">' +
      '<button class="callout-tone-btn" type="button"></button>' +
      '<div class="block-text"><span>第一行<br>第二行<br>第三行</span></div>' +
      '</div></div></div>'
    const el = document.querySelector<HTMLElement>('[data-block-id="b0"]')!
    expect(blockInkRects(el)).toEqual([{ left: 100, top: 0, width: 500, height: 72 }])
  })

  test('图片块：不铺色带（选中态由 ImageRender 描边表达）', () => {
    const el = blockEl('<div class="image-block"><img src="a.png"></div>')
    expect(blockInkRects(el)).toEqual([])
  })

  test('分割线：量渲染盒（24px，与文字行带同高），不量 50px 的块盒', () => {
    const el = blockEl('<div class="divider-render"><div class="divider-line"></div></div>')
    const ink = el.querySelector<HTMLElement>('.divider-render')!
    const rectOf = (left: number, top: number, width: number, height: number): DOMRect =>
      ({
        left, top, width, height, x: left, y: top,
        right: left + width, bottom: top + height,
        toJSON: () => ({}),
      }) as DOMRect
    // 真机形态：块盒 50 高（含上下留白），渲染盒 24 高、竖直居中
    Object.defineProperty(el, 'getBoundingClientRect', { configurable: true, value: () => rectOf(100, 0, 500, 50) })
    Object.defineProperty(ink, 'getBoundingClientRect', { configurable: true, value: () => rectOf(100, 13, 500, 24) })

    expect(blockInkRects(el)).toEqual([{ left: 100, top: 13, width: 500, height: 24 }])
  })
})
