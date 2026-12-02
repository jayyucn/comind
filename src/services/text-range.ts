import type { Block, BlockClipPayload } from '../types/block'
import { buildInlineLinkLiteral } from '../utils/inline-link'
import type { InlineMarkRange } from '../utils/inline-marks'
import { normalizeInlineMarks, readInlineMarks, shiftInlineMarks, sliceInlineMarks, writeInlineMarks } from '../utils/inline-marks'
import { renderedOffsetToEncodedOffset } from './render-text'
import { cellRangeHasContent } from './table-cell-range'
import { readTableData, serializeTableTsv } from './table-model'

/**
 * 文本选区纯计算模块（ADR-0035 D3/D5 的无 DOM 地基）。
 *
 * 给定一页的扁平 Block 列表 + 一个跨块文本范围，产出文档序归一化后的
 * 选区与要复制的文本。纯函数：无 store、无 DOM、无副作用，供后续
 * "内容区拖拽 = 连续文本选择"（#60）直接调用。
 */

/** 文本选区端点：blockId + 该 block 原文（encoded）的 UTF-16 码元偏移 */
export interface BlockOffset {
  blockId: string
  offset: number
}

/** 跨块文本范围：由锚点与焦点两个端点界定，保留方向性 */
export interface TextRange {
  anchor: BlockOffset
  head: BlockOffset
}

/**
 * 渲染文本坐标下的一个「内联原子单元」区间 [start, end)（UTF-16 码元）。
 * 单元的视觉边界由渲染层决定（`.block-tag` / `.date-ref` / `.block-link` 等），
 * 由 `selection-geometry.atomicUnitSpans` 从实时 DOM 量出。
 */
export interface RenderedUnitSpan {
  start: number
  end: number
}

/** 文档序归一化后的文本范围 */
export interface NormalizedTextRange {
  /** 文档序靠前的端点 */
  start: BlockOffset
  /** 文档序靠后的端点 */
  end: BlockOffset
  /** 文档序上严格介于 start 与 end 之间的整块 id（首尾本身除外） */
  middleBlockIds: string[]
}

/**
 * 计算 blocks 的文档序（预序 DFS）id 序列。
 *
 * 根 = `parentId` 为 null 或 `parentId` 不在本列表中的 block——兼容
 * "根块在列表中"（根块 parentId=null）与"根块已过滤"（顶层块的 parentId
 * 指向不在此列表的根块）两种调用方式，与渲染树一致。
 */
function documentOrderIds(blocks: Block[]): string[] {
  const ids = new Set(blocks.map(b => b.id))
  const byParent = new Map<string, Block[]>()
  const roots: Block[] = []

  for (const b of blocks) {
    if (b.parentId === null || !ids.has(b.parentId)) {
      roots.push(b)
    } else {
      const list = byParent.get(b.parentId) ?? []
      list.push(b)
      byParent.set(b.parentId, list)
    }
  }

  roots.sort((a, b) => a.pos - b.pos)
  for (const list of byParent.values()) {
    list.sort((a, b) => a.pos - b.pos)
  }

  const out: string[] = []
  const walk = (id: string): void => {
    out.push(id)
    for (const c of byParent.get(id) ?? []) walk(c.id)
  }
  for (const r of roots) walk(r.id)
  return out
}

/** 按文档序把 anchor/head 归一化为 start/end，并给出中间整块 id */
export function normalizeTextRange(blocks: Block[], range: TextRange): NormalizedTextRange {
  const order = documentOrderIds(blocks)
  const index = new Map(order.map((id, i) => [id, i]))

  const anchorIdx = index.get(range.anchor.blockId)
  const headIdx = index.get(range.head.blockId)

  if (anchorIdx === undefined || headIdx === undefined) {
    // 端点不在给定 blocks 中：调用方负责保证端点有效，此处返回退化结果
    return { start: range.anchor, end: range.head, middleBlockIds: [] }
  }

  let start: BlockOffset
  let end: BlockOffset
  if (anchorIdx < headIdx) {
    start = range.anchor
    end = range.head
  } else if (anchorIdx > headIdx) {
    start = range.head
    end = range.anchor
  } else {
    // 同一 block：按 offset 归一化，保证 start.offset <= end.offset
    if (range.anchor.offset <= range.head.offset) {
      start = range.anchor
      end = range.head
    } else {
      start = range.head
      end = range.anchor
    }
  }

  const lo = Math.min(anchorIdx, headIdx)
  const hi = Math.max(anchorIdx, headIdx)
  const middleBlockIds = order.slice(lo + 1, hi)

  return { start, end, middleBlockIds }
}

/**
 * 文本选区是否触及指定类型的块（首尾或中间任一块）。
 *
 * 代码块内是 CodeMirror 纯文本，行内格式（粗斜体/颜色/链接）对它无意义：
 * 选区只要碰到 code 块，通用文本浮条就不该出现。选区本身照常保留
 * （高亮/复制/删除），这里只回答「给不给浮条喂 range」这一个问题。
 */
export function textRangeIncludesBlockType(blocks: Block[], range: TextRange, type: Block['type']): boolean {
  const byId = new Map(blocks.map(b => [b.id, b]))
  const { start, end, middleBlockIds } = normalizeTextRange(blocks, range)
  return [start.blockId, end.blockId, ...middleBlockIds].some(id => byId.get(id)?.type === type)
}

/**
 * 复制文本：首尾按 offset 切片 + 中间整块，块间 '\n' 连接。
 * 非文本块（image/code/heading 等）沿用其 content 的现有表示。
 *
 * 端点 offset 来自界面渲染文本（含隐藏了类型名/target 的内联标记），
 * 而本函数切的是存储原文（encoded）——先经 `renderedOffsetToEncodedOffset`
 * 换算，否则含标记的块上会错位（#93 / ADR-0035 开放问题 #1）。
 *
 * 表格是原子块：内部文本没有可切分的语义（见 selection-geometry 的
 * `ATOMIC_BLOCK_SELECTOR`），一律整表输出 TSV，忽略端点偏移——否则按偏移切
 * `content`（恒为空）会复制出空串。
 */
export function textRangeToText(blocks: Block[], range: TextRange): string {
  const { start, end, middleBlockIds } = normalizeTextRange(blocks, range)
  const byId = new Map(blocks.map(b => [b.id, b]))
  const startBlock = byId.get(start.blockId)
  const endBlock = byId.get(end.blockId)
  if (!startBlock || !endBlock) return ''

  if (start.blockId === end.blockId) {
    // normalizeTextRange 已保证 start.offset <= end.offset，换算保持单调
    return sliceBlockText(startBlock, start.offset, end.offset)
  }

  const parts: string[] = []
  parts.push(sliceBlockText(startBlock, start.offset, null))
  for (const id of middleBlockIds) {
    const b = byId.get(id)
    if (b) parts.push(sliceBlockText(b, null, null))
  }
  parts.push(sliceBlockText(endBlock, null, end.offset))
  return parts.join('\n')
}

/** 整表为空时不产出（避免选到空表却粘出一堆制表符） */
function tableBlockText(block: Block): string {
  const data = readTableData(block.format)
  const range = { row1: 0, col1: 0, row2: data.rows.length - 1, col2: (data.rows[0]?.length ?? 1) - 1 }
  if (!cellRangeHasContent(data, range)) return ''
  return serializeTableTsv(data)
}

/**
 * 文本选区复制计划里的一个粘贴单元（文档序）：
 * - `ref`：整块入选，按 id 引用（粘贴时回库取，与块选区复制同一条通道）；
 * - `inline`：被切过的文本块，内容随载荷走，粘回即新建（无 id）。
 */
export type TextRangeClipUnit =
  | { kind: 'ref'; blockId: string }
  | { kind: 'inline'; node: BlockClipPayload }

export interface TextRangeClipPlan {
  units: TextRangeClipUnit[]
  /** 整块入选的块 id（文档序） */
  wholeBlockIds: string[]
}

/**
 * 规划文本选区的复制单元。只有 `type === 'text'` 的块有「切一半」的语义；其余类型
 * （表格 / 代码块 / 图片 / 分割线 / 查询块……）整块入选、按 id 引用，端点偏移对它们没有意义。
 *
 * 文本块沿用纯文本复制的口径：首块取尾段、中间块取整块、末块取首段，**不保留层级**
 * （子块各成一个单元，与 `textRangeToText` 的逐行输出一致）；空白片段不产出
 * （与外部纯文本解析「跳过空行」一致）。
 */
export function planTextRangeClip(blocks: Block[], range: TextRange): TextRangeClipPlan {
  const { start, end, middleBlockIds } = normalizeTextRange(blocks, range)
  const byId = new Map(blocks.map(b => [b.id, b]))
  const startBlock = byId.get(start.blockId)
  const endBlock = byId.get(end.blockId)
  const units: TextRangeClipUnit[] = []
  if (!startBlock || !endBlock) return { units, wholeBlockIds: [] }

  const pushBlock = (block: Block, from: number | null, to: number | null): void => {
    if (block.type !== 'text') {
      units.push({ kind: 'ref', blockId: block.id })
      return
    }
    const node = sliceTextBlock(block, from, to)
    if (node) units.push({ kind: 'inline', node })
  }

  if (start.blockId === end.blockId) {
    pushBlock(startBlock, start.offset, end.offset)
  } else {
    pushBlock(startBlock, start.offset, null)
    for (const id of middleBlockIds) {
      const b = byId.get(id)
      if (b) pushBlock(b, null, null)
    }
    pushBlock(endBlock, null, end.offset)
  }
  return {
    units,
    wholeBlockIds: units.flatMap(u => (u.kind === 'ref' ? [u.blockId] : [])),
  }
}

/**
 * 文本块切片 → 内联节点（`from` / `to` 为渲染文本偏移，null 表示取到块边界）。
 * 行内格式（粗体 / 颜色等）随切片保留；块级格式（段落样式等）原样带走。
 * 片段去空白后为空时返回 null（不产出空块）。
 */
function sliceTextBlock(block: Block, from: number | null, to: number | null): BlockClipPayload | null {
  const len = block.content.length
  const lo = Math.min(from === null ? 0 : renderedOffsetToEncodedOffset(block.content, block.renderSegments, from), len)
  const hi = Math.min(to === null ? len : renderedOffsetToEncodedOffset(block.content, block.renderSegments, to), len)
  const content = block.content.slice(lo, hi)
  if (content.trim() === '') return null
  const marks = readInlineMarks(block.format, len)
  return {
    content,
    type: block.type,
    format: writeInlineMarks(block.format, normalizeInlineMarks(sliceInlineMarks(marks, lo, hi), content.length)),
    properties: null,
    children: [],
  }
}

/**
 * 单块取文。`from` / `to` 为渲染文本偏移，null 表示取该侧到块边界。
 * 表格块忽略偏移（原子不可切分），直接给整表；图片/分割线同理——端点落在
 * 这类无文本块上时整块入选（与删除口径一致），偏移没有可切分的语义。
 */
function sliceBlockText(block: Block, from: number | null, to: number | null): string {
  if (block.type === 'table') return tableBlockText(block)
  if (block.type === 'image') return block.content
  if (block.type === 'divider') return '---'
  const lo = from === null ? 0 : renderedOffsetToEncodedOffset(block.content, block.renderSegments, from)
  const hi = to === null
    ? block.content.length
    : renderedOffsetToEncodedOffset(block.content, block.renderSegments, to)
  return block.content.slice(lo, hi)
}

/**
 * 端点若严格落在某个原子单元内部，吸附到该单元的**外侧**边界（扩张方向）。
 *
 * `side` 是端点在整个选区里的角色：起点往左扩（`start`）、终点往右扩（`end`）。
 * 两条都只会**扩大**选区，绝不收缩——原子单元要么整体入选、要么完全不入选。
 */
function snapOutward(
  offset: number,
  units: RenderedUnitSpan[],
  side: 'start' | 'end',
): number {
  for (const u of units) {
    if (offset > u.start && offset < u.end) return side === 'start' ? u.start : u.end
  }
  return offset
}

/**
 * 把文本选区两端吸附出内联原子单元（inline chip / date-ref / wiki link）。
 *
 * 为什么必须有这一层：跨块文本选区的端点是**渲染文本的字符偏移**，
 * 删除时由 `planTextRangeDeletion` 直接按该偏移切 `block.content`——
 * 端点落在 `#任务` 中间就会切出 `#任` 这种半截 chip（真机实证：右→左拖到
 * chip 中间按 Backspace，`vanished: ["务 后面"]`）。ProseMirror 侧的选区
 * 原子化管不到这条路径：拖拽超过 4px 时 BlockList 已 `deactivateBlock()`，
 * 编辑器根本不在场，删除完全由本模块的偏移驱动。
 *
 * 口径与 PM 侧 `createInlineUnitKeyboardPlugin` 的选区闸门一致：
 * **端点永不落在单元内部**，单元整体参与选区。端点不碰单元时原样返回。
 *
 * @param blocks 用于确定两端点的文档序（`normalizeTextRange` 同源）
 * @param range  待吸附的选区（渲染文本坐标）
 * @param unitsOf 取某 block 内全部原子单元区间（渲染文本坐标）
 */
export function snapTextRangeToUnits(
  blocks: Block[],
  range: TextRange,
  unitsOf: (blockId: string) => RenderedUnitSpan[],
): TextRange {
  // 同块（拖拽的绝大多数情形）直接按偏移判序，省掉 normalizeTextRange 对整库
  // 建文档序的 O(n) 开销——本函数在 mousemove 里逐帧调用。
  const sameBlock = range.anchor.blockId === range.head.blockId
  let start: BlockOffset
  let end: BlockOffset
  if (sameBlock) {
    const forward = range.anchor.offset <= range.head.offset
    start = forward ? range.anchor : range.head
    end = forward ? range.head : range.anchor
  } else {
    const normalized = normalizeTextRange(blocks, range)
    start = normalized.start
    end = normalized.end
  }

  // 折叠端点：没有可删内容，吸附会凭空造出选区，保持原样
  if (sameBlock && start.offset === end.offset) return range

  const nextStart = snapOutward(start.offset, unitsOf(start.blockId), 'start')
  const nextEnd = snapOutward(end.offset, unitsOf(end.blockId), 'end')
  if (nextStart === start.offset && nextEnd === end.offset) return range

  // 保持原选区的方向性（anchor/head 角色不因吸附而互换）：
  // shift+click 延伸依赖 anchor 仍是固定端。
  const anchorIsStart =
    range.anchor.blockId === start.blockId && range.anchor.offset === start.offset
  return {
    anchor: { ...range.anchor, offset: anchorIsStart ? nextStart : nextEnd },
    head: { ...range.head, offset: anchorIsStart ? nextEnd : nextStart },
  }
}

/** 单块内区间替换的计划（与删除计划同源：同一套偏移换算 + marks 切片） */
export interface TextRangeReplacement {
  blockId: string
  /** 替换后的块内容（encoded） */
  content: string
  /** 替换后按新长度归一化的行内格式 */
  inlineMarks: InlineMarkRange[]
  /** 替换文本末尾的编码偏移；光标落点（PM position）由调用方 +1 */
  caretOffset: number
}

/**
 * 把单块内的文本选区替换成 `replacement`（选区包裹为 `[[页名]]` 的写回路径）。
 *
 * 与 `planTextRangeDeletion` 共用同一套坐标链：先 `normalizeTextRange` 归一，
 * 再 `renderedOffsetToEncodedOffset` 换成编码偏移（渲染态 vs 存储原文的换算），
 * 最后在 `block.content` 上拼接。
 *
 * 刻意**不复用/不改动**删除计划：删除的裁剪与合并在回归网里钉得很死，替换只需要
 * 「同块 + 纯文本块」这一条最窄的分支。跨块返回 null —— 跨块选区没有单一页名语义。
 *
 * 格式口径（D6）：括号本身不带格式，插入点两侧的 marks 按切片保留、不扩张到
 * 括号上；右侧 marks 按插入长度整体平移。
 */
export function planTextRangeReplacement(
  blocks: Block[],
  range: TextRange,
  replacement: string,
): TextRangeReplacement | null {
  const { start, end } = normalizeTextRange(blocks, range)
  if (start.blockId !== end.blockId) return null

  const block = blocks.find(b => b.id === start.blockId)
  // 只有普通文本块有「部分选中」语义；表格等原子块的 content 不承载正文
  if (!block || block.type !== 'text') return null

  const lo = renderedOffsetToEncodedOffset(block.content, block.renderSegments, start.offset)
  const hi = renderedOffsetToEncodedOffset(block.content, block.renderSegments, end.offset)
  if (hi <= lo) return null

  const content = block.content.slice(0, lo) + replacement + block.content.slice(hi)
  const marks = readInlineMarks(block.format, block.content.length)
  const inlineMarks = normalizeInlineMarks(
    [
      ...sliceInlineMarks(marks, 0, lo),
      ...shiftInlineMarks(
        sliceInlineMarks(marks, hi, block.content.length),
        lo + replacement.length,
      ),
    ],
    content.length,
  )

  return { blockId: block.id, content, inlineMarks, caretOffset: lo + replacement.length }
}

/**
 * 把单块内选区包成外链字面 `[标题](url)`。
 *
 * 与 `planTextRangeReplacement` 的差别只有一处，但必须单独写：后者丢弃被替换区间的
 * marks（删除/覆盖语义下这是对的），而这里选区文字是被**搬进标题位**的 ——
 * 加粗、颜色得跟着走，否则「选中加粗文字加链接」会静默掉格式。
 *
 * 坐标链与替换计划同源（渲染偏移 → 编码偏移），跨块与非 text 块返回 null。
 */
export function planTextRangeLinkWrap(
  blocks: Block[],
  range: TextRange,
  title: string,
  url: string,
): TextRangeReplacement | null {
  const { start, end } = normalizeTextRange(blocks, range)
  if (start.blockId !== end.blockId) return null

  const block = blocks.find(b => b.id === start.blockId)
  if (!block || block.type !== 'text') return null

  const lo = renderedOffsetToEncodedOffset(block.content, block.renderSegments, start.offset)
  const hi = renderedOffsetToEncodedOffset(block.content, block.renderSegments, end.offset)
  if (hi <= lo) return null

  const literal = buildInlineLinkLiteral(title, url)
  const content = block.content.slice(0, lo) + literal + block.content.slice(hi)
  const marks = readInlineMarks(block.format, block.content.length)
  // `[` 占 1 字符：标题位 = lo + 1；`](url)` 之后再接原后半段
  const titleShift = lo + 1
  const tailShift = lo + literal.length
  const inlineMarks = normalizeInlineMarks(
    [
      ...sliceInlineMarks(marks, 0, lo),
      ...shiftInlineMarks(sliceInlineMarks(marks, lo, hi), titleShift),
      ...shiftInlineMarks(sliceInlineMarks(marks, hi, block.content.length), tailShift),
    ],
    content.length,
  )

  return { blockId: block.id, content, inlineMarks, caretOffset: lo + literal.length }
}
