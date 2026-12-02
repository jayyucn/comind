import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import { normalizeTextRange, planTextRangeClip, snapTextRangeToUnits, textRangeIncludesBlockType, textRangeToText } from './text-range'
import { useRelationshipTypes } from '../composables/useRelationshipTypes'
import { cleanupRelationshipTypes } from '../../tests/core-client'
import type { Block } from '../types/block'
import type { RenderSegment } from '../wasm/types'
import type { BlockOffset, TextRange } from './text-range'

function makeBlock(overrides: Partial<Block> & Pick<Block, 'id' | 'content'>): Block {
  return {
    pageId: 'page-1',
    parentId: null,
    pos: 1000,
    type: 'text',
    format: {},
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  } as Block
}

/** 便捷：构造同页、按 pos 顺序排列的顶层 block 列表 */
function blocks(items: Array<{ id: string; content: string; type?: Block['type']; parentId?: string | null; pos?: number }>): Block[] {
  return items.map((it, i) =>
    makeBlock({
      id: it.id,
      content: it.content,
      type: it.type ?? 'text',
      parentId: it.parentId ?? null,
      pos: it.pos ?? (i + 1) * 1000,
    })
  )
}

function offset(blockId: string, offset: number): BlockOffset {
  return { blockId, offset }
}

function range(anchor: BlockOffset, head: BlockOffset): TextRange {
  return { anchor, head }
}

describe('textRangeToText', () => {
  test('单块内部分选区：只复制 [start,end) 切片', () => {
    const bs = blocks([{ id: 'a', content: 'Hello World' }])
    expect(textRangeToText(bs, range(offset('a', 0), offset('a', 5)))).toBe('Hello')
  })

  test('跨多块：首块尾段 + 中间整块 + 末块前段，块间换行', () => {
    const bs = blocks([
      { id: 'a', content: 'aaa' },
      { id: 'b', content: 'bbb' },
      { id: 'c', content: 'ccc' },
    ])
    expect(textRangeToText(bs, range(offset('a', 1), offset('c', 2)))).toBe('aa\nbbb\ncc')
  })

  test('反向拖拽（anchor 在 head 之后）归一化为同一结果', () => {
    const bs = blocks([
      { id: 'a', content: 'aaa' },
      { id: 'b', content: 'bbb' },
      { id: 'c', content: 'ccc' },
    ])
    const forward = textRangeToText(bs, range(offset('a', 1), offset('c', 2)))
    const backward = textRangeToText(bs, range(offset('c', 2), offset('a', 1)))
    expect(backward).toBe(forward)
    expect(backward).toBe('aa\nbbb\ncc')
  })

  test('中间含 image/code/heading 块时按其 content 表示输出', () => {
    const bs = blocks([
      { id: 'a', content: 'start' },
      { id: 'img', content: '![alt](url)', type: 'image' },
      { id: 'code', content: 'const x = 1', type: 'code' },
      { id: 'h', content: '# Title', type: 'text' },
      { id: 'z', content: 'end' },
    ])
    expect(textRangeToText(bs, range(offset('a', 0), offset('z', 3)))).toBe(
      'start\n![alt](url)\nconst x = 1\n# Title\nend'
    )
  })

  test('端点落在图片块上：图片整块输出（偏移无意义，与删除口径一致）', () => {
    const bs = blocks([
      { id: 'a', content: 'hello' },
      { id: 'img', content: '![alt](url)', type: 'image' },
    ])
    expect(textRangeToText(bs, range(offset('a', 2), offset('img', 0)))).toBe('llo\n![alt](url)')
  })

  test('offset 落在块边界（0 / content.length）时行为正确', () => {
    const bs = blocks([
      { id: 'a', content: 'aaa' },
      { id: 'b', content: 'bbb' },
    ])
    // 首块从头、末块到结尾
    expect(textRangeToText(bs, range(offset('a', 0), offset('b', 3)))).toBe('aaa\nbbb')
    // 首块 offset 越界（>length）被 clamp 到末尾
    expect(textRangeToText(bs, range(offset('a', 99), offset('b', 0)))).toBe('\n')
  })

  test('空范围（anchor == head 且同 offset）输出空串', () => {
    const bs = blocks([{ id: 'a', content: 'Hello' }])
    expect(textRangeToText(bs, range(offset('a', 2), offset('a', 2)))).toBe('')
  })

  test('单块反向（head offset < anchor offset）仍按大小切片', () => {
    const bs = blocks([{ id: 'a', content: 'abcdef' }])
    expect(textRangeToText(bs, range(offset('a', 5), offset('a', 1)))).toBe('bcde')
  })
})

describe('normalizeTextRange', () => {
  test('嵌套块按预序文档序归一化，中间整块含子树', () => {
    // 根块（parentId=null）→ a → b(子) → c → d
    const bs = [
      makeBlock({ id: 'root', content: 'Title', parentId: null, pos: 0 }),
      ...blocks([
        { id: 'a', content: 'aaa', parentId: 'root', pos: 1000 },
        { id: 'b', content: 'bbb', parentId: 'a', pos: 1000 },
        { id: 'c', content: 'ccc', parentId: 'root', pos: 2000 },
        { id: 'd', content: 'ddd', parentId: 'root', pos: 3000 },
      ]),
    ]

    const norm = normalizeTextRange(bs, range(offset('a', 1), offset('d', 1)))
    expect(norm.start).toEqual({ blockId: 'a', offset: 1 })
    expect(norm.end).toEqual({ blockId: 'd', offset: 1 })
    expect(norm.middleBlockIds).toEqual(['b', 'c'])
  })

  test('根块（parentId=null）不落入选区范围', () => {
    const bs = [
      makeBlock({ id: 'root', content: 'Title', parentId: null, pos: 0 }),
      ...blocks([
        { id: 'a', content: 'aaa', parentId: 'root', pos: 1000 },
        { id: 'b', content: 'bbb', parentId: 'root', pos: 2000 },
      ]),
    ]
    expect(textRangeToText(bs, range(offset('a', 0), offset('b', 3)))).toBe('aaa\nbbb')
  })

  test('顶层块 parentId 指向不在列表中的根块时仍正确（根块已过滤）', () => {
    // 调用方已过滤根块：顶层块的 parentId 指向不在此列表的 'root'
    const bs = blocks([
      { id: 'a', content: 'aaa', parentId: 'root', pos: 1000 },
      { id: 'b', content: 'bbb', parentId: 'root', pos: 2000 },
      { id: 'c', content: 'ccc', parentId: 'root', pos: 3000 },
    ])
    expect(textRangeToText(bs, range(offset('a', 1), offset('c', 2)))).toBe('aa\nbbb\ncc')
  })

  test('反向拖拽时 start/end 按文档序交换', () => {
    const bs = blocks([
      { id: 'a', content: 'aaa' },
      { id: 'b', content: 'bbb' },
    ])
    const norm = normalizeTextRange(bs, range(offset('b', 0), offset('a', 0)))
    expect(norm.start).toEqual({ blockId: 'a', offset: 0 })
    expect(norm.end).toEqual({ blockId: 'b', offset: 0 })
    expect(norm.middleBlockIds).toEqual([])
  })

  test('同块内 offset 颠倒时 normalizeTextRange 也归一化 start<=end', () => {
    const bs = blocks([{ id: 'a', content: 'abcdef' }])
    const norm = normalizeTextRange(bs, range(offset('a', 5), offset('a', 1)))
    expect(norm.start).toEqual({ blockId: 'a', offset: 1 })
    expect(norm.end).toEqual({ blockId: 'a', offset: 5 })
    expect(norm.middleBlockIds).toEqual([])
  })
})

/**
 * #93：端点偏移来自界面渲染文本（隐藏了类型名 / target），
 * 切片切的是存储原文（encoded）—— 必须先换算再切。
 */
describe('textRangeToText — 渲染偏移 → encoded 偏移（#93）', () => {
  beforeEach(async () => {
    await cleanupRelationshipTypes()
    const { _resetForTest, load } = useRelationshipTypes()
    _resetForTest()
    await load()
  })

  afterEach(async () => {
    await cleanupRelationshipTypes()
    const { _resetForTest } = useRelationshipTypes()
    _resetForTest()
  })

  const textSeg = (start: number, end: number): RenderSegment => ({ type: 'text', start, end })

  /** Rust 把 `((is-a))[[项目A]]` 整体作为一个 typed_link 段吐出 */
  const typedLinkSeg = (start: number, end: number): RenderSegment => ({
    type: 'typed_link',
    start,
    end,
    target_page_title: '项目A',
    display_text: '项目A',
    relationship_type: 'is-a',
    rel_label: '是一个',
    rel_color: '#888888',
  })

  const linkSeg = (start: number, end: number, display: string): RenderSegment => ({
    type: 'link',
    start,
    end,
    target_page_title: '项目A',
    display_text: display,
  })

  test('端点块含 typed_link：端点落在标记之后的普通文字上，按存储原文切片', () => {
    // 存储 `前((is-a))[[项目A]]尾`（17 字），渲染 `前((是一个))[[项目A]]尾`（16 字）
    const bs = [
      makeBlock({
        id: 'a',
        content: '前((is-a))[[项目A]]尾',
        renderSegments: [textSeg(0, 1), typedLinkSeg(1, 16), textSeg(16, 17)],
      }),
      makeBlock({ id: 'b', content: 'bbb' }),
    ]
    // 渲染偏移 15 = 「尾」之前 → encoded 16
    expect(textRangeToText(bs, range(offset('a', 15), offset('b', 3)))).toBe('尾\nbbb')
  })

  test('同块内端点落在标记之前的普通文字上：按累积渲染长度换算', () => {
    const bs = [
      makeBlock({
        id: 'a',
        content: '前((is-a))[[项目A]]尾',
        renderSegments: [textSeg(0, 1), typedLinkSeg(1, 16), textSeg(16, 17)],
      }),
    ]
    // 渲染偏移 15 → encoded 16
    expect(textRangeToText(bs, range(offset('a', 0), offset('a', 15)))).toBe('前((is-a))[[项目A]]')
  })

  test('端点块含带别名的 link：display_text 比存储短，同样按存储原文切片', () => {
    // 存储 `x[[项目A|别名]]y`（12 字），渲染 `x[[别名]]y`（8 字）
    const bs = [
      makeBlock({
        id: 'a',
        content: 'x[[项目A|别名]]y',
        renderSegments: [textSeg(0, 1), linkSeg(1, 11, '别名'), textSeg(11, 12)],
      }),
    ]
    // 渲染偏移 7 = 「y」之前 → encoded 11
    expect(textRangeToText(bs, range(offset('a', 0), offset('a', 7)))).toBe('x[[项目A|别名]]')
  })

  test('别名链接落在 text 段内（Rust 未生成 link 段）时同样正确', () => {
    // 存储 `x[[项目A|别名]]y`（12 字），渲染 `x[[别名]]y`（8 字）
    const bs = [
      makeBlock({
        id: 'a',
        content: 'x[[项目A|别名]]y',
        renderSegments: [textSeg(0, 12)],
      }),
    ]
    // 渲染偏移 7 = 「y」之前 → encoded 11
    expect(textRangeToText(bs, range(offset('a', 0), offset('a', 7)))).toBe('x[[项目A|别名]]')
  })

  test('无 renderSegments 的纯文本块：行为与改动前一致', () => {
    const bs = blocks([{ id: 'a', content: 'aaa' }])
    expect(textRangeToText(bs, range(offset('a', 0), offset('a', 2)))).toBe('aa')
    expect(textRangeToText(bs, range(offset('a', 99), offset('a', 0)))).toBe('aaa')
  })
})

/**
 * 文本选区端点吸附出 inline 原子单元（回归：真机右→左拖到 chip 中间按 Backspace 留 `#任`）。
 *
 * 渲染文本 `这是测试任务 #任务 后面的文字` 的偏移：
 * 0..5 `这是测试任务`、6 空格、**7..9 `#任务`**、10 空格、11..15 `后面的文字`。
 * 故 chip 单元 = [7, 10)，端点落在 (7, 10) 开区间内即算「切到 chip 中间」。
 */
describe('snapTextRangeToUnits', () => {
  const CONTENT = '这是测试任务 #任务 后面的文字'
  const TAG_UNITS = (blockId: string) => (blockId === 'a' ? [{ start: 7, end: 10 }] : [])

  test('反向拖拽：head 落在 chip 内部 → 吸附到 chip 起点（整 chip 入选）', () => {
    // 真机现场：anchor 13（chip 右侧）→ head 9（`务` 之前），原来切出 "务 后面"
    const bs = blocks([{ id: 'a', content: CONTENT }])
    const snapped = snapTextRangeToUnits(bs, range(offset('a', 13), offset('a', 9)), TAG_UNITS)
    expect(snapped.head.offset).toBe(7)
    expect(snapped.anchor.offset).toBe(13) // anchor 不碰单元，保持不动
  })

  test('正向拖拽：head 落在 chip 内部 → 吸附到 chip 终点', () => {
    const bs = blocks([{ id: 'a', content: CONTENT }])
    const snapped = snapTextRangeToUnits(bs, range(offset('a', 6), offset('a', 9)), TAG_UNITS)
    expect(snapped.head.offset).toBe(10)
    expect(snapped.anchor.offset).toBe(6)
  })

  test('两端都落在同一 chip 内部 → 整 chip 入选', () => {
    const bs = blocks([{ id: 'a', content: CONTENT }])
    const snapped = snapTextRangeToUnits(bs, range(offset('a', 8), offset('a', 9)), TAG_UNITS)
    expect(snapped.anchor.offset).toBe(7)
    expect(snapped.head.offset).toBe(10)
  })

  test('方向性保留：反向选区吸附后 anchor 仍是靠后的那端', () => {
    const bs = blocks([{ id: 'a', content: CONTENT }])
    const snapped = snapTextRangeToUnits(bs, range(offset('a', 9), offset('a', 6)), TAG_UNITS)
    expect(snapped.anchor.offset).toBe(10) // anchor 原在 head 之后，仍是 end 端点
    expect(snapped.head.offset).toBe(6)
  })

  test('端点不碰 chip → 原样返回（同一引用，不做无谓改动）', () => {
    const bs = blocks([{ id: 'a', content: CONTENT }])
    const original = range(offset('a', 10), offset('a', 13))
    expect(snapTextRangeToUnits(bs, original, TAG_UNITS)).toBe(original)
  })

  test('选区已完整包含 chip → 不收窄、原样返回', () => {
    const bs = blocks([{ id: 'a', content: CONTENT }])
    const original = range(offset('a', 6), offset('a', 11))
    expect(snapTextRangeToUnits(bs, original, TAG_UNITS)).toBe(original)
  })

  test('折叠端点落在 chip 内（无内容可删）→ 不凭空造出选区', () => {
    const bs = blocks([{ id: 'a', content: CONTENT }])
    const original = range(offset('a', 8), offset('a', 8))
    expect(snapTextRangeToUnits(bs, original, TAG_UNITS)).toBe(original)
  })

  test('多个 chip：两端各自吸附到所在单元外侧', () => {
    // `#任务 x #日常`：chip1 [0,3)、chip2 [6,9)
    const bs = blocks([{ id: 'a', content: '#任务 x #日常' }])
    const units = () => [{ start: 0, end: 3 }, { start: 6, end: 9 }]
    const snapped = snapTextRangeToUnits(bs, range(offset('a', 1), offset('a', 7)), units)
    expect(snapped.anchor.offset).toBe(0)
    expect(snapped.head.offset).toBe(9)
  })

  test('跨块：末块端点落在 chip 内同样吸附', () => {
    const bs = blocks([
      { id: 'a', content: 'aaa' },
      { id: 'b', content: CONTENT },
    ])
    // 末块端点 = end 端点 → 外扩到 chip 终点
    const snapped = snapTextRangeToUnits(bs, range(offset('a', 1), offset('b', 9)), (id) =>
      id === 'b' ? [{ start: 7, end: 10 }] : [],
    )
    expect(snapped.anchor.offset).toBe(1)
    expect(snapped.head.offset).toBe(10) // 整 chip 入选
  })
})

describe('textRangeIncludesBlockType', () => {
  const bs = blocks([
    { id: 'a', content: 'aaa' },
    { id: 'code', content: 'const x = 1;', type: 'code' },
    { id: 'c', content: 'ccc' },
  ])

  test('单块选区在代码块内 → true', () => {
    expect(textRangeIncludesBlockType(bs, range(offset('code', 1), offset('code', 5)), 'code')).toBe(true)
  })

  test('跨块选区首尾都不是代码块但中间是 → true', () => {
    expect(textRangeIncludesBlockType(bs, range(offset('a', 1), offset('c', 2)), 'code')).toBe(true)
  })

  test('端点落在代码块上 → true', () => {
    expect(textRangeIncludesBlockType(bs, range(offset('a', 1), offset('code', 3)), 'code')).toBe(true)
  })

  test('选区不含代码块 → false', () => {
    const onlyText = blocks([{ id: 'a', content: 'aaa' }, { id: 'c', content: 'ccc' }])
    expect(textRangeIncludesBlockType(onlyText, range(offset('a', 1), offset('c', 2)), 'code')).toBe(false)
  })

  test('查其它类型时代码块不算命中', () => {
    expect(textRangeIncludesBlockType(bs, range(offset('a', 1), offset('c', 2)), 'query')).toBe(false)
  })
})

describe('planTextRangeClip — 文本选区的复制单元（整块引用 + 文本片段）', () => {
  function shape(plan: ReturnType<typeof planTextRangeClip>): string[] {
    return plan.units.map(u => (u.kind === 'ref' ? `ref:${u.blockId}` : `text:${u.node.content}`))
  }

  test('纯文本跨块选区：首块尾段 + 中间整块 + 末块首段，全是内联片段', () => {
    const bs = blocks([
      { id: 'a', content: 'aaa' },
      { id: 'b', content: 'bbb' },
      { id: 'c', content: 'ccc' },
    ])
    const plan = planTextRangeClip(bs, range(offset('a', 1), offset('c', 2)))
    expect(shape(plan)).toEqual(['text:aa', 'text:bbb', 'text:cc'])
    expect(plan.wholeBlockIds).toEqual([])
  })

  test('选区里的非 text 块整块按 id 引用，端点偏移对它不起作用', () => {
    const bs = blocks([
      { id: 'a', content: 'start' },
      { id: 'img', content: '![alt](url)', type: 'image' },
      { id: 'code', content: 'const x = 1', type: 'code' },
      { id: 'z', content: 'end' },
    ])
    const plan = planTextRangeClip(bs, range(offset('a', 2), offset('z', 1)))
    expect(shape(plan)).toEqual(['text:art', 'ref:img', 'ref:code', 'text:e'])
    expect(plan.wholeBlockIds).toEqual(['img', 'code'])
  })

  test('端点落在非 text 块上：该块整块入选（与表格/图片的删除口径一致）', () => {
    const bs = blocks([
      { id: 'a', content: 'hello' },
      { id: 'table', content: '', type: 'table' },
    ])
    // 末点落在表格「第 3 个字符」：表格没有可切的字符，整块引用
    expect(shape(planTextRangeClip(bs, range(offset('a', 2), offset('table', 3))))).toEqual(['text:llo', 'ref:table'])
    // 首点落在表格上（反向拖拽）归一化后与正向同序
    expect(shape(planTextRangeClip(bs, range(offset('table', 1), offset('a', 2))))).toEqual(['text:llo', 'ref:table'])
    // 同一块内划选非 text 块：单个引用
    expect(shape(planTextRangeClip(bs, range(offset('table', 0), offset('table', 2))))).toEqual(['ref:table'])
  })

  test('反向拖拽与正向得到同一份单元序列', () => {
    const bs = blocks([
      { id: 'a', content: 'aaa' },
      { id: 't', content: '', type: 'table' },
      { id: 'c', content: 'ccc' },
    ])
    const forward = planTextRangeClip(bs, range(offset('a', 1), offset('c', 2)))
    const backward = planTextRangeClip(bs, range(offset('c', 2), offset('a', 1)))
    expect(shape(backward)).toEqual(shape(forward))
  })

  test('空白片段不产出（与外部纯文本解析跳过空行一致），空选区无单元', () => {
    const bs = blocks([
      { id: 'a', content: '   ' },
      { id: 't', content: '', type: 'table' },
      { id: 'z', content: 'end' },
    ])
    expect(shape(planTextRangeClip(bs, range(offset('a', 0), offset('z', 0))))).toEqual(['ref:t'])
    expect(shape(planTextRangeClip(bs, range(offset('z', 1), offset('z', 1))))).toEqual([])
  })

  test('文本片段保留切片范围内的行内格式与块级格式，不带字段与子块', () => {
    const bs = [
      makeBlock({
        id: 'a',
        content: 'abcdef',
        format: {
          paragraphStyle: 'callout',
          inlineMarks: [
            { start: 1, end: 3, bold: true },
            { start: 4, end: 6, color: '--tag-color-2' },
          ],
        },
      }),
    ]
    const plan = planTextRangeClip(bs, range(offset('a', 2), offset('a', 5)))
    const node = plan.units[0]!.kind === 'inline' ? plan.units[0]!.node : null
    expect(node?.content).toBe('cde')
    expect(node?.id).toBeUndefined()
    expect(node?.type).toBe('text')
    expect(node?.properties).toBeNull()
    expect(node?.children).toEqual([])
    expect(node?.format?.paragraphStyle).toBe('callout')
    // [1,3) bold 被切成 [0,1)；[4,6) 文字色被切成 [2,3)
    expect(node?.format?.inlineMarks).toEqual([
      { start: 0, end: 1, bold: true },
      { start: 2, end: 3, color: '--tag-color-2' },
    ])
  })
})
