/**
 * 剪贴板引用载荷（v3）的读写口径：只记 block id + 顺序。
 *
 * 为什么引用要藏在 text/html 注释里，而不是自定义 MIME：
 * 真实键盘 `Ctrl+V` 时 WebView2/Chromium **不把自定义格式放进 paste 事件的 DataTransfer**
 * （实测 types 只有 `text/plain` + `text/html`，两种 MIME 名 getData 都是空串），它只对同源
 * 异步 `navigator.clipboard.read()` 可见。而 text/html 一定会送到事件里 —— 于是把 id 列表
 * 塞进一个 HTML 注释，粘贴侧**同步**就能判定「这是不是本应用复制的内容、指向哪些块」，
 * 连异步读剪贴板都不需要。
 *
 * 注释能穿过 Chromium 的 HTML 序列化（实测 `<!--StartFragment-->` 同样存活）。
 * 外部应用粘到的 HTML 里带这行注释，对用户不可见、对渲染无影响。
 *
 * 边界：只做「序列化/解析/校验」，不碰库。按 id 取块在 block store（`resolveClipRefs`）。
 */
import type { BlockClipboardPayload,BlockClipPayload, BlockClipRefPayload } from '../types/block'
import {
  payloadToHtml,
  payloadToPlainText,
  readInternalPayloadJson,
  writeClipboardEntries,
} from './block-clipboard'

/** 注释前缀（版本号在里，便于将来改形状而不误读旧载荷） */
export const COMIND_REF_COMMENT_PREFIX = 'comind-clipboard:v3:'

const REF_COMMENT_RE = /<!--comind-clipboard:v3:(\{[\s\S]*?\})-->/

/** 引用载荷 → text/html 里的那行注释（贴在最前面，解析先命中它） */
export function refsToComment(refs: BlockClipRefPayload): string {
  return `<!--${COMIND_REF_COMMENT_PREFIX}${JSON.stringify(refs)}-->`
}

/** 内联节点形状校验：混合载荷里夹在整块引用之间的文本片段（无 id、粘回即新建） */
function isInlineClipNode(value: unknown): value is BlockClipPayload {
  if (!value || typeof value !== 'object') return false
  const v = value as Partial<BlockClipPayload>
  return typeof v.content === 'string' && typeof v.type === 'string' && Array.isArray(v.children)
}

/** 结构校验：形状不对一律当没有（粘贴回落外部解析，绝不半信半疑地取半份块） */
export function isBlockRefPayload(value: unknown): value is BlockClipRefPayload {
  if (!value || typeof value !== 'object') return false
  const v = value as Partial<BlockClipRefPayload>
  if (v.items !== undefined) {
    if (!Array.isArray(v.items) || !v.items.every(item => typeof item === 'string' ? item.length > 0 : isInlineClipNode(item))) {
      return false
    }
  }
  return v.version === 3
    && v.kind === 'block-refs'
    && (v.op === 'copy' || v.op === 'cut')
    && (v.fromPageId === null || typeof v.fromPageId === 'string')
    && Array.isArray(v.ids)
    && v.ids.every(id => typeof id === 'string' && id.length > 0)
}

/** JSON → 引用载荷；不合法返回 null */
export function parseRefsJson(json: string): BlockClipRefPayload | null {
  if (!json) return null
  try {
    const parsed: unknown = JSON.parse(json)
    return isBlockRefPayload(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** text/html → 引用载荷（外部 HTML 不会带这行注释，天然不命中） */
export function parseRefsFromHtml(html: string): BlockClipRefPayload | null {
  if (!html || !html.includes(COMIND_REF_COMMENT_PREFIX)) return null
  const matched = REF_COMMENT_RE.exec(html)
  return matched ? parseRefsJson(matched[1] ?? '') : null
}

/**
 * 从剪贴板取引用载荷：自定义 MIME（异步 `read()` 拿到的场景）优先，其次 text/html 注释
 * （真实键盘粘贴的唯一通路）。
 */
export function readClipboardRefs(getData: (mime: string) => string): BlockClipRefPayload | null {
  return parseRefsJson(readInternalPayloadJson(getData))
    ?? parseRefsFromHtml(getData('text/html'))
}

/**
 * 载荷森林 → 前序 id 列表（根在前、其子随后）：这就是 v3 的 `ids`。
 *
 * 前序而不是「只记根」：粘贴侧要按 `parentId` 重建层级，父不在列表里时子块就是根
 * （跨块选区可以只选中间几个子块，那时它们的父并不在选区里）。
 */
export function collectPayloadIds(forest: BlockClipPayload[]): string[] {
  const ids: string[] = []
  const walk = (nodes: BlockClipPayload[]): void => {
    for (const node of nodes) {
      if (node.id) ids.push(node.id)
      walk(node.children)
    }
  }
  walk(forest)
  return ids
}

/** 引用载荷的剪贴板 MIME 载荷（与 v2 同一个 MIME，靠 `kind` 区分形状） */
export function refsMimeJson(refs: BlockClipRefPayload): string {
  return JSON.stringify(refs)
}

/**
 * 落盘引用载荷。
 *
 * MIME 里放引用 JSON（同源异步 `read()` 能读到）；text/html 首行放同一份 JSON 的注释，
 * 这是真实键盘粘贴唯一能同步拿到 id 的通道；text/plain / text/html 的正文仍按复制那一刻
 * 的森林渲染 —— 外部应用照旧粘到可读文本（ADR-0025 D5 契约）。
 */
export async function writeClipboardRefs(
  refs: BlockClipRefPayload,
  forest: BlockClipPayload[],
): Promise<void> {
  const asBlocks: BlockClipboardPayload = { version: 2, kind: 'blocks', blocks: forest }
  await writeClipboardEntries(
    refsMimeJson(refs),
    payloadToPlainText(asBlocks),
    refsToComment(refs) + payloadToHtml(asBlocks),
  )
}
