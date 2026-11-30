/** 把同一帧内的多次触发合并成一次执行（块选区重算等几何测量用）。 */
export interface FrameScheduler {
  schedule(): void
  cancel(): void
}

export function createFrameScheduler(
  run: () => void,
  raf: (callback: FrameRequestCallback) => number = requestAnimationFrame,
  cancel: (handle: number) => void = cancelAnimationFrame,
): FrameScheduler {
  let pending = false
  let handle: number | null = null

  return {
    schedule() {
      if (pending) return
      pending = true
      handle = raf(() => {
        pending = false
        handle = null
        run()
      })
    },
    cancel() {
      if (!pending) return
      if (handle !== null) cancel(handle)
      pending = false
      handle = null
    },
  }
}
