import { beforeEach, describe, expect, test, vi } from 'vitest'

import { useWebLinkChipToolbar, type WebLinkToolbarTarget } from './useWebLinkChipToolbar'

/**
 * 文本/块选区优先于 web-link 悬浮条：文本选区避免与 InlineFormatToolbar 重叠，
 * 块选区则保持干净的批量操作态，hover 链接不再浮出编辑菜单。
 */

const TARGET: WebLinkToolbarTarget = {
  blockId: 'b1',
  kind: 'chip',
  url: 'https://example.com',
  title: 'example',
  left: 10,
  top: 20,
  view: 'title',
}

function mockSelection(active: boolean): void {
  vi.spyOn(window, 'getSelection').mockReturnValue(
    (active
      ? { rangeCount: 1, isCollapsed: false }
      : { rangeCount: 0, isCollapsed: true }) as unknown as Selection,
  )
}

beforeEach(() => {
  vi.restoreAllMocks()
  const { hide, setRangeSelectionActive, setBlockSelectionActive } = useWebLinkChipToolbar()
  hide()
  setRangeSelectionActive(false)
  setBlockSelectionActive(false)
})

describe('useWebLinkChipToolbar', () => {
  test('无选区时正常浮出', () => {
    mockSelection(false)
    const { show, target } = useWebLinkChipToolbar()
    show(TARGET)
    expect(target.value?.blockId).toBe('b1')
  })

  test('单块内拖选文字时不浮出', () => {
    mockSelection(true)
    const { show, target } = useWebLinkChipToolbar()
    show(TARGET)
    expect(target.value).toBeNull()
  })

  test('块选区收起已打开浮条且不重开；清空后恢复', () => {
    mockSelection(false)
    const { show, target, setBlockSelectionActive } = useWebLinkChipToolbar()
    show(TARGET)
    expect(target.value?.blockId).toBe('b1')

    setBlockSelectionActive(true)
    expect(target.value).toBeNull()
    show(TARGET)
    expect(target.value).toBeNull()

    setBlockSelectionActive(false)
    show(TARGET)
    expect(target.value?.blockId).toBe('b1')
  })

  test('跨块选区由宿主标记，同样不浮出；选区消失后恢复', () => {
    mockSelection(false)
    const { show, target, setRangeSelectionActive } = useWebLinkChipToolbar()
    setRangeSelectionActive(true)
    show(TARGET)
    expect(target.value).toBeNull()

    setRangeSelectionActive(false)
    show(TARGET)
    expect(target.value?.blockId).toBe('b1')
  })
})
