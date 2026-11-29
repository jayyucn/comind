import { beforeAll, describe, expect, it } from 'vitest'

import { useBlockRegistry } from '../../../../composables/useBlockRegistry'

describe('divider handler', () => {
  beforeAll(async () => {
    await import('./index')
  })

  it('注册为 divider：无编辑态，editor/render 共用组件', () => {
    const { getHandler } = useBlockRegistry()
    const handler = getHandler('divider')!
    expect(handler).toBeDefined()
    expect(handler.type).toBe('divider')
    expect(handler.entryLabel).toBe('分割线')
    expect(handler.editorComponent).toBe(handler.renderComponent)
  })

  it('不再用钩子吞掉点击：选中与落点由 DividerRender 自己处理', () => {
    const { getHandler } = useBlockRegistry()
    const handler = getHandler('divider')!
    expect(handler.setupBlock).toBeUndefined()
  })
})
