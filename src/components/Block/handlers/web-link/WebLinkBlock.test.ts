import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useWebLinkSettings } from '../../../../composables/useWebLinkSettings'
import { fetchWebLinkMeta } from '../../../../services/web-link-meta'
import { editWebLinkBlockUrl } from '../../../../services/web-link-actions'
import { useBlockStore } from '../../../../stores/blocks'
import { readWebLink } from '../../../../utils/web-link'
import WebLinkBlock from './WebLinkBlock.vue'

vi.mock('../../../../services/web-link-meta', () => ({
  fetchWebLinkMeta: vi.fn(),
}))

vi.mock('../../../../utils/asset', () => ({
  assetStorage: { loadUrl: vi.fn().mockResolvedValue('') },
}))

describe('WebLinkBlock 元数据刷新', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    useWebLinkSettings().setAutoFetch(true)
  })

  it('浮条修改 URL 后按新地址抓取元数据，并保留当前卡片视图', async () => {
    const store = useBlockStore()
    const block = await store.createBlock({
      pageId: 'page-web-link-refresh',
      content: 'https://old.example.com/path',
      type: 'web-link',
      format: {
        link: {
          view: 'card',
          meta: { title: '旧标题', desc: '旧摘要', domain: 'old.example.com', fetchedAt: Date.now() },
        },
      },
    })
    vi.mocked(fetchWebLinkMeta).mockResolvedValue({
      meta: { title: '新标题', desc: '新摘要', domain: 'example.com', fetchedAt: Date.now() },
    })

    const wrapper = mount(WebLinkBlock, {
      props: { blockId: block.id, content: block.content, readonly: true },
    })
    await flushPromises()
    expect(fetchWebLinkMeta).not.toHaveBeenCalled()

    await editWebLinkBlockUrl(block.id, 'https://example.com/new')
    await flushPromises()
    await flushPromises()

    expect(fetchWebLinkMeta).toHaveBeenCalledWith('https://example.com/new')
    const settings = readWebLink(store.getBlock(block.id)?.format)
    expect(settings.view).toBe('card')
    expect(settings.meta?.title).toBe('新标题')
    expect(settings.meta?.domain).toBe('example.com')

    wrapper.unmount()
  })
})
