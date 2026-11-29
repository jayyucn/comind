/**
 * 分割线块的共享字面量与小工具。
 *
 * 三条创建入口（快捷输入 / 插入菜单 / 粘贴）必须生成同一种块，不允许产生变体：
 * `type` 固定为 `'divider'`，不写 style/color/thickness（后续加线型走 type 枚举扩展）。
 */

/** Markdown / 纯文本里的分割线字面量：单独一行的三个短横线 */
export const DIVIDER_MARKDOWN = '---'

/** 三个及以上短横线的独占行（`---` 后回车或空格触发分割线） */
export function isDividerShortcut(text: string): boolean {
  return /^-{3,}$/.test(text.trim())
}

/** 载荷树里的分割线节点 */
export function isDividerPayload(node: { type: string }): boolean {
  return node.type === 'divider'
}
