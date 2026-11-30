import { describe, expect, it } from 'vitest'

import { createFrameScheduler } from './frame-scheduler'

function fakeFrames() {
  let nextId = 1
  const queue = new Map<number, FrameRequestCallback>()
  const raf = (cb: FrameRequestCallback) => {
    const id = nextId++
    queue.set(id, cb)
    return id
  }
  const cancel = (id: number) => {
    queue.delete(id)
  }
  const flush = () => {
    const callbacks = [...queue.values()]
    queue.clear()
    for (const cb of callbacks) cb(0)
  }
  return { raf, cancel, flush, pending: () => queue.size }
}

describe('createFrameScheduler', () => {
  it('同一帧内多次 schedule 只执行一次', () => {
    const frames = fakeFrames()
    let runs = 0
    const scheduler = createFrameScheduler(() => { runs++ }, frames.raf, frames.cancel)

    scheduler.schedule()
    scheduler.schedule()
    scheduler.schedule()
    expect(frames.pending()).toBe(1)
    expect(runs).toBe(0)

    frames.flush()
    expect(runs).toBe(1)
  })

  it('执行后可再次 schedule，cancel 会取消尚未执行的回调', () => {
    const frames = fakeFrames()
    let runs = 0
    const scheduler = createFrameScheduler(() => { runs++ }, frames.raf, frames.cancel)

    scheduler.schedule()
    frames.flush()
    expect(runs).toBe(1)

    scheduler.schedule()
    scheduler.cancel()
    frames.flush()
    expect(runs).toBe(1)

    scheduler.schedule()
    frames.flush()
    expect(runs).toBe(2)
  })
})
