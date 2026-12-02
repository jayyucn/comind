/**
 * Block 剪贴板模块（ADR-0025）
 *
 * 内部剪贴板格式 `application/x-comind-block` 的唯一读写处：
 * 载荷森林序列化、text/plain 渲染、剪贴板落盘（含降级链）、内部 MIME 反序列化。
 *
 * 边界：
 * - 只负责「内部格式」；外部源（text/html、text/plain）解析属 External Paste Parser（ADR-0026）。
 * - 序列化依赖注入 children / properties 解析器 → 纯函数，无需挂载 store 即可单测。
 */
import type { Block, BlockClipboardOp, BlockClipboardPayload,BlockClipPayload } from '../types/block'
import { readTableData, serializeTableTsv } from './table-model'

/** 内部剪贴板格式 MIME（ADR-0025 D5）：唯一来源，其他模块从此转发。 */
export const COMIND_BLOCK_MIME = 'application/x-comind-block'

/**
 * 落盘用的**类型名**（≠ 逻辑 MIME）。
 *
 * Chromium 系（含 Tauri 的 WebView2）在 `navigator.clipboard.write()` 里只接受
 * `text/plain`、`text/html`、`image/*` 与 **`web ` 前缀**的自定义格式；裸 `application/x-comind-block`
 * 会被直接拒成 `NotAllowedError: Type ... not supported on write`，整条结构化载荷随之丢掉，
 * 只剩纯文本兜底 —— 于是 image/code/table/web-link/query 粘回来全塌成文本、空内容的 query 块直接消失。
 * 故落盘一律用带前缀的名字；读取侧两种名字都认（`readInternalPayloadJson`）。
 */
export const COMIND_CLIPBOARD_TYPE = `web ${COMIND_BLOCK_MIME}`

/** 剪贴板类型名 → 逻辑 MIME（`web ` 前缀归一）；不认识的类型返回 null。 */
export function normalizeClipboardTypeName(type: string): string | null {
  const name = type.trim().toLowerCase()
  if (name === COMIND_BLOCK_MIME || name === COMIND_CLIPBOARD_TYPE) return COMIND_BLOCK_MIME
  return null
}

/** 从剪贴板读取内部载荷 JSON：带前缀的名字优先，回退裸名（旧载荷 / 支持裸自定义格式的环境）。 */
export function readInternalPayloadJson(getData: (type: string) => string): string {
  return getData(COMIND_CLIPBOARD_TYPE) || getData(COMIND_BLOCK_MIME) || ''
}

/** 序列化依赖：children（渲染序子树）与 properties（propertyStore 实时缓存优先，回退 on-block 快照） */
export interface BlockClipResolvers {
  resolveChildren: (block: Block) => Block[]
  resolveProperties: (block: Block) => Record<string, { value: string; type: string }> | null
}

/**
 * 块森林 → 顶层载荷。完整子树递归（无视 collapsed，ADR-0025 D8/D10）。
 *
 * `op` 是**意图标记**（D4b）：只有 `'cut'` 才允许粘贴时「搬走同一个块」。
 * 默认 `'copy'` —— 少传一处不会把块搬丢。
 */
export function serializeBlocks(
  roots: Block[],
  resolvers: BlockClipResolvers,
  op: BlockClipboardOp = 'copy',
): BlockClipboardPayload {
  return {
    version: 2,
    kind: 'blocks',
    op,
    fromPageId: resolveFromPageId(roots, op),
    blocks: roots.map(block => serializeNode(block, resolvers)),
  }
}

/**
 * 载荷的源页（仅剪切有意义）：跨页搬移后要把两页的撤销步配成一步，而**剪切已经把块从
 * 内存里摘掉了**，粘贴那一刻再回头找源页必然落空 —— 只能在写载荷时记下。
 * 根块跨页（理论不可达）或多页混杂 → null（调用方退回「两页各撤一步」）。
 */
function resolveFromPageId(roots: Block[], op: BlockClipboardOp): string | null {
  if (op !== 'cut' || roots.length === 0) return null
  const pageIds = new Set(roots.map(root => root.pageId))
  return pageIds.size === 1 ? [...pageIds][0] : null
}

function serializeNode(block: Block, resolvers: BlockClipResolvers): BlockClipPayload {
  return {
    id: block.id,
    content: block.content,
    type: block.type,
    format: block.format ? { ...block.format } : null,
    properties: resolvers.resolveProperties(block),
    children: resolvers.resolveChildren(block).map(child => serializeNode(child, resolvers)),
  }
}

/** text/plain 兜底：按深度 2 空格缩进的可读文本（外部 App 粘贴可用）。 */
export function payloadToPlainText(payload: BlockClipboardPayload): string {
  const parts: string[] = []
  const walk = (nodes: BlockClipPayload[], depth: number): void => {
    for (const node of nodes) {
      if (node.type === 'table') {
        // 表格块复制到外部 → TSV（保留尺寸与表头结构）
        parts.push('  '.repeat(depth) + serializeTableTsv(readTableData(node.format)))
        continue
      }
      // 分割线没有正文：落剪贴板的可读形式就是 Markdown 的三个短横线
      parts.push('  '.repeat(depth) + (node.type === 'divider' ? '---' : node.content))
      walk(node.children, depth + 1)
    }
  }
  walk(payload.blocks, 0)
  return parts.join('\n')
}

/** HTML 转义（外部粘贴面只输出文本与 hr，绝不输出源格式） */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * text/html 兜底（编辑器 → 富文本）：分割线序列化为 `<hr role="separator">`，
 * 其余块按段落输出纯文本。外部应用（Word / 飞书 / 浏览器）都能识别 hr 的水平分隔语义。
 */
export function payloadToHtml(payload: BlockClipboardPayload): string {
  const walk = (nodes: BlockClipPayload[]): string =>
    nodes.map((node) => {
      if (node.type === 'divider') return '<hr role="separator">'
      if (node.type === 'table') {
        return `<pre>${escapeHtml(serializeTableTsv(readTableData(node.format)))}</pre>`
      }
      const text = escapeHtml(node.content).replace(/\n/g, '<br>')
      return `<p>${text}</p>${walk(node.children)}`
    }).join('\n')
  return walk(payload.blocks)
}

/**
 * text/html 里的内部标记。
 *
 * 存在的理由是实测出来的：真实键盘 Ctrl+V 时，WebView2/Chromium **不会**把
 * `web ` 前缀的自定义格式放进 paste 事件的 `clipboardData`（types 实测只有
 * `text/plain` + `text/html`，两种名字 `getData` 都返回空串）。自定义格式只对同源
 * 异步 `navigator.clipboard.read()` 可见。
 *
 * 于是「这次粘贴的是本应用复制的内容吗」无法用 MIME 判断，只能靠 text/html 里这个
 * 注释（注释能穿过 Chromium 的 HTML 序列化，实测 `<!--StartFragment-->` 同样存活）。
 * 命中标记 → 同步 preventDefault，再从 `readOsClipboardInternalJson()` 取结构化载荷。
 */
export const COMIND_HTML_MARKER = '<!--comind-clipboard:v2-->'

/** 事件里的 text/html 是否带内部标记（= 本次粘贴源自本应用复制）。 */
export function hasInternalClipboardHint(html: string): boolean {
  return html.includes(COMIND_HTML_MARKER)
}

/**
 * 异步读内部载荷：real paste 事件拿不到自定义格式时唯一通路。
 * 权限被拒 / 窗口未聚焦 / 无 read API → 返回空串（调用方退回外部内容解析，不静默丢粘贴）。
 */
export async function readOsClipboardInternalJson(): Promise<string> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.read) return ''
  try {
    const items = await navigator.clipboard.read()
    for (const item of items) {
      for (const type of item.types) {
        if (!normalizeClipboardTypeName(type)) continue
        return await (await item.getType(type)).text()
      }
    }
  } catch {
    // 无权限 / 非焦点：按「剪贴板里没有内部载荷」处理
  }
  return ''
}

/** execCommand 兜底（Tauri / 无剪贴板权限环境）：每个落盘路径的最后一级；返回是否成功 */
function copyViaExecCommand(text: string): boolean {
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  const ok = document.execCommand('copy')
  document.body.removeChild(textarea)
  return ok
}

/**
 * 落盘一条剪贴板条目：自定义 MIME（JSON）+ `text/plain` + `text/html`，失败逐级降级。
 *
 * 三个载荷由调用方给全 —— v2（整棵子树）与 v3（id 引用）共用这条降级链，
 * 差别只在 JSON 形状与 HTML 里那行注释。
 */
export async function writeClipboardEntries(json: string, text: string, html: string): Promise<boolean> {
  // 类型名按「带 web 前缀 → 裸 MIME」依次尝试：前者是 Chromium 唯一接受的自定义格式写入口径，
  // 后者留给不认 `web ` 前缀的实现。两次都失败才退到纯文本。
  for (const type of [COMIND_CLIPBOARD_TYPE, COMIND_BLOCK_MIME]) {
    try {
      const item = new ClipboardItem({
        [type]: new Blob([json], { type: COMIND_BLOCK_MIME }),
        'text/plain': new Blob([text], { type: 'text/plain' }),
        'text/html': new Blob([html], { type: 'text/html' }),
      })
      await navigator.clipboard.write([item])
      return true
    } catch {
      // 该类名不被接受 → 试下一个
    }
  }
  // 降级 1：仅纯文本（内部粘贴不可用，外部可读）
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // 降级 2：execCommand 兜底
  }
  return copyViaExecCommand(text)
}

/** 落盘：自定义 MIME（JSON 载荷）+ text/plain 兜底，失败逐级降级；返回是否真正写入成功。 */
export async function writeClipboardPayload(payload: BlockClipboardPayload): Promise<boolean> {
  const json = JSON.stringify(payload)
  const text = payloadToPlainText(payload)
  // 标记只加在剪贴板落盘的那一份上，`payloadToHtml` 保持纯渲染（外部粘贴面不受影响）
  const html = COMIND_HTML_MARKER + payloadToHtml(payload)
  return writeClipboardEntries(json, text, html)
}

/** 纯文本落盘：navigator.clipboard 优先，失败降级 execCommand（Tauri / 无权限环境）。
 *  表格范围复制用它把 TSV 送到系统剪贴板，与块复制的降级链保持一致。
 *  返回是否真正写入成功 —— 两级都失败时反馈层据此弹「复制失败」。 */
export async function writePlainTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // 降级：execCommand 兜底
  }
  return copyViaExecCommand(text)
}

/**
 * 内部 MIME JSON → 完整载荷（含 `op`）；JSON 损坏或形状不符 → null。
 *
 * `op` 归一化在这里收口：v1 载荷（无该字段）与任何未知取值都当 `'copy'`，
 * 于是「旧剪贴板内容 / 别人写的载荷」永远不会被误当成剪切而把块搬走。
 */
export function deserializeClipboardPayload(json: string): BlockClipboardPayload | null {
  try {
    const payload = JSON.parse(json) as BlockClipboardPayload
    if (payload && payload.kind === 'blocks' && Array.isArray(payload.blocks)) {
      return {
        version: payload.version === 2 ? 2 : 1,
        kind: 'blocks',
        op: payload.op === 'cut' ? 'cut' : 'copy',
        fromPageId: typeof payload.fromPageId === 'string' ? payload.fromPageId : null,
        blocks: payload.blocks,
      }
    }
  } catch {
    // 损坏的内部载荷 → null
  }
  return null
}

/** 内部 MIME JSON → 载荷森林（丢弃意图标记）；JSON 损坏或形状不符 → null（调用方回退外部解析）。 */
export function deserializeClipboardBlocks(json: string): BlockClipPayload[] | null {
  return deserializeClipboardPayload(json)?.blocks ?? null
}
