import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  COMIND_BLOCK_MIME,
  COMIND_CLIPBOARD_TYPE,
  COMIND_HTML_MARKER,
  deserializeClipboardBlocks,
  deserializeClipboardPayload,
  hasInternalClipboardHint,
  normalizeClipboardTypeName,
  payloadToHtml,
  payloadToPlainText,
  readInternalPayloadJson,
  readOsClipboardInternalJson,
  serializeBlocks,
  writeClipboardPayload,
  writePlainTextToClipboard,
} from './block-clipboard'
import type { Block, BlockClipPayload, BlockClipboardPayload } from '../types/block'

const PAGE_ID = 'page-1'

function mk(
  id: string,
  content: string,
  opts: { type?: Block['type']; format?: Record<string, unknown> | null } = {}
): Block {
  return {
    id,
    pageId: PAGE_ID,
    parentId: null,
    pos: 0,
    content,
    format: (opts.format === undefined ? {} : opts.format) as Record<string, unknown>,
    type: opts.type ?? 'text',
    createdAt: 0,
    updatedAt: 0,
  }
}

type PropsRecord = Record<string, { value: string; type: string }>

/** 注入替身：children 按 id 查表；properties 按 id 查表（缺省 null） */
function resolvers(childrenOf: Record<string, Block[]> = {}, props: Record<string, PropsRecord> = {}) {
  return {
    resolveChildren: (b: Block) => childrenOf[b.id] ?? [],
    resolveProperties: (b: Block) => props[b.id] ?? null,
  }
}

function contents(nodes: BlockClipPayload[]): string[] {
  const out: string[] = []
  const walk = (list: BlockClipPayload[]) => {
    for (const n of list) {
      out.push(n.content)
      walk(n.children)
    }
  }
  walk(nodes)
  return out
}

describe('serializeBlocks — 内部剪贴板载荷序列化', () => {
  test('顶层载荷形状（version/kind/op/blocks）与节点字段', () => {
    const payload = serializeBlocks([mk('a', '内容一', { type: 'code' })], resolvers())

    expect(payload.version).toBe(2)
    expect(payload.kind).toBe('blocks')
    // 默认意图是复制：少传一处不会把块搬丢
    expect(payload.op).toBe('copy')
    expect(payload.blocks).toHaveLength(1)
    expect(payload.blocks[0]).toEqual({
      id: 'a',
      content: '内容一',
      type: 'code',
      format: {},
      properties: null,
      children: [],
    })
  })

  test('剪切载荷带 op=cut，并记下源页（跨页撤销配对要用）', () => {
    const payload = serializeBlocks([mk('a', '内容一')], resolvers(), 'cut')
    expect(payload.op).toBe('cut')
    expect(payload.fromPageId).toBe(PAGE_ID)
  })

  test('复制载荷不带源页：op=copy 时 fromPageId 为 null', () => {
    expect(serializeBlocks([mk('a', 'a')], resolvers()).fromPageId).toBeNull()
  })

  test('子树完整递归（折叠只是视图状态）', () => {
    const parent = mk('p', '父')
    const grandchild = mk('g', '孙')
    const child = mk('c', '子')
    const payload = serializeBlocks(
      [parent],
      resolvers({ p: [child], c: [grandchild] })
    )

    expect(payload.blocks).toHaveLength(1)
    expect(contents(payload.blocks)).toEqual(['父', '子', '孙'])
    expect(payload.blocks[0].children[0].children[0].content).toBe('孙')
  })

  test('format 为 null 时载荷为 null；非空时拷贝一份（不共享引用）', () => {
    const noFormat = mk('x', 'x', { format: null })
    expect(serializeBlocks([noFormat], resolvers()).blocks[0].format).toBeNull()

    const fmt: Record<string, unknown> = { collapsed: true }
    const node = serializeBlocks([mk('y', 'y', { format: fmt })], resolvers()).blocks[0]
    expect(node.format).toEqual({ collapsed: true })
    expect(node.format).not.toBe(fmt)
  })

  test('properties 由注入解析器提供，缺省为 null', () => {
    const props: Record<string, PropsRecord> = {
      a: { status: { value: 'Todo', type: 'string' } },
    }
    const payload = serializeBlocks([mk('a', '带属性'), mk('b', '无属性')], resolvers({}, props))

    expect(payload.blocks[0].properties).toEqual({ status: { value: 'Todo', type: 'string' } })
    expect(payload.blocks[1].properties).toBeNull()
  })

  test('空根列表 → 空 blocks', () => {
    expect(serializeBlocks([], resolvers()).blocks).toEqual([])
  })
})

describe('payloadToPlainText — text/plain 缩进兜底', () => {
  test('按深度 2 空格缩进、换行连接', () => {
    const payload = serializeBlocks([mk('p', '父')], resolvers({ p: [mk('c', '子')] }))
    expect(payloadToPlainText(payload)).toBe('父\n  子')
  })

  test('空载荷 → 空串', () => {
    const empty: BlockClipboardPayload = { version: 1, kind: 'blocks', blocks: [] }
    expect(payloadToPlainText(empty)).toBe('')
  })

  test('表格块 → TSV（保留尺寸与表头行）', () => {
    const payload = serializeBlocks(
      [mk('t', '', { type: 'table', format: { table: { rows: [['A', 'B'], ['1', '2']], header: true } } })],
      resolvers()
    )
    expect(payloadToPlainText(payload)).toBe('A\tB\n1\t2')
  })

  test('分割线块 → 三个短横线（不复制成空行）', () => {
    const payload = serializeBlocks([mk('a', '上'), mk('d', '', { type: 'divider' }), mk('b', '下')], resolvers())
    expect(payloadToPlainText(payload)).toBe('上\n---\n下')
  })

  test('payloadToHtml：分割线序列化为 hr[role=separator]，其余按段落输出', () => {
    const payload = serializeBlocks([mk('a', '上 <b>'), mk('d', '', { type: 'divider' })], resolvers())
    expect(payloadToHtml(payload)).toBe('<p>上 &lt;b&gt;</p>\n<hr role="separator">')
  })

  test('表格块内部剪贴板保留 type 与 format（可整表粘贴）', () => {
    const format = { table: { rows: [['A', 'B'], ['1', '2']], header: true } }
    const payload = serializeBlocks([mk('t', '', { type: 'table', format })], resolvers())
    const blocks = deserializeClipboardBlocks(JSON.stringify(payload))
    expect(blocks?.[0].type).toBe('table')
    expect(blocks?.[0].format).toEqual(format)
  })
})

describe('deserializeClipboardBlocks — 内部 MIME 反序列化', () => {
  test('往返：serialize → JSON → deserialize 还原载荷森林', () => {
    const payload = serializeBlocks(
      [mk('p', '父'), mk('s', '平级')],
      resolvers({ p: [mk('c', '子', { type: 'code' })] }, { p: { k: { value: 'v', type: 'string' } } })
    )

    const forest = deserializeClipboardBlocks(JSON.stringify(payload))

    expect(forest).toEqual(payload.blocks)
    expect(forest![0].children[0].content).toBe('子')
    expect(forest![0].properties).toEqual({ k: { value: 'v', type: 'string' } })
  })

  test('JSON 损坏 → null', () => {
    expect(deserializeClipboardBlocks('{broken json')).toBeNull()
  })

  test('空串 → null', () => {
    expect(deserializeClipboardBlocks('')).toBeNull()
  })

  test('kind 不符 → null', () => {
    expect(deserializeClipboardBlocks(JSON.stringify({ version: 1, kind: 'other', blocks: [] }))).toBeNull()
  })

  test('形状合法即解析（不额外要求 version，与既有行为一致）', () => {
    expect(deserializeClipboardBlocks(JSON.stringify({ version: 2, kind: 'blocks', blocks: [] }))).toEqual([])
  })

  test('blocks 非数组 → null', () => {
    expect(deserializeClipboardBlocks(JSON.stringify({ version: 1, kind: 'blocks', blocks: {} }))).toBeNull()
  })
})

describe('deserializeClipboardPayload — 意图标记归一化', () => {
  test('v1 载荷没有 op → 当 copy（旧剪贴板/别人写的载荷永不误判为剪切）', () => {
    const payload = deserializeClipboardPayload(JSON.stringify({ version: 1, kind: 'blocks', blocks: [] }))
    expect(payload?.op).toBe('copy')
    expect(payload?.version).toBe(1)
  })

  test('未知 op 取值 → 当 copy', () => {
    const payload = deserializeClipboardPayload(
      JSON.stringify({ version: 2, kind: 'blocks', op: 'move', blocks: [] })
    )
    expect(payload?.op).toBe('copy')
  })

  test('v2 + op=cut 原样保留', () => {
    const payload = deserializeClipboardPayload(
      JSON.stringify({ version: 2, kind: 'blocks', op: 'cut', blocks: [] })
    )
    expect(payload?.op).toBe('cut')
  })

  test('源页随载荷往返；缺失/非字符串一律归一为 null', () => {
    const kept = deserializeClipboardPayload(
      JSON.stringify({ version: 2, kind: 'blocks', op: 'cut', fromPageId: 'p-x', blocks: [] })
    )
    expect(kept?.fromPageId).toBe('p-x')

    const missing = deserializeClipboardPayload(
      JSON.stringify({ version: 1, kind: 'blocks', blocks: [] })
    )
    expect(missing?.fromPageId).toBeNull()

    const weird = deserializeClipboardPayload(
      JSON.stringify({ version: 2, kind: 'blocks', op: 'cut', fromPageId: 42, blocks: [] })
    )
    expect(weird?.fromPageId).toBeNull()
  })
})

describe('writeClipboardPayload — 落盘与降级链', () => {
  let writeMock: ReturnType<typeof vi.fn>
  let writeTextMock: ReturnType<typeof vi.fn>

  const payload: BlockClipboardPayload = {
    version: 1,
    kind: 'blocks',
    blocks: [{ content: '块', type: 'text', format: null, properties: null, children: [] }],
  }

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

  function writtenItem() {
    return writeMock.mock.calls[0][0][0] as { items: Record<string, Blob> }
  }

  test('结构化载荷写入：`web ` 前缀类型名 + text/plain / text/html 兜底', async () => {
    await writeClipboardPayload(payload)

    expect(writeMock).toHaveBeenCalledTimes(1)
    // 裸 `application/x-comind-block` 会被 Chromium 以 NotAllowedError 拒掉（实测 WebView2），
    // 落盘必须用 `web ` 前缀名，否则整条结构化载荷丢失、只剩纯文本。
    expect(COMIND_CLIPBOARD_TYPE).toBe(`web ${COMIND_BLOCK_MIME}`)
    expect(JSON.parse(await writtenItem().items[COMIND_CLIPBOARD_TYPE].text())).toEqual(payload)
    expect(await writtenItem().items['text/plain'].text()).toBe('块')
    // 内部标记必须进 text/html：真实 Ctrl+V 的 clipboardData 只给 text/plain + text/html，
    // 这是判断「本次粘贴源自本应用复制」的唯一同步线索。
    expect(await writtenItem().items['text/html'].text()).toBe(COMIND_HTML_MARKER + payloadToHtml(payload))
  })

  test('`web ` 前缀类型不被接受 → 退回裸 MIME 再试一次', async () => {
    writeMock
      .mockRejectedValueOnce(new Error('Type web application/x-comind-block not supported on write'))
      .mockResolvedValueOnce(undefined)

    await writeClipboardPayload(payload)

    expect(writeMock).toHaveBeenCalledTimes(2)
    const second = writeMock.mock.calls[1][0][0] as { items: Record<string, Blob> }
    expect(second.items[COMIND_BLOCK_MIME]).toBeDefined()
    expect(writeTextMock).not.toHaveBeenCalled()
  })

  test('clipboard.write 两次都失败 → 降级为 writeText（仅纯文本）', async () => {
    writeMock.mockRejectedValue(new Error('write failed'))

    await writeClipboardPayload(payload)

    expect(writeTextMock).toHaveBeenCalledWith('块')
  })

  test('write 与 writeText 均失败 → execCommand 兜底', async () => {
    writeMock.mockRejectedValue(new Error('write failed'))
    writeTextMock.mockRejectedValue(new Error('writeText failed'))
    const execCommand = vi.fn()
    vi.stubGlobal('document', {
      createElement: vi.fn().mockReturnValue({ value: '', style: {}, select: vi.fn() }),
      body: { appendChild: vi.fn(), removeChild: vi.fn() },
      execCommand,
    })

    await writeClipboardPayload(payload)

    expect(execCommand).toHaveBeenCalledWith('copy')
  })
})

describe('writePlainTextToClipboard — 写入结果', () => {
  afterEach(() => vi.unstubAllGlobals())

  function stubExec(ok: boolean) {
    const execCommand = vi.fn().mockReturnValue(ok)
    vi.stubGlobal('document', {
      createElement: vi.fn().mockReturnValue({ value: '', style: {}, select: vi.fn() }),
      body: { appendChild: vi.fn(), removeChild: vi.fn() },
      execCommand,
    })
    return execCommand
  }

  test('writeText 成功 → true', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } })
    expect(await writePlainTextToClipboard('TSV')).toBe(true)
  })

  test('writeText 失败、execCommand 成功 → true', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } })
    stubExec(true)
    expect(await writePlainTextToClipboard('TSV')).toBe(true)
  })

  test('两级都失败 → false', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } })
    stubExec(false)
    expect(await writePlainTextToClipboard('TSV')).toBe(false)
  })
})

describe('内部载荷类型名归一（`web ` 前缀）', () => {
  test('两种类型名都归一到逻辑 MIME', () => {
    expect(normalizeClipboardTypeName(COMIND_CLIPBOARD_TYPE)).toBe(COMIND_BLOCK_MIME)
    expect(normalizeClipboardTypeName(COMIND_BLOCK_MIME)).toBe(COMIND_BLOCK_MIME)
    expect(normalizeClipboardTypeName('text/plain')).toBeNull()
  })

  test('读取时带前缀名优先，回退裸名', () => {
    const data: Record<string, string> = {
      [COMIND_CLIPBOARD_TYPE]: '{"kind":"blocks","blocks":[]}',
      [COMIND_BLOCK_MIME]: '{"kind":"blocks","blocks":[{"content":"旧"}]}',
    }
    expect(readInternalPayloadJson(t => data[t] ?? '')).toBe(data[COMIND_CLIPBOARD_TYPE])
    expect(readInternalPayloadJson(t => (t === COMIND_CLIPBOARD_TYPE ? '' : data[t] ?? '')))
      .toBe(data[COMIND_BLOCK_MIME])
    expect(readInternalPayloadJson(() => '')).toBe('')
  })
})

describe('real paste 的取数通路（事件里没有自定义格式）', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  test('标记只认自家 HTML，外部 HTML 不命中', () => {
    expect(hasInternalClipboardHint(`${COMIND_HTML_MARKER}<p>块</p>`)).toBe(true)
    // Chromium 会把我们的 HTML 包进自己的骨架，标记仍在正文里
    expect(hasInternalClipboardHint(`<html><body><!--StartFragment-->${COMIND_HTML_MARKER}<p>块</p>`)).toBe(true)
    expect(hasInternalClipboardHint('<p>从别处复制</p>')).toBe(false)
    expect(hasInternalClipboardHint('')).toBe(false)
  })

  test('异步 read 取到带前缀类型的载荷', async () => {
    vi.stubGlobal('navigator', {
      clipboard: {
        read: vi.fn().mockResolvedValue([
          {
            types: [COMIND_CLIPBOARD_TYPE, 'text/plain'],
            getType: async (t: string) => new Blob([t === COMIND_CLIPBOARD_TYPE ? '{"blocks":[]}' : '块']),
          },
        ]),
      },
    })
    await expect(readOsClipboardInternalJson()).resolves.toBe('{"blocks":[]}')
  })

  test('剪贴板里没有内部类型 → 空串（退回外部解析）', async () => {
    vi.stubGlobal('navigator', {
      clipboard: {
        read: vi.fn().mockResolvedValue([
          { types: ['text/plain'], getType: async () => new Blob(['外部文本']) },
        ]),
      },
    })
    await expect(readOsClipboardInternalJson()).resolves.toBe('')
  })

  test('read 被拒（权限/未聚焦）→ 空串，不抛', async () => {
    vi.stubGlobal('navigator', {
      clipboard: { read: vi.fn().mockRejectedValue(new DOMException('denied', 'NotAllowedError')) },
    })
    await expect(readOsClipboardInternalJson()).resolves.toBe('')
  })

  test('无 read API → 空串', async () => {
    vi.stubGlobal('navigator', {})
    await expect(readOsClipboardInternalJson()).resolves.toBe('')
  })
})
