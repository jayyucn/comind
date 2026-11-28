import { describe, it, expect } from 'vitest'
import { computeDepthDelta, computeSortPosition } from './useDragDrop'

function createMockRect(options: {
  left?: number
  right?: number
  top?: number
  bottom?: number
  width?: number
  height?: number
}): DOMRect {
  const left = options.left ?? 100
  const width = options.width ?? 50
  const top = options.top ?? 100
  const height = options.height ?? 30
  return {
    left,
    right: left + width,
    top,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({})
  } as DOMRect
}

describe('computeDepthDelta', () => {
  // 真机口径：step=34（一级缩进），bullet 左缘 100，正文左缘 164（64 + 4）。
  // 同级宽列 [83, 181)：左端 = bullet − 17，右端 = 正文 + 17。
  const step = 34
  const bulletLeft = 100
  const contentTextLeft = 164
  const sortLeft = bulletLeft - step / 2
  const sortRight = contentTextLeft + step / 2

  it('returns 0 across the whole capsule + content band（同级常态）', () => {
    expect(computeDepthDelta(bulletLeft, sortLeft, sortRight)).toBe(0)
    // 胶囊内居中是拖拽把手的常见落点（现状会误判 nest 的那 22px）
    expect(computeDepthDelta(bulletLeft + 22, sortLeft, sortRight)).toBe(0)
    expect(computeDepthDelta(contentTextLeft, sortLeft, sortRight)).toBe(0)
    expect(computeDepthDelta(contentTextLeft + 16, sortLeft, sortRight)).toBe(0)
  })

  it('returns +1 only past the content right half step（降级为子级）', () => {
    expect(computeDepthDelta(sortRight - 1, sortLeft, sortRight)).toBe(0)
    expect(computeDepthDelta(sortRight, sortLeft, sortRight)).toBe(1)
    expect(computeDepthDelta(600, sortLeft, sortRight)).toBe(1)
  })

  it('returns -1 only left of the capsule half step（提升一级）', () => {
    expect(computeDepthDelta(sortLeft + 1, sortLeft, sortRight)).toBe(0)
    expect(computeDepthDelta(sortLeft, sortLeft, sortRight)).toBe(-1)
    expect(computeDepthDelta(0, sortLeft, sortRight)).toBe(-1)
  })

  it('clamps to a single level（本轮不启用多级切换）', () => {
    expect(computeDepthDelta(sortRight + step * 2, sortLeft, sortRight)).toBe(1)
    expect(computeDepthDelta(sortLeft - step * 2, sortLeft, sortRight)).toBe(-1)
  })
})

describe('computeSortPosition', () => {
  it('returns before when cursor is above center', () => {
    const rect = createMockRect({ top: 100, height: 40 })
    expect(computeSortPosition(100, rect)).toBe('before')
    expect(computeSortPosition(119, rect)).toBe('before')
  })

  it('returns after when cursor is at or below center', () => {
    const rect = createMockRect({ top: 100, height: 40 })
    expect(computeSortPosition(120, rect)).toBe('after')
    expect(computeSortPosition(140, rect)).toBe('after')
  })

  it('returns after at exact center', () => {
    const rect = createMockRect({ top: 100, height: 40 })
    expect(computeSortPosition(120, rect)).toBe('after')
  })

  it('handles odd height values', () => {
    const rect = createMockRect({ top: 100, height: 41 })
    expect(computeSortPosition(120, rect)).toBe('before')
    expect(computeSortPosition(121, rect)).toBe('after')
  })

  it('handles even height values', () => {
    const rect = createMockRect({ top: 100, height: 42 })
    expect(computeSortPosition(120, rect)).toBe('before')
    expect(computeSortPosition(121, rect)).toBe('after')
  })

  it('handles single pixel height', () => {
    const rect = createMockRect({ top: 100, height: 1 })
    expect(computeSortPosition(100, rect)).toBe('before')
    expect(computeSortPosition(101, rect)).toBe('after')
  })
})
