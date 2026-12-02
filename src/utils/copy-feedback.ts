/**
 * 内容复制的统一 toast 反馈（CONTEXT.md: Content Copy Feedback）。
 *
 * 只负责反馈，不碰剪贴板读写 —— 各入口自己决定复制什么、怎么降级。
 * showToast 由调用方传入，避免 util 直接依赖 Pinia（与 notifyCreatedPages 同惯例）。
 */
export type CopyFeedbackToast = (
  message: string,
  type?: 'info' | 'warning' | 'error' | 'success',
  duration?: number
) => void

/** 复制反馈比全局默认 3000ms 短，避免轻量操作长时间占屏。 */
const COPY_FEEDBACK_DURATION = 1500

export function showCopyFeedback(showToast: CopyFeedbackToast, ok: boolean): void {
  if (ok) {
    showToast('已复制', 'success', COPY_FEEDBACK_DURATION)
  } else {
    showToast('复制失败', 'error', COPY_FEEDBACK_DURATION)
  }
}
