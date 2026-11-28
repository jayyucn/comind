/** 拖拽判定所需的最小矩形字段；DOMRect 结构性兼容，纯函数测试可传普通对象 */
export interface DragRect {
  left: number
  right: number
  top: number
  height: number
}

/**
 * 光标相对「同级宽列」的层级变化：-1 提升一级 / 0 同级 / +1 降为子级。
 * 钳制在单级（一次拖拽只切一层）。
 *
 * 同级宽列是**非对称**的 `[sortLeft, sortRight)`：左端由 bullet 左缘决定
 * （再往左推才是提升），右端必须覆盖到**正文右推半个刻度**处——因为块的
 * 可拖拽区域是「入口胶囊 + 正文」，胶囊宽 64 且悬在正文左侧，指针绝大多数
 * 时间落在胶囊中部或正文上。若右端只取 bullet 左缘 + step/2，指针一离开
 * 胶囊左缘（实测胶囊内即可达 +22，正文更达 +68）就判成 nest，用户想同级
 * 排序必须把指针精确钉在胶囊左缘上，等于不可用。
 *
 * 左端保留 bullet 左缘 - step/2：往左推出入口格才是「提升一级」，与视觉一致。
 */
export function computeDepthDelta(
  cursorX: number,
  sortLeft: number,
  sortRight: number
): -1 | 0 | 1 {
  if (cursorX >= sortRight) return 1
  if (cursorX <= sortLeft) return -1
  return 0
}

/**
 * 纵向落位：光标落在目标块的上半 ⇒ before，下半 ⇒ after。
 *
 * 传进来的必须是**整块外框**，不能是 bullet 的矩形。bullet 钉在首行后，
 * 长块（16 行表格 500px）的 bullet 中线贴着顶部，用它判定等于把「插到前面」
 * 压缩成顶部一条缝。此前 bullet 垂直居中恰好让两者重合，属于巧合而非契约。
 */
export function computeSortPosition(cursorY: number, blockRect: DragRect): 'before' | 'after' {
  const centerY = blockRect.top + blockRect.height / 2
  return cursorY < centerY ? 'before' : 'after'
}
