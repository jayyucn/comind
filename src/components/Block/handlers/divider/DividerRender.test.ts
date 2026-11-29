import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useBlockStore } from '../../../../stores/blocks'
import { useEditorStore } from '../../../../stores/editor'
import type { Block } from '../../../../types/block'
import DividerRender from './DividerRender.vue'

function mkBlock(over: Partial<Block> & { id: string }): Block {
  return {
    pageId: 'p1',
    parentId: 'root',
    pos: 1000,
    content: '',
    format: {},
    type: 'text',
    createdAt: 0,
    updatedAt: 0,
    ...over,
  }
}

function makeSelection(selected = false, inTextRange = false) {
  return {
    isBlockSelected: vi.fn(() => selected),
    isBlockInTextRange: vi.fn(() => inTextRange),
    clearSelection: vi.fn(),
    toggleBlock: vi.fn(),
  }
}

describe('DividerRender — 无光标叶块的点击语义', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    const store = useBlockStore()
    store.blocks = [
      mkBlock({ id: 'root', parentId: null, pos: 0 }),
      mkBlock({ id: 'prev', parentId: 'root', pos: 1000, content: '上' }),
      mkBlock({ id: 'd', parentId: 'root', pos: 2000, type: 'divider' }),
      mkBlock({ id: 'next', parentId: 'root', pos: 3000, content: '下' }),
    ]
  })

  function mountDivider(selection = makeSelection()) {
    return mount(DividerRender, {
      props: { blockId: 'd', content: '' },
      global: { provide: { crossBlockSelection: selection } },
    })
  }

  it('单击热区 → 进入块选区，不激活编辑器', async () => {
    const selection = makeSelection()
    const editorStore = useEditorStore()
    const activate = vi.spyOn(editorStore, 'activateBlock')
    const wrapper = mountDivider(selection)
    vi.spyOn(wrapper.element as HTMLElement, 'getBoundingClientRect').mockReturnValue({
      top: 100, height: 24, left: 0, right: 100, bottom: 124, width: 100, x: 0, y: 100, toJSON: () => ({}),
    } as DOMRect)

    await wrapper.trigger('mousedown', { button: 0, clientY: 112 })
    await wrapper.trigger('click')

    expect(selection.clearSelection).toHaveBeenCalled()
    expect(selection.toggleBlock).toHaveBeenCalledWith('d', 'p1')
    expect(activate).not.toHaveBeenCalled()
  })

  it('点击上边缘 → 光标落到上方段落末尾', async () => {
    const editorStore = useEditorStore()
    const activate = vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})
    const wrapper = mountDivider()
    const el = wrapper.element as HTMLElement
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
      top: 100, height: 24, left: 0, right: 100, bottom: 124, width: 100, x: 0, y: 100, toJSON: () => ({}),
    } as DOMRect)

    await wrapper.trigger('mousedown', { button: 0, clientY: 102 })

    expect(activate).toHaveBeenCalledWith('prev', undefined)
  })

  it('点击下边缘 → 光标落到下方段落开头', async () => {
    const editorStore = useEditorStore()
    const activate = vi.spyOn(editorStore, 'activateBlock').mockImplementation(() => {})
    const wrapper = mountDivider()
    const el = wrapper.element as HTMLElement
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
      top: 100, height: 24, left: 0, right: 100, bottom: 124, width: 100, x: 0, y: 100, toJSON: () => ({}),
    } as DOMRect)

    await wrapper.trigger('mousedown', { button: 0, clientY: 120 })

    expect(activate).toHaveBeenCalledWith('next', 1)
  })

  it('渲染态（外壳传 readonly=true）仍可点选：该标记只表示「非编辑器」', async () => {
    const selection = makeSelection()
    const wrapper = mount(DividerRender, {
      props: { blockId: 'd', content: '', readonly: true },
      global: { provide: { crossBlockSelection: selection } },
    })
    vi.spyOn(wrapper.element as HTMLElement, 'getBoundingClientRect').mockReturnValue({
      top: 100, height: 24, left: 0, right: 100, bottom: 124, width: 100, x: 0, y: 100, toJSON: () => ({}),
    } as DOMRect)

    await wrapper.trigger('mousedown', { button: 0, clientY: 112 })

    expect(selection.toggleBlock).toHaveBeenCalledWith('d', 'p1')
    expect(wrapper.attributes('tabindex')).toBe('0')
  })

  it('无障碍：语义为水平分隔线、可聚焦、读屏标签为「分隔线」（需求 9）', () => {
    const wrapper = mountDivider()

    expect(wrapper.attributes('role')).toBe('separator')
    expect(wrapper.attributes('aria-orientation')).toBe('horizontal')
    expect(wrapper.attributes('aria-label')).toBe('分隔线')
    expect(wrapper.attributes('tabindex')).toBe('0')
  })

  it('文本拖拽选区覆盖分割线：与点击选中同观感（is-selected + aria-selected）', () => {
    const wrapper = mountDivider(makeSelection(false, true))

    expect(wrapper.classes()).toContain('is-selected')
    expect(wrapper.attributes('aria-selected')).toBe('true')
  })
})
