import type { BlockOffset, RenderedUnitSpan } from './text-range'

/**
 * 文本选区几何映射（DOM 依赖，供 #60 内容区拖拽使用）。
 *
 * 与 `text-range.ts` 的纯计算分离：本模块负责「屏幕坐标 ↔ block 内字符偏移」与
 * 「偏移 ↔ DOM Range」的双向换算，以及跨块选区的高亮矩形计算。
 * 只在运行时（浏览器 / Tauri webview）调用；jsdom 未实现 `Range.getClientRects`，
 * 几何回归由 `selection-geometry.test.ts` 注入替身后覆盖。
 */

/**
 * 文本选区高亮矩形（渲染所需四值）。
 *
 * 不复用 `DOMRect`：矩形经过「行带归一化 + 水平合并」后已不对应任何真实 DOM 盒，
 * 伪装成 DOMRect 只会让人以为能拿去做 `intersects` 之类的几何判断。
 */
export interface SelectionRect {
  left: number
  top: number
  width: number
  height: number
}

/** 取 block 内容区的根元素（文本偏移只统计内容区，不含 bullet/属性区文字） */
function contentRoot(blockEl: HTMLElement): HTMLElement {
  return (blockEl.querySelector('.block-content') as HTMLElement | null) ?? blockEl
}

/**
 * 内容区里的**纯交互 chrome**：不属于正文、不能进文本坐标系、也不能作为选区端点。
 *
 * 目前只有代码块 header（折叠开关 / 语言 / 自动换行 / 复制）。它渲染在 `.block-content`
 * 内部，于是旧实现把「代码块」「TypeScript」「自动换行」「复制」这些标签当成正文文本节点：
 * ① `collapsedRangeAtBlockOffset(0)` 落在 header 首个文本节点 ⇒ 高亮色带铺到按钮上；
 * ② 拖拽经过 header 时 `blockOffsetFromPoint` 命中 header 文本 ⇒ 选区端点跳进工具栏；
 * ③ `textContent` 偏移被 header 文本撑长 ⇒ 复制/删除切错字符。
 * 标记在 DOM 上（而非按块类型硬判），新增同类 chrome 只需加属性。
 */
export const SELECTION_IGNORE_SELECTOR =
  '[data-text-selection-ignore], .pm-prefix-hidden'

/** 节点是否位于选择忽略区内（含忽略区元素自身） */
function isInSelectionIgnoreZone(node: Node): boolean {
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
  return !!el && !!el.closest(SELECTION_IGNORE_SELECTOR)
}

/**
 * 由屏幕坐标定位 block 内的字符偏移（UTF-16 码元）。
 * 返回 { blockId, offset }；offset 为 block 内容区渲染文本(textContent)中的偏移。
 *
 * 偏移以「渲染文本」为基准是刻意设计（ADR-0035 开放问题 #1，2026-09-13 已决）：
 * 几何模块只负责 DOM 布局 ↔ 渲染文本偏移的映射，不耦合 store、不持有 content/renderSegments。
 * 对含 typed_link/date_ref 等内联标记的块，渲染文本（中文 label）与存储 content（英文 type）
 * 长度不同导致的偏移错位，由消费侧经 `src/services/render-text.ts` 的
 * `renderedOffsetToEncodedOffset` 单一 seam 换算为 encoded 偏移。
 */
export function blockOffsetFromPoint(x: number, y: number): BlockOffset | null {
  const el = document.elementFromPoint(x, y)
  // 命中交互 chrome（代码块 header）：不是正文落点，不给端点——否则选区端点会跳进工具栏
  if (el?.closest(SELECTION_IGNORE_SELECTOR)) return null
  const blockEl = el?.closest('[data-block-id]') as HTMLElement | null
  if (!blockEl) return null

  const blockId = blockEl.getAttribute('data-block-id')
  if (!blockId) return null

  const range = document.caretRangeFromPoint(x, y)
  if (!range) {
    // 无文字命中（如图片块空白区）：视为 block 起始
    return { blockId, offset: 0 }
  }

  const offset = textNodeOffsetInRoot(contentRoot(blockEl), range.startContainer, range.startOffset)
  // 命中点不在本块可切分的文本里（如表格格间空白）：本次无有效端点，交由调用方忽略
  return offset === null ? null : { blockId, offset }
}

/**
 * 从当前 DOM selection 读取光标所在的块内偏移（与 `blockOffsetFromPoint` 同口径：
 * 渲染文本 textContent 中的偏移）。
 *
 * 供 shift+click「无选区但有光标」时取起点：光标由激活块内的 ProseMirror 维护，
 * 其 DOM selection 始终反映当前插入位，无需额外维护「上次光标位置」状态。
 * 取 anchor（而非 focus）：PM 对 shift+mousedown 的原生处理会把选区从原光标
 * anchor 延伸到点击处，此时 anchor 仍是原光标位置。光标不在任何块内容区内
 * （聚焦搜索框、页面空白）时返回 null，调用方退化为普通点击。
 */
export function caretBlockOffsetFromDomSelection(): BlockOffset | null {
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0 || !sel.anchorNode) return null
  const node = sel.anchorNode
  const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement)
  const blockEl = el?.closest('[data-block-id]') as HTMLElement | null
  if (!blockEl) return null
  const blockId = blockEl.getAttribute('data-block-id')
  if (!blockId) return null
  const root = contentRoot(blockEl)
  // bullet 列 / 属性区不作为文本选区起点（与内容区拖拽的命中面一致）
  if (!root.contains(node)) return null
  // 交互 chrome（代码块 header）同样不是起点
  if (isInSelectionIgnoreZone(node)) return null
  const offset = textNodeOffsetInRoot(root, node, sel.anchorOffset)
  return offset === null ? null : { blockId, offset }
}

/** 遍历 root 下所有文本节点；回调返回 false 提前终止。选择忽略区（交互 chrome）整棵跳过 */
function walkTextNodes(root: Node, fn: (node: Text) => false | void): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      isInSelectionIgnoreZone(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  })
  let node = walker.nextNode()
  while (node) {
    if (fn(node as Text) === false) return
    node = walker.nextNode()
  }
}

/**
 * 累加 root 下各文本节点长度，定位 container 处偏移在 textContent 中的绝对偏移。
 *
 * 返回 null 表示「这个点不在本块可切分的文本里」，调用方必须当作本次定位无效：
 * 旧实现把找不到容器的情形退化成「全部文本长度」，于是任何一次落空的光标（拖到
 * 单元格之间的空白、拖出表格、拖到块外留白）都会把选区端点直接甩到块末——表格里
 * 表现为「从 A 格往下拖一点，B 格凭空入选」。
 *
 * 元素容器（caretRangeFromPoint 在元素边界常返回元素 + 子节点下标）不是落空：
 * 用 Range 量出该点之前的文本长度，与文本节点路径同一坐标系。
 */
function textNodeOffsetInRoot(root: HTMLElement, container: Node, offset: number): number | null {
  // 落在交互 chrome（代码块 header）里：不是正文偏移，当作本次定位无效
  if (isInSelectionIgnoreZone(container)) return null
  let total = 0
  let found = false
  walkTextNodes(root, (node) => {
    if (node === container) {
      found = true
      total += Math.min(offset, node.length)
      return false
    }
    total += node.length
  })
  if (found) return total
  if (!root.contains(container)) return null
  try {
    const probe = document.createRange()
    probe.setStart(root, 0)
    probe.setEnd(container, offset)
    // cloneContents 而非 toString：需要能剔除忽略区文本，否则 code 块里 header 的
    // 「代码块 / TypeScript / 自动换行 / 复制」会被算进正文偏移（端点整体右移）
    const fragment = probe.cloneContents()
    fragment.querySelectorAll(SELECTION_IGNORE_SELECTOR).forEach((el) => el.remove())
    return fragment.textContent?.length ?? 0
  } catch {
    // offset 越界（元素容器的子节点下标非法）：不猜，按落空处理
    return null
  }
}

/** 取 root 下最后一个**非空**文本节点（offset 越界时用于钳制） */
function lastTextNode(root: HTMLElement): Text | null {
  let last: Text | null = null
  walkTextNodes(root, (node) => { if (node.nodeValue) last = node })
  return last
}

/**
 * 取 root 下第一个**非空**文本节点（无文本时 null）。
 *
 * 必须跳过 `nodeValue === ""` 的文本节点：空块渲染态是 `<span></span>`，Vue 的空插值
 * 会在里面留下一个零长文本节点。只判「节点存在」会把空块误认成有文字的块，
 * 于是走去构造 Range 的路——零长文本节点上的 Range 量不出任何矩形，高亮照旧缺失。
 */
function firstTextNode(root: HTMLElement): Text | null {
  let first: Text | null = null
  walkTextNodes(root, (node) => {
    if (!node.nodeValue) return
    first = node
    return false
  })
  return first
}

/**
 * 按 blockId 取块元素。
 *
 * `scope` 限定查找范围：多 pane 同页时同一 `data-block-id` 会渲染多份 DOM，
 * 不传 scope 的 `document.querySelector` 永远命中第一个（通常是左侧 pane），
 * 拖拽右侧内容却把高亮画到左侧的根因。调用方必须传入所属 pane 的根元素
 * （BlockList 的 `.block-list`），确保几何换算落在用户实际操作的那个实例上。
 */
function blockElement(blockId: string, scope?: HTMLElement | null): HTMLElement | null {
  return (scope ?? document).querySelector(`[data-block-id="${blockId}"]`) as HTMLElement | null
}

/**
 * 内容区里「整体参与选区」的内联原子单元类名。
 *
 * 与渲染器产出的类名同源（`useContentRenderer.CSS_CLASSES`）：
 * `.block-tag` = inline `#tag` chip、`.date-ref` = `@2026-10-15` 单元、
 * `.block-link` = `[[wiki]]`、`.rel-type-label` = `((关系))` 标签。
 * 与 `createInlineUnitKeyboardPlugin` 的单元口径一致——编辑态由 PM 选区闸门
 * 保证原子性，渲染态（编辑器已卸载）由这里接管。
 */
const ATOMIC_UNIT_SELECTOR = '.block-tag, .date-ref, .block-link, .rel-type-label'

/**
 * 「整块作为选区最小单元」的标记（表格块）。
 *
 * 表格的文本是**所有单元格按行优先拼接**出来的，字符偏移跨格没有任何语义：从 A 格拖到
 * A 下方的格，在偏移坐标里已经越过整行后面的 B 格。且表格数据存在 `format.table`、
 * 块 `content` 为空，切出来的片段既复制不出内容也回写不了。故表格整块进出选区：
 * 高亮画整块色带，复制输出整表 TSV。
 */
const ATOMIC_BLOCK_SELECTOR = '[data-text-atomic]'

function isAtomicTextBlock(blockEl: HTMLElement): boolean {
  return blockEl.hasAttribute('data-text-atomic') || !!blockEl.querySelector(ATOMIC_BLOCK_SELECTOR)
}

/**
 * 量出某 block 内容区内全部内联原子单元的**渲染文本偏移区间** [start, end)。
 *
 * 为什么不复用 `renderSegments`：文本选区的端点是由 DOM 量出来的渲染偏移
 * （`blockOffsetFromPoint`），单元边界必须来自**同一份 DOM** 才能保证落在同一
 * 坐标系里；且渲染器在无 segments 的块上也会渲染 chip（`#tag` 兜底扫描），
 * 以 DOM 为准才能覆盖该路径。偏移累加复用 `textNodeOffsetInRoot`，与端点同源。
 *
 * 只做度量、不依赖布局：jsdom 亦可断言。
 */
export function atomicUnitSpans(blockId: string): RenderedUnitSpan[] {
  const blockEl = blockElement(blockId)
  if (!blockEl) return []
  const root = contentRoot(blockEl)
  // 原子块（表格）：整块就是一个单元，内部不允许被切出半格
  if (isAtomicTextBlock(blockEl)) {
    const last = lastTextNode(root)
    const total = last ? textNodeOffsetInRoot(root, last, last.length) : 0
    return total !== null && total > 0 ? [{ start: 0, end: total }] : []
  }
  const spans: RenderedUnitSpan[] = []
  for (const el of Array.from(root.querySelectorAll<HTMLElement>(ATOMIC_UNIT_SELECTOR))) {
    const first = firstTextNode(el)
    const last = lastTextNode(el)
    if (!first || !last) continue
    const start = textNodeOffsetInRoot(root, first, 0)
    const end = textNodeOffsetInRoot(root, last, last.length)
    if (start === null || end === null) continue
    if (end > start) spans.push({ start, end })
  }
  return spans
}

/**
 * 由 block 内字符偏移构造一个折叠的 DOM Range（`blockOffsetFromPoint` 的逆映射）。
 * 用于跨块选区高亮时确定起止点。
 */
export function collapsedRangeAtBlockOffset(blockId: string, offset: number, scope?: HTMLElement | null): Range | null {
  const blockEl = blockElement(blockId, scope)
  if (!blockEl) return null

  const root = contentRoot(blockEl)
  let remaining = Math.max(0, offset)
  // 落点用对象字段带出：赋值发生在 walkTextNodes 的回调里，而 TS 的控制流分析
  // 不把回调内的赋值算进外层的窄化 —— 写成 `let target: T | null = null` 会让
  // `if (target)` 的真分支被推成 never（运行时本来就对，只是类型看不见）。
  const hit: { at: { node: Text; offset: number } | null } = { at: null }
  // 与 textNodeOffsetInRoot 同一遍历口径：选择忽略区（代码块 header）整棵跳过。
  // 否则 offset 0 会落到 header 首个文本节点（「代码块」），高亮色带铺到工具栏按钮上。
  walkTextNodes(root, (node) => {
    const len = node.length
    // 零长文本节点不能作为落点：其上的 Range 量不出矩形（空块渲染态中确实存在这种节点）
    if (len === 0) return
    if (remaining <= len) {
      hit.at = { node, offset: remaining }
      return false
    }
    remaining -= len
  })

  const at = hit.at
  if (at) {
    const range = document.createRange()
    range.setStart(at.node, at.offset)
    range.setEnd(at.node, at.offset)
    return range
  }

  // offset 超出文本总长：落到最后一个文本节点末尾
  const last = lastTextNode(root)
  if (!last) return null
  const range = document.createRange()
  range.setStart(last, last.length)
  range.setEnd(last, last.length)
  return range
}

/** 同一 `.block-root-list` 子树内的全部块元素，文档序 */
function orderedBlockElements(scope: HTMLElement): HTMLElement[] {
  const listRoot = scope.closest('.block-root-list') ?? document
  return Array.from(listRoot.querySelectorAll<HTMLElement>('[data-block-id]'))
}

/** 原始行盒矩形：只取 `getClientRects()` 的四个基础值（不假定 DOMRect 的 right/bottom 存在） */
interface RawRect {
  left: number
  top: number
  width: number
  height: number
}

const rectRight = (r: RawRect): number => r.left + r.width
const rectBottom = (r: RawRect): number => r.top + r.height

/** 同一视觉行的竖直重叠判据：达到较矮矩形高度的一半即同一行 */
const SAME_LINE_OVERLAP_RATIO = 0.5
/** 水平合并允许的缝隙（px）：padding / inline-flex gap 级别的空隙仍属同一连续选区 */
const MERGE_GAP_PX = 0.75

function verticalOverlapRatio(a: RawRect, b: RawRect): number {
  const overlap = Math.min(rectBottom(a), rectBottom(b)) - Math.max(a.top, b.top)
  const shortest = Math.min(a.height, b.height)
  return shortest > 0 ? overlap / shortest : 0
}

/** 按竖直重叠把矩形分行（同一行内可能有多段：文字 run、chip 外盒、chip 内层 run） */
function groupByLine(rects: RawRect[]): RawRect[][] {
  const lines: RawRect[][] = []
  for (const r of [...rects].sort((a, b) => a.top - b.top)) {
    const line = lines.find((group) => group.some((o) => verticalOverlapRatio(o, r) >= SAME_LINE_OVERLAP_RATIO))
    if (line) line.push(r)
    else lines.push([r])
  }
  return lines
}

/** 块内是否存在 chip（原子单元）之外的文字 —— 决定行带高度能否以本块矩形为准 */
function hasTextOutsideUnits(root: HTMLElement): boolean {
  let found = false
  walkTextNodes(root, (node) => {
    if (!node.nodeValue || !node.nodeValue.trim()) return
    if (node.parentElement?.closest(ATOMIC_UNIT_SELECTOR)) return
    found = true
    return false
  })
  return found
}

/**
 * 把一块内的原始矩形归一成「每行一段」的高亮矩形。
 *
 * 要解决的是 chip 参与选区时的两个错观感（真机取证：纯文本 run 173.5/24，
 * `#任务` 外盒 175.5/21，`#任务` 内层 run 175.5/21，`@2026-10-21` 外盒 175.5/22）：
 *
 * 1. **高度不齐**：`getClientRects()` 返回的是各内联盒自身的矩形，chip（`inline-flex`
 *    的 `.date-ref` / 字号 0.9em 的 `.block-tag`）比文字行盒矮一截、且竖直居中，
 *    于是选区色带在 chip 处凹下去一块。这里把每行所有矩形统一钉到**行带**——
 *    取本行「满高矩形」（文字 run，即行盒）的 top 与 `bandHeight`；整行只有矮矩形
 *    （block 内容本身就是 chip）时以行中心对称扩展，高度取调用方给的行带高度。
 * 2. **chip 内多一层背景**：Chromium 会把 chip 的**外盒**与**内层文本 run** 各报一次
 *    （两者差一个 padding，几何不同，等比去重抓不到），两层 55% 半透明的选区色叠加
 *    ⇒ 该处颜色明显更深（实测亮度 128 vs 98）。这里按行做水平合并，重叠/相切的矩形
 *    连成一段，同一条选区内永不出现叠层。
 * 3. **行缝细线**：文字 run 的矩形比行高多出 1~2px（字体上下溢出），逐行铺满会让
 *    相邻行带在接缝处重叠 —— 又是一处双层半透明。按重叠中点切分，两侧等高、无叠层。
 */
function normalizeLineRects(rects: RawRect[], bandHeight: number): SelectionRect[] {
  const bands = groupByLine(rects)
    .map((line) => {
      const fullHeight = line.filter((r) => r.height >= bandHeight - 0.5)
      // 文字行盒决定行带：它的 top 就是行顶，chip 向内收的部分一并铺满；
      // 整行只有 chip 盒时以行中心对齐行带（chip 竖直居中于行盒）
      const top =
        fullHeight.length > 0
          ? Math.min(...fullHeight.map((r) => r.top))
          : (Math.min(...line.map((r) => r.top)) + Math.max(...line.map((r) => rectBottom(r)))) / 2 -
            bandHeight / 2
      return { top, bottom: top + bandHeight, line }
    })
    .sort((a, b) => a.top - b.top)

  // 相邻行带相切/重叠：文字 run 的矩形高度含字体上下溢出，可比行高多出 1~2px
  // ⇒ 逐行铺满会在行缝处叠一条更深的细线。按重叠**中点**切分，两侧等高、无叠层。
  for (let i = 0; i < bands.length - 1; i++) {
    const overlap = bands[i].bottom - bands[i + 1].top
    if (overlap <= 0) continue
    const cut = bands[i].bottom - overlap / 2
    bands[i].bottom = cut
    bands[i + 1].top = cut
  }

  const out: SelectionRect[] = []
  for (const band of bands) {
    // 水平合并：重叠或相切（≤0.75px 缝隙）的矩形连成一段。chip 的「外盒 + 内层文本 run」
    // 会被 Chromium 同时上报（几何不同，等比去重抓不到），两层半透明色叠出更深的色块。
    const merged: Array<{ left: number; right: number }> = []
    for (const r of [...band.line].sort((a, b) => a.left - b.left)) {
      const cur = merged[merged.length - 1]
      if (cur && r.left <= cur.right + MERGE_GAP_PX) cur.right = Math.max(cur.right, rectRight(r))
      else merged.push({ left: r.left, right: rectRight(r) })
    }
    for (const m of merged) {
      out.push({ left: m.left, top: band.top, width: m.right - m.left, height: band.bottom - band.top })
    }
  }
  return out
}


/**
 * 把纵向相接、左右同缘的矩形合并成一条。
 *
 * 选区色是**半透明的一层**：逐行 / 逐块绘制意味着每一道边界都要各自抗锯齿。
 * DPR 为整数时两层的覆盖率正好拼满（看不出来）；DPR ≠ 1（Windows 125% / 150%、
 * 浏览器缩放）边界落在分数设备像素上，覆盖率加起来可能差一点（露出页面底色的一条
 * 细缝）也可能多一点（更深的一条线）。合并成单层后段内没有任何内部边界，缝与叠
 * 都无从产生——这是唯一与 DPR 无关的写法。
 *
 * 判据刻意收紧：左右缘相差 ≤ EPS 且纵向相接/重叠（≤ EPS）才合并。跳块多选时中间
 * 未选中的块因此不会被吞进来，嵌套子树也不会被吃进父矩形。
 */
export function mergeSelectionRects(rects: SelectionRect[], eps = 0.5): SelectionRect[] {
  const sorted = rects
    .filter(r => r.width > 0 && r.height > 0)
    .sort((a, b) => a.top - b.top || a.left - b.left)
  const out: SelectionRect[] = []
  for (const r of sorted) {
    const prev = out[out.length - 1]
    const joins = prev
      && Math.abs(prev.left - r.left) <= eps
      && Math.abs((prev.left + prev.width) - (r.left + r.width)) <= eps
      && r.top - (prev.top + prev.height) <= eps
    if (joins) {
      const bottom = Math.max(prev.top + prev.height, r.top + r.height)
      prev.height = bottom - prev.top
      continue
    }
    out.push({ ...r })
  }
  return out
}

/**
 * 块选区相邻间隙：只在面向相邻选中块的一侧内缩，选区段外缘保持原始行带。
 *
 * 间隙取设计网格的 --space-1（4px）。两个有色带的块各让出 2px；相邻块是图片（只有
 * 描边、没有色带）时，由当前块让出完整 4px。多行块只调整首行上缘和末行下缘，
 * 内部行距不变；卡片类块虽然整块铺色，也遵循同一条外缘规则。
 */
export function applyBlockSelectionGaps(
  rects: SelectionRect[],
  rowBox: Pick<DOMRect, 'top' | 'bottom'>,
  topInset: number,
  bottomInset: number,
): SelectionRect[] {
  const out: SelectionRect[] = []
  for (let i = 0; i < rects.length; i++) {
    const rect = rects[i]
    const top = i === 0 && topInset > 0 ? rowBox.top + topInset : rect.top
    const bottom = i === rects.length - 1 && bottomInset > 0 ? rowBox.bottom - bottomInset : rect.top + rect.height
    if (bottom > top) out.push({ ...rect, top, height: bottom - top })
  }
  return out
}

/** 单个矩形四个角是否暴露：只有暴露角才给圆角（见 `exposedRectCorners`） */
export interface RectCorners {
  tl: boolean
  tr: boolean
  br: boolean
  bl: boolean
}

/**
 * 算出每个矩形哪几个角「暴露」——只有暴露角才该上圆角。
 *
 * 选区色带由若干视口矩形拼成：同一段里被换行切出来的行矩形彼此相切（左右缘常常不等宽，
 * 末行短、首行短），`mergeSelectionRects` 只合并同缘的，剩下的仍相切。若给每个矩形都套
 * 圆角，相切处会各挖掉一个弧，整段被切成「一节一节」；反过来只对没有邻接的角上圆角，
 * 拼起来就是一条连续色带，只在整段外轮廓（以及真正断开的段端）出弧。
 *
 * 判据只看几何：两个方向都要**正向重叠**（> eps）才算邻接，斜对角相触不算。
 * 半径由绘制层给（与块的描边圆角同一个 token）。
 */
export function exposedRectCorners(rects: SelectionRect[], eps = 0.5): RectCorners[] {
  return rects.map((r) => {
    const right = r.left + r.width
    const bottom = r.top + r.height
    let joinTop = false
    let joinBottom = false
    let joinLeft = false
    let joinRight = false
    for (const o of rects) {
      if (o === r) continue
      const oRight = o.left + o.width
      const oBottom = o.top + o.height
      const overlapX = Math.min(right, oRight) - Math.max(r.left, o.left) > eps
      const overlapY = Math.min(bottom, oBottom) - Math.max(r.top, o.top) > eps
      if (overlapX && Math.abs(oBottom - r.top) <= eps) joinTop = true
      if (overlapX && Math.abs(r.top + r.height - o.top) <= eps) joinBottom = true
      if (overlapY && Math.abs(oRight - r.left) <= eps) joinLeft = true
      if (overlapY && Math.abs(right - o.left) <= eps) joinRight = true
    }
    return {
      tl: !(joinTop || joinLeft),
      tr: !(joinTop || joinRight),
      br: !(joinBottom || joinRight),
      bl: !(joinBottom || joinLeft),
    }
  })
}

/** 空白块行首窄条带的宽度（px）：示意「这一行也在选区内」，不铺满整行喧宾夺主 */
const EMPTY_LINE_BAND_WIDTH = 8

/**
 * 「内嵌可见内容」的块级容器：卡片本身占满行宽，逐行量文字没有意义 ——
 * 卡片留白、缩略图、工具栏都不属于任何文字行盒，只染字行会在卡片中间掏出缺口。
 *
 * 判据以**渲染结果**为准，不看 `block.type`：
 * - `.cm-editor` 代码块、`img/.image-block` 图片、`video/canvas` 媒体
 * - `.embed-card` 嵌入卡片、`.web-link` 网页链接卡、`.query-block` 查询块（内部是 TableView，
 *   不带表格的 `data-text-atomic`）、`.table-scroll` 表格滚动容器
 * - 高亮块（callout）：`is-callout-*` 挂在内容区根**自身**上，`querySelector` 查不到，
 *   由 `hasEmbeddedContent` 单独判（多行文本逐行量会漏掉卡片上下留白，色带被切成条）
 *
 * 列表里所有容器都是**块级卡片**：即使 web-link 退化成行内 chip，整块口径与行带同高，
 * 不会撑出色块。
 */
const EMBEDDED_CONTENT_SELECTOR = [
  'img',
  '.image-block',
  '.cm-editor',
  'video',
  'canvas',
  '.embed-card',
  '.web-link',
  '.query-block',
  '.table-scroll',
].join(', ')

/** 块内容区是否有内嵌可见内容（卡片类 / 媒体 / 代码块）：这类块按内容区整块铺色带 */
function hasEmbeddedContent(root: HTMLElement): boolean {
  // 高亮块的卡片身份就挂在内容区根上，`querySelector` 只查后代，匹配不到自身
  if (root.matches('[class*="is-callout-"]')) return true
  return root.querySelector(EMBEDDED_CONTENT_SELECTOR) !== null
}

/** 分割线块：整块入选，观感与点击选中（块选区整块色带）一致 */
function isDividerBlock(root: HTMLElement): boolean {
  return root.querySelector('.divider-render') !== null
}

/** 图片块：选中态由 ImageRender 自己的描边表达，不再铺选区色带 */
function isImageBlock(root: HTMLElement): boolean {
  return root.querySelector('.image-block, .image-frame') !== null
}

/** 文字行带的左缘：内层文本容器的 padding-left 之后（与文字 Range 矩形同位） */
function textBandLeft(root: HTMLElement, boxLeft: number): number {
  const inner = root.firstElementChild as HTMLElement | null
  if (!inner) return boxLeft
  const pad = Number.parseFloat(getComputedStyle(inner).paddingLeft)
  return boxLeft + (Number.isFinite(pad) ? pad : 0)
}

/**
 * 计算 anchor→head 跨块选区的所有视口矩形（每行一个）。
 * 支持反向拖拽（head 在 anchor 之前自动交换）。
 *
 * 逐块构造**只覆盖文字**的子 Range，而不是跨块一个大 Range：
 * 1. 大 Range 在文档序上必然包住各块行首的 bullet / chevron 槽位（它们都排在
 *    `.block-body` 之前），`getClientRects()` 会为这些槽位各吐一个矩形——高亮
 *    凭空盖住 bullet dot。
 * 2. 非端点侧若用容器边界（`root, 0` … `root.childNodes.length`），`getClientRects()`
 *    还会多吐一个「整个内容区盒子」的矩形，把整行铺成色带；夹到首/末**文本节点**
 *    后只剩逐行的文字行盒（interior 行铺满行宽、末行按实际字符宽度收窄）。
 * 3. Range 跨过嵌套内联元素（如 `[[page]]` 渲染成的 `span > span.block-link >
 *    span.wiki-bracket`）时，Chromium 会把同一段内联盒子**重复上报**（既有浮点值逐位
 *    相同的重复，也有 chip 外盒 + 内层文本 run 这种「差一个 padding」的重复）——
 *    覆盖层同位叠两层，半透明色叠出更深的色块。故逐块收集后统一做行带归一化 +
 *    水平合并（见 `normalizeLineRects`）：每行只留一段、一行之内不叠层。
 *
 * 无文本节点的块按类型补色带（2026-10-22 用户样例）：
 * - 空白块（空行）：只在**行首**补一条窄条带，左缘与文字行带对齐（内层文本容器的
 *   padding 之后）——整行铺满会把「本来什么都没有的一行」画得像有内容，观感喧宾夺主。
 * - 分割线：铺整块色带，与点击选中（块选区）同观感。
 * - 图片块：不铺色带，选中态由 ImageRender 自身的描边表达。
 * - 代码块等有内嵌可见内容的块：内容区**整块**（内容本身占据行宽与整块高度）。
 *   这条在 `firstTextNode` **之前**判，因为它们内部确实有文本节点（CodeMirror 的
 *   `.cm-line`），交给 Range 路径会只染那几行代码、卡片留白处断成缺口。
 * 以上矩形都是终态，不参与行带归一化（否则全局行带高度会把窄条带撑成整块高）。
 * 都要求行盒非零：高度为 0 说明该块不可见（折叠子树被 display:none），
 * 此时不补矩形（画出来反而凭空高亮一块看不见的区域）。
 * 这类块也不得牵连整条选区——拖拽时鼠标扫过空行是常态。端点落在这种块上时，
 * 该端点仍由相邻文本块的边界兜底（首侧取块首、尾侧取块末）。
 */
export function selectionClientRects(anchor: BlockOffset, head: BlockOffset, scope?: HTMLElement | null): SelectionRect[] {
  const anchorEl = blockElement(anchor.blockId, scope)
  const headEl = blockElement(head.blockId, scope)
  if (!anchorEl || !headEl) return []

  const all = orderedBlockElements(anchorEl)
  const anchorIdx = all.indexOf(anchorEl)
  const headIdx = all.indexOf(headEl)
  if (anchorIdx < 0 || headIdx < 0) return []

  // 端点先后按**块在文档序中的位置**判定，不再用 `Range.compareBoundaryPoints`：
  // 无文本节点的块构造不出 Range，比较不了——旧实现据此 `return []` 丢弃整条选区，
  // 表现为「拖拽扫过空行时高亮整体消失」。同块内退回按字符偏移判序：`Range.setEnd`
  // 遇到早于起点的终点不报错，而是把起点钳到终点，range 塌缩成零宽矩形（向上拖拽
  // 选不出来的根因，ADR-0035）。
  const reversed = anchorIdx > headIdx || (anchorIdx === headIdx && anchor.offset > head.offset)
  /** 端点跨不同块：只有这种选区才把内嵌可见内容的块整体染色（同块内仍按字符精确高亮） */
  const crossBlock = anchorIdx !== headIdx
  const start = reversed ? head : anchor
  const end = reversed ? anchor : head

  const perBlock: Array<{ root: HTMLElement; rects: RawRect[]; final?: boolean }> = []
  for (let i = Math.min(anchorIdx, headIdx); i <= Math.max(anchorIdx, headIdx); i++) {
    const el = all[i]
    const blockId = el.getAttribute('data-block-id')
    if (!blockId) continue

    const root = contentRoot(el)
    // 原子块（表格）：内部不可切分，整块入选 —— 高亮取内容区整块色带，
    // 与图片块同款兜底（表格有文本节点，走下面的 Range 路径会只画出首末两格的字形）
    if (isAtomicTextBlock(el)) {
      const box = root.getBoundingClientRect()
      if (box.width > 0 && box.height > 0) {
        perBlock.push({
          root,
          rects: [{ left: box.left, top: box.top, width: box.width, height: box.height }],
          final: true,
        })
      }
      continue
    }
    // 内嵌可见内容（代码块 / 媒体）：跨块选区里与块选区同口径，量**内容区整块**。
    //
    // 不能交给下面的 Range 路径：CodeMirror 的正文是可选中文本，`firstTextNode` 能命中
    // `.cm-line`，于是高亮只染卡片里那几行代码 —— 卡片上下留白、header 处各留一段缺口，
    // 横向也按行盒收窄，与 Ctrl+A×2 全选时的整块色带对不上（2026-11-30 用户截图）。
    // 图片块除外：它的选中态由 ImageRender 自身描边表达，不铺色带。
    //
    // 仅限**跨块**（端点在两个不同块）：同块内选代码里的某段文字时仍走 Range，
    // 否则整块染色会把「只选中了 6 个字符」显示成整块选中。
    if (crossBlock && !isImageBlock(root) && hasEmbeddedContent(root)) {
      const contentBox = root.getBoundingClientRect()
      if (contentBox.width > 0 && contentBox.height > 0) {
        perBlock.push({
          root,
          rects: [{
            left: contentBox.left,
            top: contentBox.top,
            width: contentBox.width,
            height: contentBox.height,
          }],
          final: true,
        })
      }
      continue
    }

    const first = firstTextNode(root)
    const last = lastTextNode(root)
    if (!first || !last) {
      // 无文本节点的块：操作侧照样整块带走（删除整删、复制留空行），视觉必须跟上。
      // - 分割线：铺整块色带（与点击选中时的块选区同观感）
      // - 图片块：选中态由 ImageRender 自身描边表达，不铺色带
      // - 其余（内嵌可见内容）已在上面按「内容区整块」处理过，走不到这里
      // - 空白块：行首窄条带（左缘对齐文字行带）
      // 这些矩形都是**终态**，不参与行带归一化：否则全局行带高度（图片块可达数百 px）
      // 会把窄条带撑成整块高，表现为「选区上方凭空多出一条竖直色带」。
      // 行盒高度为 0 说明该块不可见（折叠子树被 display:none），此时不补矩形
      // （画出来反而凭空高亮一块看不见的区域）。
      const box = root.getBoundingClientRect()
      if (box.width > 0 && box.height > 0) {
        if (isDividerBlock(root)) {
          // 块选区量的是 `.block` 盒（含 bullet 槽位），这里同源，避免与点击选中差一条边
          const blockBox = el.getBoundingClientRect()
          const b = blockBox.width > 0 && blockBox.height > 0 ? blockBox : box
          perBlock.push({
            root,
            rects: [{ left: b.left, top: b.top, width: b.width, height: b.height }],
            final: true,
          })
        } else if (!isImageBlock(root)) {
          perBlock.push({
            root,
            rects: [{
              left: textBandLeft(root, box.left),
              top: box.top,
              width: EMPTY_LINE_BAND_WIDTH,
              height: box.height,
            }],
            final: true,
          })
        }
      }
      continue
    }

    // 端点侧用真实拖拽端点，其余侧夹到该块的首/末文本节点。端点块本身无文本节点时
    // 不提供 Range 端点（上面已给它补过行盒色带），改由相邻文本块的边界兜底。
    const from = blockId === start.blockId ? collapsedRangeAtBlockOffset(blockId, start.offset, scope) : null
    const to = blockId === end.blockId ? collapsedRangeAtBlockOffset(blockId, end.offset, scope) : null

    const range = document.createRange()
    range.setStart(from ? from.startContainer : first, from ? from.startOffset : 0)
    range.setEnd(to ? to.startContainer : last, to ? to.startOffset : last.length)

    // jsdom 没有 Range.getClientRects（未处理 rejection 噪音源）；真浏览器恒有。
    let rects: SelectionRect[] = []
    try {
      rects = Array.from(range.getClientRects())
        .filter((r) => r.width > 0 && r.height > 0)
        .map((r) => ({ left: r.left, top: r.top, width: r.width, height: r.height }))
    } catch {
      // 保持空数组
    }
    if (rects.length > 0) perBlock.push({ root, rects })
  }

  // 行带高度：同块内各行共用一套行盒（同一字体/行高），取块内最高矩形即可；块内容
  // 全是 chip（无 chip 外文字）时本块矩形全是矮内联盒，借整条选区的行带兜底，
  // 否则纯 chip 块的高亮会比相邻文字行矮一截。
  // 只统计 Range 派生的行矩形：整块色带（图片/表格）高度是块高，混进来会把行带撑爆。
  const globalBand = Math.max(0, ...perBlock.filter(b => !b.final).flatMap((b) => b.rects.map((r) => r.height)))

  const out: SelectionRect[] = []
  for (const { root, rects, final } of perBlock) {
    if (final) {
      out.push(...rects)
      continue
    }
    const blockBand = Math.max(...rects.map((r) => r.height))
    const bandHeight = hasTextOutsideUnits(root) ? blockBand : Math.max(blockBand, globalBand)
    out.push(...normalizeLineRects(rects, bandHeight))
  }
  // 这里保持「逐行一个矩形」的契约（工具条定位、单测都按它断言）；压成单层是
  // **绘制**环节的事，见 mergeSelectionRects。
  return out
}

/** `first`→`last` 两文本节点之间的行矩形；引擎不支持 `Range.getClientRects`（jsdom）时返回空 */
function lineRectsBetween(first: Text, last: Text): RawRect[] {
  const range = document.createRange()
  range.setStart(first, 0)
  range.setEnd(last, last.length)
  try {
    return Array.from(range.getClientRects())
      .filter((r) => r.width > 0 && r.height > 0)
      .map((r) => ({ left: r.left, top: r.top, width: r.width, height: r.height }))
  } catch {
    return []
  }
}

/**
 * 没有文字行盒的块（空白段落）的兜底行带：高度取内容区的行高、竖直居中。
 *
 * 直接量内容区整盒会得到比文字行带高 4px 的带（28 vs 24）：同一页里「空白块」与
 * 「有字块」交替出现时，块与块之间的色带间隙就忽大忽小（2px / 4px）。按行高居中取带后，
 * 空白块与有字块的带同高同位置，间隙一致（用户口径：这些 block 之间的间隙要一样大）。
 */
function centeredLineBand(root: HTMLElement, box: DOMRect): SelectionRect[] {
  if (!(box.width > 0) || !(box.height > 0)) return []
  // 取正文容器的行高：不能只看 `firstElementChild` —— 高亮块的第一个孩子是语义图标按钮
  // （`.callout-tone-btn`，`line-height: normal`），会量不出行高退回整盒。
  const textHost = root.querySelector<HTMLElement>('.block-text')
  const host = textHost ?? (root.firstElementChild instanceof HTMLElement ? root.firstElementChild : root)
  const lineHeight = parseFloat(getComputedStyle(host).lineHeight)
  // 行高量不出（jsdom 返回空 / `normal`）或比内容区还高：退回内容区整盒
  if (!(lineHeight > 0) || lineHeight >= box.height) {
    return [{ left: box.left, top: box.top, width: box.width, height: box.height }]
  }
  const height = Math.round(lineHeight)
  return [{ left: box.left, top: box.top + (box.height - height) / 2, width: box.width, height }]
}

/**
 * 块选区的色带矩形（ADR-0065 D3）：与文本选区**同一种行带口径** —— 只覆盖文字行盒，
 * 不铺满整块高度。
 *
 * 旧实现量 `.block` 外框（含子树全高、行间留白、字段带），Ctrl+A×2 时整页被一大片实心色
 * 填满，「和拖拽出来的选区完全是两样东西」（用户口径：贴文字行的细色带）。改为逐行量，
 * 高度就与 `.text-selection-rect` 一致。
 *
 * 非文字块的兜底与 `selectionClientRects` 同源，保证两套选区观感不打架：
 * - 图片块：不铺色带（选中态由 ImageRender 自身描边表达）
 * - 表格 / 代码块等内嵌可见内容：内容区整块（内容本身占满行宽，逐行切没有意义）
 * - 分割线：渲染盒 `.divider-render`（24px，竖直居中）—— 没有文字行盒，用它顶替，
 *   高度与文字行带一致；量不到时回退块盒
 * - 空白块 / 量不出行盒：内容区里居中一条行带（见 `centeredLineBand`）
 *
 * 返回的是**墨迹**矩形（左缘 = 行内文字起点）；横向一律铺满本块正文列
 * （`.block-content` 的左右缘，由 BlockList 负责）—— 按墨迹取会让有字块与空白块的
 * 色带左缘差 4px（`.block-text` 的内边距）。
 */
export function blockInkRects(blockEl: HTMLElement): SelectionRect[] {
  const root = contentRoot(blockEl)
  if (isImageBlock(root)) return []
  const box = root.getBoundingClientRect()
  const boxRect = (r: { left: number; top: number; width: number; height: number }): SelectionRect[] =>
    r.width > 0 && r.height > 0 ? [{ left: r.left, top: r.top, width: r.width, height: r.height }] : []

  // 表格的 .block-content 还包含 .table-block 的上下 padding；块选区只染表格描边内盒，
  // 避免 Ctrl+A 选中 table block 或整页全选时色块越过描边、与普通块高度口径不一致。
  // 仅认表格块自身（.table-block 内）的 .table-scroll：查询块内嵌 TableView 也有
  // .table-scroll，但被 .query-block（max-height + overflow:hidden）视觉裁剪，它的
  // getBoundingClientRect 是**裁剪前的全高布局盒**——拿它铺色带会越过卡片底部、把整页
  // 拉出超长空白（2026-12-02 用户报告）。查询块落回下方 hasEmbeddedContent 分支，
  // 量内容区整块（卡片盒本身就是裁剪后的真实占位）。
  const tableScroll = blockEl.querySelector<HTMLElement>('.table-scroll')
  if (tableScroll && tableScroll.closest('.table-block')) return boxRect(tableScroll.getBoundingClientRect())

  if (isAtomicTextBlock(blockEl) || hasEmbeddedContent(root)) return boxRect(box)
  if (isDividerBlock(root)) {
    // 分割线没有文字行盒，量它的渲染盒（`.divider-render`：24px，竖直居中于块内）——
    // 高度与文字行带一致，Ctrl+A×2 时不会在整片细色带里插进一条两倍高的宽带。
    const ink = root.querySelector<HTMLElement>('.divider-render')
    const inkBox = ink?.getBoundingClientRect()
    if (inkBox && inkBox.width > 0 && inkBox.height > 0) return boxRect(inkBox)
    const blockBox = blockEl.getBoundingClientRect()
    return boxRect(blockBox.width > 0 && blockBox.height > 0 ? blockBox : box)
  }

  const first = firstTextNode(root)
  const last = lastTextNode(root)
  const lineRects = first && last ? lineRectsBetween(first, last) : []
  if (lineRects.length === 0) return centeredLineBand(root, box)
  // 行带高度取本块最高行矩形（同一字体/行高，逐行等高）；chip 内层盒偏矮由 normalize 补齐
  return normalizeLineRects(lineRects, Math.max(...lineRects.map((r) => r.height)))
}
