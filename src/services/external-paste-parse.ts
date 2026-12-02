/**
 * 外部粘贴解析器（ADR-0026 D2–D6）
 *
 * 把外部剪贴板内容（text/html 或 text/plain）解析为 BlockClipPayload 森林，
 * 供 BlockList 粘贴控制器在 block 级上下文下拆分为多个 block。
 *
 * 行为契约：
 * - 源优先级：text/html > text/plain（D2）
 * - HTML 用原生 DOMParser 解析；只提取文本，绝不输出 HTML/属性（D3/D10：
 *   script/style 等标签整枝丢弃，事件属性与危险协议无从进入 content）
 * - 元素映射（D4）：p/div/游离文本→bullet；li→bullet（嵌套列表进 children）；
 *   h1–h6→`#`×N+空格 前缀；pre/code→code；blockquote 退化展平；img 忽略
 * - 嵌套（D5）：仅列表嵌套保留，其余容器展平
 * - 纯文本（D6）：按 \n 拆分、trim、跳过空行
 * - properties 恒为 null（外部无 Property 表数据）
 *
 * ADR-0061 追加：表格不再展平为逐格 bullet。HTML `<table>`、GFM 管道表格、
 * TSV 三种来源都转成 `table` 块载荷（见 table-paste-parse）。
 */
import type { BlockClipboardOp, BlockClipPayload } from '../types/block'
import { isDividerShortcut } from '../utils/divider'
import { COMIND_BLOCK_MIME, deserializeClipboardPayload, readInternalPayloadJson } from './block-clipboard'
import { parseGfmTable, parseHtmlTableData, parseTsvTable, tablePayload } from './table-paste-parse'

// 内部剪贴板格式 MIME 的唯一来源在 block-clipboard（ADR-0025 D5）；此处转发供既有导入方使用
export { COMIND_BLOCK_MIME }

function bullet(content: string, children: BlockClipPayload[] = []): BlockClipPayload {
  return { content, type: 'text', format: null, properties: null, children }
}

/** 分割线块载荷：content 恒为空、无子块、不携带任何样式字段 */
function divider(): BlockClipPayload {
  return { content: '', type: 'divider', format: null, properties: null, children: [] }
}

/** 整行就是一个 Markdown 图片：还原为 image 块（跨块文本选区复制图片后粘回仍是图片） */
const IMAGE_LINE_REGEX = /^!\[[^\]]*\]\([^)]+\)$/

function image(content: string): BlockClipPayload {
  return { content, type: 'image', format: null, properties: null, children: [] }
}

/**
 * 连续分割线合并为一条（需求 6.5：同一位置不允许连续出现两块）。
 * 插入侧还会与既有相邻块去重，这里先收口剪贴板内部的多条。
 */
function collapseDividers(forest: BlockClipPayload[]): BlockClipPayload[] {
  const out: BlockClipPayload[] = []
  for (const node of forest) {
    if (node.type === 'divider' && out[out.length - 1]?.type === 'divider') continue
    out.push(node)
  }
  return out
}

// ── 纯文本路径（D6） ──────────────────────────────────────────────

/**
 * text/plain：先试 TSV 整段成表，再逐行扫描 GFM 表格段，其余行拆 bullet。
 * 段边界规则见 table-paste-parse（ADR-0061 D6）。
 */
function parsePlainText(text: string): BlockClipPayload[] {
  const tsv = parseTsvTable(text)
  if (tsv) return [tablePayload(tsv)]

  const lines = text.split('\n')
  const out: BlockClipPayload[] = []
  let index = 0
  while (index < lines.length) {
    const gfm = parseGfmTable(lines, index)
    if (gfm) {
      out.push(tablePayload(gfm.data))
      index += gfm.consumed
      continue
    }
    const line = lines[index]!.trim()
    // 单独一行的三个短横线 → 分割线（本仓标题只认 `#` 前缀，不存在 setext 歧义）
    if (isDividerShortcut(line)) out.push(divider())
    else if (IMAGE_LINE_REGEX.test(line)) out.push(image(line))
    else if (line) out.push(bullet(line))
    index++
  }
  return out
}

// ── HTML 路径（D3/D4/D5） ─────────────────────────────────────────

/** 整枝丢弃的标签（内容也不保留） */
const SKIP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'META', 'LINK', 'TITLE', 'HEAD', 'NOSCRIPT', 'TEMPLATE',
  'IFRAME', 'OBJECT', 'SVG',
])

const LIST_TAGS = new Set(['UL', 'OL'])

/**
 * 块级容器选择器：命中则展平其子节点（D5：非列表嵌套不保留层级）。
 * `table`/`tr` 仍在这里 —— 布局表格（有效列数 < 2）要走展平，
 * 真表格在 mapElement 的 TABLE 分支就已转成 table 载荷，到不了这层。
 */
const BLOCK_LEVEL_SELECTOR = [
  'p', 'div', 'section', 'article', 'header', 'footer', 'main', 'nav', 'aside',
  'ul', 'ol', 'table', 'tr', 'blockquote', 'figure', 'dl', 'form',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre',
].join(',')

function collapseWs(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

function parseHtmlBlocks(html: string): BlockClipPayload[] {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  return mapChildren(doc.body)
}

function mapChildren(parent: Node): BlockClipPayload[] {
  const out: BlockClipPayload[] = []
  parent.childNodes.forEach(node => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = collapseWs(node.textContent ?? '')
      if (text) out.push(bullet(text))
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      out.push(...mapElement(node as Element))
    }
  })
  return out
}

function mapElement(el: Element): BlockClipPayload[] {
  const tag = el.tagName
  if (SKIP_TAGS.has(tag)) return []
  if (tag === 'IMG') return []  // v1 忽略外部图片（D4）
  if (tag === 'BR') return []
  // <hr> → 分割线块：原线型/颜色/宽度一律丢弃（只保留「这里有一条水平分隔」的语义）
  if (tag === 'HR') return [divider()]

  // 表格（ADR-0061 D2）：有效列数 ≥2 → table 块载荷；
  // 否则视为布局容器（网页排版表格普遍单列），沿用旧展平
  if (tag === 'TABLE') {
    const data = parseHtmlTableData(el)
    return data ? [tablePayload(data)] : mapChildren(el)
  }

  // 列表：li → bullet，嵌套列表进 children（D5）
  if (LIST_TAGS.has(tag)) return mapList(el)

  // 标题：`#`×N + 空格 前缀（与 parseHeading / ParagraphStylePreviewExtension 同一套语法）
  const heading = /^H([1-6])$/.exec(tag)
  if (heading) {
    const text = collapseWs(el.textContent ?? '')
    return text ? [bullet('#'.repeat(Number(heading[1])) + ' ' + text)] : []
  }

  // 代码块：保留内部换行
  if (tag === 'PRE' || tag === 'CODE') {
    const text = (el.textContent ?? '').replace(/\n+$/, '')
    return text.trim()
      ? [{ content: text, type: 'code', format: null, properties: null, children: [] }]
      : []
  }

  // 容器（p/div/blockquote/未知标签等）：
  // 含块级后代 → 展平为同级 sibling；纯行内内容 → 一个 bullet（<br> 视为换行拆行）
  if (el.querySelector(BLOCK_LEVEL_SELECTOR)) {
    return mapChildren(el)
  }
  return inlineBullets(el)
}

/** 行内内容收集：文本节点折叠空白（源码换行视为空格），仅 <br> 产生换行 */
function inlineText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.textContent ?? '').replace(/\s+/g, ' ')
  }
  if (node.nodeType === Node.ELEMENT_NODE) {
    const el = node as Element
    if (el.tagName === 'BR') return '\n'
    if (SKIP_TAGS.has(el.tagName) || el.tagName === 'IMG') return ''
    let s = ''
    el.childNodes.forEach(child => { s += inlineText(child) })
    return s
  }
  return ''
}

function inlineBullets(el: Element): BlockClipPayload[] {
  return inlineText(el)
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .map(line => (isDividerShortcut(line) ? divider() : bullet(line)))
}

/** <ul>/<ol> → bullet 森林；li 的嵌套列表进入 children */
function mapList(list: Element): BlockClipPayload[] {
  const out: BlockClipPayload[] = []
  for (const child of Array.from(list.children)) {
    if (child.tagName === 'LI') {
      out.push(...mapListItem(child))
    } else if (LIST_TAGS.has(child.tagName)) {
      // 异常嵌套（列表直接套列表）→ 递归展平
      out.push(...mapList(child))
    }
  }
  return out
}

function mapListItem(li: Element): BlockClipPayload[] {
  const textParts: string[] = []
  const childPayloads: BlockClipPayload[] = []

  li.childNodes.forEach(node => {
    if (node.nodeType === Node.ELEMENT_NODE && LIST_TAGS.has((node as Element).tagName)) {
      childPayloads.push(...mapList(node as Element))
    } else {
      textParts.push(inlineText(node))
    }
  })

  const content = collapseWs(textParts.join(''))
  if (content) {
    return [bullet(content, childPayloads)]
  }
  // 空 li 带子列表：子列表提升为同级
  return childPayloads
}

// ── 粘贴分发决策（ADR-0025 D13 + ADR-0026 D8 的纯函数部分） ──────

/**
 * 解析剪贴板数据为「待粘贴载荷」：
 * 1. 命中内部 MIME（application/x-comind-block）→ 委托 block-clipboard 反序列化，
 *    连意图标记 `op` 一起带出（`'cut'` 才允许粘贴成搬移）；
 * 2. 否则按外部规则（html 优先）解析 —— 外部内容一律 `'copy'`；
 * 3. 无可解析内容 → null。
 */
export function resolveClipboardPayload(
  getData: (mime: string) => string,
  /** 已从异步 `navigator.clipboard.read()` 取到的内部载荷（real paste 事件拿不到自定义格式时由调用方预取） */
  prefetchedInternalJson?: string,
): { blocks: BlockClipPayload[]; op: BlockClipboardOp; fromPageId: string | null } | null {
  // 内部格式的类型名有两种（`web ` 前缀 = 实际落盘名，裸 MIME = 旧载荷/其他环境）→ 统一在
  // block-clipboard 里收口，这里不关心用哪一个。
  const internal = deserializeClipboardPayload(
    prefetchedInternalJson || readInternalPayloadJson(getData),
  )
  if (internal) {
    return { blocks: internal.blocks, op: internal.op ?? 'copy', fromPageId: internal.fromPageId ?? null }
  }
  const forest = parseExternalPaste({
    html: getData('text/html'),
    plain: getData('text/plain'),
  })
  return forest.length > 0 ? { blocks: forest, op: 'copy', fromPageId: null } : null
}

/**
 * 解析剪贴板数据为待粘贴森林（丢掉意图标记）。
 * 需要知道「这次是剪切还是复制」的调用方改用 `resolveClipboardPayload`。
 */
export function resolveClipboardForest(
  getData: (mime: string) => string
): BlockClipPayload[] | null {
  return resolveClipboardPayload(getData)?.blocks ?? null
}

/** 入口：外部剪贴板 → block 载荷森林（html 优先于 plain，D2） */
export function parseExternalPaste(input: {
  html?: string | null
  plain?: string | null
}): BlockClipPayload[] {
  if (input.html && input.html.trim()) return collapseDividers(parseHtmlBlocks(input.html))
  if (input.plain) return collapseDividers(parsePlainText(input.plain))
  return []
}
