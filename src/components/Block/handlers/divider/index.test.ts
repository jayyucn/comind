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

  it('点击被拦截：不激活编辑器、不进块选区', () => {
    const { getHandler } = useBlockRegistry()
    const hooks = getHandler('divider')!.setupBlock!({} as never)!
    expect(hooks.onContentMousedown!({} as MouseEvent)).toBe(true)
    expect(hooks.onContentClick!({} as MouseEvent)).toBe(true)
    expect(hooks.onContentMouseup!({} as MouseEvent)).toBe(true)
  })
})
