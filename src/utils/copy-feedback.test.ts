import { describe, it, expect, vi } from 'vitest'

import { showCopyFeedback } from './copy-feedback'

describe('showCopyFeedback', () => {
  it('复制成功 → 已复制 / success / 1500ms', () => {
    const toast = vi.fn()
    showCopyFeedback(toast, true)
    expect(toast).toHaveBeenCalledWith('已复制', 'success', 1500)
  })

  it('失败 → 复制失败 / error / 1500ms', () => {
    const toast = vi.fn()
    showCopyFeedback(toast, false)
    expect(toast).toHaveBeenCalledWith('复制失败', 'error', 1500)
  })
})
