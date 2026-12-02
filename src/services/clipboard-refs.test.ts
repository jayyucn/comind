import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  COMIND_REF_COMMENT_PREFIX,
  collectPayloadIds,
  isBlockRefPayload,
  parseRefsFromHtml,
  parseRefsJson,
  readClipboardRefs,
  refsToComment,
  writeClipboardRefs,
} from './clipboard-refs'
import { COMIND_CLIPBOARD_TYPE } from './block-clipboard'
import type { BlockClipPayload, BlockClipRefPayload } from '../types/block'

function refs(ids: string[], op: 'copy' | 'cut' = 'copy'): BlockClipRefPayload {
  return { version: 3, kind: 'block-refs', op, fromPageId: 'page-1', ids }
}

function node(id: string, content: string, children: BlockClipPayload[] = []): BlockClipPayload {
  return { id, content, type: 'text', format: null, properties: null, children }
}

describe('引用载荷的序列化与解析', () => {
  test('注释往返：写进去什么取回来什么', () => {
    const payload = refs(['a', 'b'])
    const html = refsToComment(payload)
    expect(html.startsWith(`<!--${COMIND_REF_COMMENT_PREFIX}`)).toBe(true)
    expect(parseRefsFromHtml(html)).toEqual(payload)
  })

  test('Chromium 包过的 HTML 仍能命中（注释在正文里）', () => {
    const html = `<html><body><!--StartFragment-->${refsToComment(refs(['a']))}<p>正文</p></body></html>`
    expect(parseRefsFromHtml(html)?.ids).toEqual(['a'])
  })

  test('外部 HTML 不命中（没有注释就是没有）', () => {
    expect(parseRefsFromHtml('<p>从别处复制</p>')).toBeNull()
    expect(parseRefsFromHtml('')).toBeNull()
  })

  test('注释里 JSON 坏掉 → null（宁可当外部内容，也不半信半疑取半份块）', () => {
    expect(parseRefsJson('{oops')).toBeNull()
    expect(parseRefsFromHtml(`<!--${COMIND_REF_COMMENT_PREFIX}{oops-->`)).toBeNull()
  })

  test('形状校验：版本 / kind / op / ids 任一不对都拒绝', () => {
    expect(isBlockRefPayload(refs(['a']))).toBe(true)
    expect(isBlockRefPayload({ ...refs(['a']), version: 2 })).toBe(false)
    expect(isBlockRefPayload({ ...refs(['a']), kind: 'blocks' })).toBe(false)
    expect(isBlockRefPayload({ ...refs(['a']), op: 'move' })).toBe(false)
    expect(isBlockRefPayload({ ...refs(['a']), ids: ['a', 3] })).toBe(false)
    expect(isBlockRefPayload({ ...refs(['a']), ids: [''] })).toBe(false)
    expect(isBlockRefPayload(null)).toBe(false)
  })

  test('混合载荷：items 可带整块 id 与内联片段，注释往返不丢', () => {
    const fragment: BlockClipPayload = { content: '片段', type: 'text', format: { bold: true }, properties: null, children: [] }
    const payload: BlockClipRefPayload = { ...refs(['tbl']), items: ['tbl', fragment] }
    expect(isBlockRefPayload(payload)).toBe(true)
    expect(parseRefsFromHtml(`<p>正文</p>${refsToComment(payload)}`)).toEqual(payload)

    // items 形状不对：整块引用必须是 id 字符串，片段必须有 content / type / children
    expect(isBlockRefPayload({ ...refs(['tbl']), items: ['tbl', 3] })).toBe(false)
    expect(isBlockRefPayload({ ...refs(['tbl']), items: ['tbl', { content: '缺 type' }] })).toBe(false)
    expect(isBlockRefPayload({ ...refs(['tbl']), items: 'tbl' })).toBe(false)
  })

  test('取数优先级：自定义 MIME 的 JSON 先于 HTML 注释', () => {
    const mime = JSON.stringify(refs(['来自-mime']))
    const html = refsToComment(refs(['来自-html']))
    const getData = (mimeType: string) =>
      mimeType === COMIND_CLIPBOARD_TYPE ? mime : mimeType === 'text/html' ? html : ''
    expect(readClipboardRefs(getData)?.ids).toEqual(['来自-mime'])
    // MIME 缺省时靠注释（真实键盘粘贴的唯一通路）
    expect(readClipboardRefs(t => (t === 'text/html' ? html : ''))?.ids).toEqual(['来自-html'])
    expect(readClipboardRefs(() => '')).toBeNull()
  })
})

describe('collectPayloadIds — 前序 id 列表', () => {
  test('根在前、其子随后（粘贴侧靠这个顺序定同级次序）', () => {
    const forest = [
      node('p1', '父', [node('c1', '子一', [node('g1', '孙')]), node('c2', '子二')]),
      node('p2', '第二个根'),
    ]
    expect(collectPayloadIds(forest)).toEqual(['p1', 'c1', 'g1', 'c2', 'p2'])
  })

  test('无 id 的节点被跳过（外部粘贴合成的载荷）', () => {
    expect(collectPayloadIds([node('', '无 id'), node('x', '有 id')])).toEqual(['x'])
  })
})

describe('writeClipboardRefs — 落盘三件套', () => {
  let writeMock: ReturnType<typeof vi.fn>
  let writeTextMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    writeMock = vi.fn().mockResolvedValue(undefined)
    writeTextMock = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', {
      clipboard: { write: writeMock, writeText: writeTextMock },
    })
    vi.stubGlobal('ClipboardItem', class {
      items: Record<string, Blob>
      constructor(items: Record<string, Blob>) {
        this.items = items
      }
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function written() {
    return writeMock.mock.calls[0][0][0] as { items: Record<string, Blob> }
  }

  test('MIME 落引用 JSON，text/html 首行放注释，text/plain 仍是可读文本', async () => {
    const payload = refs(['a', 'b'])
    const forest = [node('a', '内容一'), node('b', '内容二')]

    await writeClipboardRefs(payload, forest)

    expect(writeMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(await written().items[COMIND_CLIPBOARD_TYPE].text())).toEqual(payload)
    expect(await written().items['text/plain'].text()).toBe('内容一\n内容二')
    const html = await written().items['text/html'].text()
    expect(html.startsWith(refsToComment(payload))).toBe(true)
    expect(html).toContain('<p>内容一</p>')
  })
})
