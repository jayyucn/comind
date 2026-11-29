import type { Editor } from '@tiptap/vue-3'

import { TASK_PRIORITY_ICONS, TASK_STATUS_ICONS } from '../components/Icons'
import { createTableData } from '../services/table-model'
import { TemplateRenderer } from '../services/template-renderer'
import { useBlockStore } from '../stores/blocks'
import { useEditorStore } from '../stores/editor'
import { usePageStore } from '../stores/pages'
import type { Command, CommandProps } from '../types/command'
import { assetStorage } from '../utils/asset'
import { calloutFormatPatch, DEFAULT_CALLOUT_TONE } from '../utils/callout'
import { openImageFileDialog } from '../utils/imagePicker'
import { WEB_LINK_TYPE, webLinkUrlOf } from '../utils/web-link'
import { webLinkChipMarkdown } from '../utils/web-link-chip'
import { parseParagraphStyle } from './useContentRenderer'
import { useTemplateRegistry } from './useTemplateRegistry'

/**
 * 格式化日期为 YYYY-MM-DD
 */
function formatDate(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * 插入当前时间
 */
function insertTime({ editor, range }: CommandProps) {
  const now = new Date()
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  editor.chain()
    .deleteRange(range)
    .insertContent(time)
    .focus()
    .run()
}

/**
 * 打开 DateTimePicker 面板，用于 /schedule、/deadline 和 /date 命令
 * 确认后插入 @ISO[emoji][|recurrence|lead] 格式
 */
function openDatePickerForKind(kind: 'ref' | 'schedule' | 'deadline') {
  return ({ editor: _editor, range, blockId }: CommandProps) => {
    const editorStore = useEditorStore()
    const today = formatDate(new Date())
    
    // 打开 DateTimePickerPanel，设置默认值
    editorStore.openDateRefEditor({
      blockId: blockId ?? null,
      from: range.from,
      to: range.to,
      source: 'editor',
      kind,
      iso: today,
      recurrence: 'none',
      position: { x: 0, y: 0 }, // 实际位置由 SlashCommandMenu 或 Block.vue 设置
    })
  }
}

/**
 * 插入格式包裹（粗体/斜体/高亮/代码）
 */
function insertFormat(mark: string, placeholder = '|') {
  return ({ editor, range }: CommandProps) => {
    const { from, to } = editor.state.selection
    const selectedText = editor.state.doc.textBetween(from, to)

    if (selectedText) {
      editor.chain()
        .deleteRange(range)
        .insertContent(`${mark}${selectedText}${mark}`)
        .focus()
        .run()
    } else {
      const beforePlaceholder = mark + placeholder + mark
      const cursorPos = range.from + mark.length
      editor.chain()
        .deleteRange(range)
        .insertContent(beforePlaceholder)
        .setTextSelection({ from: cursorPos, to: cursorPos + placeholder.length })
        .focus()
        .run()
    }
  }
}

/**
 * 在行首插入标题
 */
function insertHeadingAtLineStart(editor: Editor, level: number) {
  const { $from } = editor.state.selection
  const lineStart = $from.start()
  const originalCursorPos = $from.pos

  const headingPrefix = '#'.repeat(level) + ' '

  const lineContent = editor.state.doc.textBetween(lineStart, editor.state.doc.content.size)
  const existingHeading = lineContent.match(/^#{1,6}\s+/)

  if (existingHeading) {
    const existingLength = existingHeading[0].length
    const newCursorPos = originalCursorPos - existingLength + headingPrefix.length
    editor.chain()
      .deleteRange({ from: lineStart, to: lineStart + existingLength })
      .insertContentAt(lineStart, headingPrefix)
      .setTextSelection(newCursorPos)
      .focus()
      .run()
  } else {
    const newCursorPos = originalCursorPos + headingPrefix.length
    editor.chain()
      .insertContentAt(lineStart, headingPrefix)
      .setTextSelection(newCursorPos)
      .focus()
      .run()
  }
}

/**
 * 插入代码块
 *
 * 切类型前必须以**编辑器当前正文**显式落库：打字走 `Editor.vue` 的 300ms 防抖保存，
 * 切换到 code 会立刻卸载那个 TipTap 编辑器（`onBeforeUnmount` → `cancelDebouncedSave`），
 * 刚被 `deleteRange` 删掉 `/code` 的正文随之丢弃，store 里仍是命令原文 ——
 * 代码块（`CodeMirrorEditor`）以 `props.content` 初始化，就会把 `/code` 吃进代码块。
 */
async function insertCodeBlock({ editor, range, blockId }: CommandProps) {
  // 删除斜杠命令文本
  editor.chain()
    .deleteRange(range)
    .focus()
    .run()

  if (!blockId) return

  const blockStore = useBlockStore()
  const live = editor.getText()
  if (blockStore.getBlock(blockId)?.content !== live) {
    await blockStore.updateBlockContent(blockId, live)
  }

  // 切换到 code block 类型
  await blockStore.updateBlockType(blockId, 'code')
}

/**
 * 插入行内代码（markdown 单反引号语义）
 *
 * 走 TipTap 的 `code` mark（StarterKit 内置，自带 `` `x` `` 输入规则）：正文里不落反引号字面，
 * 与加粗/斜体共用 `format.inlineMarks` 这一套单一真源，渲染态由 `wrapInlineHtml` 输出 `<code>`。
 * 命令文本已由 `executeCommand` 删除并把光标放回 `/` 原位，这里只把 mark 套到光标处：
 * 空选区 ⇒ stored mark（接着输入的字直接是代码），有选区 ⇒ 整段转代码。
 */
function insertInlineCode({ editor }: CommandProps) {
  editor.chain().setCode().focus().run()
}

/**
 * `/highlight` — 把当前块设为高亮块（ADR-0063 D2），而不是插入 `^^` 字面量。
 *
 * 高亮与段落样式互斥（D4）：设高亮前先把正文前缀降为普通文本，标题 / 列表
 * 不能同时是高亮。前缀在活动编辑器里改（与 `/h1`、菜单切样式同一手法），
 * 再通过活动块的同步出口落库 —— 行内格式偏移与关系标记编码由编辑器自己算。
 */
async function insertCallout({ editor, blockId }: CommandProps) {
  if (!blockId) return

  const blockStore = useBlockStore()
  const block = blockStore.getBlock(blockId)
  if (!block) return

  const live = editor.getText()
  const paragraph = parseParagraphStyle(live, { allowEmptyTitle: true, format: block.format })

  if (paragraph.prefixLength > 0) {
    const prevPos = editor.state.selection.from
    const cursor = Math.min(Math.max(1, prevPos - paragraph.prefixLength), paragraph.title.length + 1)
    editor.chain()
      .deleteRange({ from: 1, to: 1 + paragraph.prefixLength })
      .setTextSelection(cursor)
      .focus()
      .run()
  }

  // `/highlight` 文本与刚降级的前缀只存在于编辑器里（打字保存走 300ms 防抖），
  // 不先同步就会被随后的 format 保存盖掉。
  await useEditorStore().flushActiveContent(blockId)

  const nextFormat: Record<string, unknown> = calloutFormatPatch(DEFAULT_CALLOUT_TONE)
  if (block.format?.type === 'heading') {
    // 模板遗留的标题声明也活在 format 里；不清会让目录仍把这个高亮块当标题
    nextFormat.type = undefined
    nextFormat.level = undefined
  }
  await blockStore.updateBlockFormat(blockId, nextFormat)
}

/**
 * 插入页面引用链接
 */
function insertPageRef({ editor, range }: CommandProps) {
  editor.chain()
    .deleteRange(range)
    .insertContent('[[]]')
    .setTextSelection(range.from + 2)
    .focus()
    .run()
}

/**
 * 插入标签（# 页面链接）
 */
function insertTag({ editor, range }: CommandProps) {
  editor.chain()
    .deleteRange(range)
    .insertContent('#')
    .focus()
    .run()
}

/**
 * 插入 Image Block（ADR-0037 D2）
 *
 * 选中命令（回车）后立即打开系统文件选择器：
 * - 确认：保存 asset → 写 content → 切 image 类型 → 取消激活（始终渲染态）
 * - 取消：仅删去 /image 文本，块保持为空文本块
 */
async function insertImage({ editor, range, blockId }: CommandProps) {  // 先删去 /image 文本；取消后块即保持为空文本块
  editor.chain()
    .deleteRange(range)
    .focus()
    .run()

  if (!blockId) return

  // 必须在同步手势栈内调用，函数体内无 await（见 imagePicker 注释）
  const file = await openImageFileDialog()
  if (!file) return // 取消：不转换类型，块保持空文本块

  const asset = await assetStorage.save(file)
  const content = `![${asset.name}](asset://${asset.id})`

  const blockStore = useBlockStore()
  const editorStore = useEditorStore()
  await blockStore.updateBlockType(blockId, 'image')
  await blockStore.updateBlockContent(blockId, content)
  editorStore.deactivateBlock()
}

/**
 * `/web` 转为网页链接块（ADR-0066）。
 *
 * 块正文就是 URL：原文本来就是一个网址则保留，否则清空 —— 不吞掉用户已经写下的文字。
 * 转换后直接激活，让用户在行内输入框里粘贴网址（本块没有块编辑器，`focus` 由组件实现）。
 */
async function insertWebLink({ editor, range, blockId }: CommandProps) {
  editor.chain()
    .deleteRange(range)
    .focus()
    .run()

  if (!blockId) return

  const blockStore = useBlockStore()
  const editorStore = useEditorStore()
  const url = webLinkUrlOf(blockStore.getBlock(blockId)?.content)
  if (!url) return

  // ADR-0067：链接 chip 是 text 块正文的 markdown 片段；粘贴整段 URL 会自动转 chip，
  // 命令主要服务「已写好 URL 的文本块就地转 chip」。
  await blockStore.updateBlockContent(
    blockId,
    webLinkChipMarkdown(new URL(url).hostname.replace(/^www\./, ''), url),
  )
  editorStore.activateBlock(blockId)
}

/**
 * 插入表格块（P0）
 *
 * - 空内容且无子块：就地转换当前块为 table（斜杠文本已由菜单清除）
 * - 其余情况：保留文本与子块，在完整子树之后插入兄弟表格块
 * - 根块（页面根 / BlockModal 根）不能有兄弟：新表作为其子块
 */
async function insertTable({ editor, blockId }: CommandProps) {
  if (!blockId) return

  const blockStore = useBlockStore()
  const editorStore = useEditorStore()
  const anchor = blockStore.getBlock(blockId)
  if (!anchor) return

  const text = editor.getText().trim()
  const hasChildren = blockStore.getChildren(blockId).length > 0
  const tableFormat = { table: createTableData() }

  if (text === '' && !hasChildren) {
    await blockStore.updateBlockContent(blockId, '')
    await blockStore.updateBlockType(blockId, 'table')
    await blockStore.updateBlockFormat(blockId, tableFormat)
    editorStore.activateBlock(blockId)
    return
  }

  const isRoot = anchor.parentId === null || anchor.id === editorStore.blockModalBlockId
  if (isRoot) {
    await blockStore.createBlock({
      pageId: anchor.pageId,
      parentId: anchor.id,
      content: '',
      type: 'table',
      format: tableFormat,
    })
    return
  }

  const created = await blockStore.insertAtPosition(
    anchor.pageId,
    anchor.parentId,
    '',
    anchor,
    [],
    false,
    tableFormat,
  )
  await blockStore.updateBlockType(created.id, 'table')
}

/**
 * 插入查询块（块内嵌查询页外壳，数据源为全量块，每块独立命名空间）
 *
 * - 空内容且无子块：就地转换当前块为 query（斜杠文本已由菜单清除）
 * - 其余情况：保留文本与子块，在完整子树之后插入兄弟查询块
 * - 根块（页面根 / BlockModal 根）不能有兄弟：新块作为其子块
 */
async function insertQuery({ editor, blockId }: CommandProps) {
  if (!blockId) return

  const blockStore = useBlockStore()
  const editorStore = useEditorStore()
  const anchor = blockStore.getBlock(blockId)
  if (!anchor) return

  const text = editor.getText().trim()
  const hasChildren = blockStore.getChildren(blockId).length > 0

  if (text === '' && !hasChildren) {
    await blockStore.updateBlockContent(blockId, '')
    await blockStore.updateBlockType(blockId, 'query')
    editorStore.activateBlock(blockId)
    return
  }

  const isRoot = anchor.parentId === null || anchor.id === editorStore.blockModalBlockId
  if (isRoot) {
    await blockStore.createBlock({
      pageId: anchor.pageId,
      parentId: anchor.id,
      content: '',
      type: 'query',
    })
    return
  }

  const created = await blockStore.insertAtPosition(
    anchor.pageId,
    anchor.parentId,
    '',
    anchor,
    [],
    false,
  )
  await blockStore.updateBlockType(created.id, 'query')
}

/**
 * `/divider` — 插入纯视觉章节断点（content 为空、无编辑态）。
 *
 * 与 `/table`、`/query` 同一口径：空且无子块的块就地转换，其余情况在整棵子树之后
 * 新建兄弟块；根块没有兄弟，新分割线作为其子块。转换后不激活 —— 它没有编辑器。
 */
async function insertDivider({ editor, blockId }: CommandProps) {
  if (!blockId) return

  const blockStore = useBlockStore()
  const editorStore = useEditorStore()
  const anchor = blockStore.getBlock(blockId)
  if (!anchor) return

  // 同位置不连续两块：上下紧邻已是分割线时不再新增，直接选中那一条
  const adjacent = [blockStore.findPreviousVisibleBlock(blockId), blockStore.findNextVisibleBlock(blockId)]
    .find(b => b?.type === 'divider')
  if (adjacent) {
    editorStore.deactivateBlock()
    editorStore.requestBlockSelection(adjacent.id)
    return
  }

  const text = editor.getText().trim()
  const hasChildren = blockStore.getChildren(blockId).length > 0

  const isRoot = anchor.parentId === null || anchor.id === editorStore.blockModalBlockId
  // 结构约束：分割线不能是文档首块 —— 首块就地转会让线上无标题/首段可落。
  // 首块输入 `/divider` 改为「在其后插入」，原块保留为段落。
  const isFirstBlock = blockStore.isFirstDocumentBlock(blockId)

  if (text === '' && !hasChildren && !isRoot && !isFirstBlock) {
    await blockStore.updateBlockContent(blockId, '')
    await blockStore.updateBlockType(blockId, 'divider')
    editorStore.deactivateBlock()
    editorStore.requestBlockSelection(blockId)
    return
  }

  if (isRoot) {
    const created = await blockStore.createBlock({
      pageId: anchor.pageId,
      parentId: anchor.id,
      content: '',
      type: 'divider',
    })
    editorStore.requestBlockSelection(created.id)
    return
  }

  const created = await blockStore.insertAtPosition(
    anchor.pageId,
    anchor.parentId,
    '',
    anchor,
    [],
    false,
  )
  await blockStore.updateBlockType(created.id, 'divider')
  editorStore.requestBlockSelection(created.id)
}

/**
 * MVP 命令列表（18 个）
 */
export const commands: Command[] = [
  // 日期时间
  // `/today` `/tomorrow` `/yesterday` 已废弃，用户应使用 /date 或 /schedule
  // 保留 `/time` — 插入当前时间 HH:mm
  {
    id: 'time',
    name: 'Time',
    alias: ['时间'],
    group: '日期时间',
    icon: '⏰',
    action: insertTime
  },
  // `/date` — 打开 DateTimePicker 面板，插入 @YYYY-MM-DD（kind=ref，无 emoji）
  {
    id: 'date',
    name: 'Date',
    alias: ['日期', '日期选择', 'date-picker'],
    group: '日期时间',
    icon: '🗓️',
    action: openDatePickerForKind('ref'),
  },
  // `/schedule` — 打开 DateTimePicker 面板，插入 @ISO 📅
  {
    id: 'schedule',
    name: 'Schedule',
    alias: ['计划日期', 'sched'],
    group: '日期时间',
    icon: '📅',
    action: openDatePickerForKind('schedule'),
  },
  // `/deadline` — 打开 DateTimePicker 面板，插入 @ISO ⏰
  {
    id: 'deadline',
    name: 'Deadline',
    alias: ['截止日期', 'due'],
    group: '日期时间',
    icon: '⏰',
    action: openDatePickerForKind('deadline'),
  },

  // 任务状态（立即执行）
  {
    id: 'todo',
    name: 'Todo',
    alias: ['待办'],
    group: '任务',
    icon: TASK_STATUS_ICONS.Todo,
    action: () => {},
    fieldKey: 'status',
    fieldValue: 'Todo',
    immediate: true
  },
  {
    id: 'doing',
    name: 'Doing',
    alias: ['进行中'],
    group: '任务',
    icon: TASK_STATUS_ICONS.Doing,
    action: () => {},
    fieldKey: 'status',
    fieldValue: 'Doing',
    immediate: true
  },
  {
    id: 'done',
    name: 'Done',
    alias: ['完成'],
    group: '任务',
    icon: TASK_STATUS_ICONS.Done,
    action: () => {},
    fieldKey: 'status',
    fieldValue: 'Done',
    immediate: true
  },

  // 优先级（立即执行）
  {
    id: TASK_PRIORITY_ICONS.Urgent,
    name: 'Urgent',
    alias: ['重要紧急', 'urgent'],
    group: '属性',
    icon: TASK_PRIORITY_ICONS.Urgent,
    action: () => {},
    fieldKey: 'priority',
    fieldValue: 'Urgent',
    immediate: true
  },
  {
    id: TASK_PRIORITY_ICONS.High,
    name: 'High',
    alias: ['不重要但紧急', 'high'],
    group: '属性',
    icon: TASK_PRIORITY_ICONS.High,
    action: () => {},
    fieldKey: 'priority',
    fieldValue: 'High',
    immediate: true
  },
  {
    id: TASK_PRIORITY_ICONS.Medium,
    name: 'Medium',
    alias: ['重要但不紧急', 'medium'],
    group: '属性',
    icon: TASK_PRIORITY_ICONS.Medium,
    action: () => {},
    fieldKey: 'priority',
    fieldValue: 'Medium',
    immediate: true
  },
  {
    id: TASK_PRIORITY_ICONS.Low,
    name: 'Low',
    alias: ['不重要且不紧急', 'low'],
    group: '属性',
    icon: TASK_PRIORITY_ICONS.Low,
    action: () => {},
    fieldKey: 'priority',
    fieldValue: 'Low',
    immediate: true
  },
  // 属性编辑（打开编辑器）
  {
    id: 'status',
    name: 'Status',
    alias: ['状态', 's'],
    group: '属性',
    icon: '📋',
    action: () => {},
    fieldKey: 'status',
    openEditor: true
  },
  {
    id: 'priority',
    name: 'Priority',
    alias: ['优先级', 'p'],
    group: '属性',
    icon: '🔴',
    action: () => {},
    fieldKey: 'priority',
    openEditor: true
  },
  // 清除优先级（删除 priority 属性，由 SlashCommandMenu.vue 处理）
  {
    id: 'clear-priority',
    name: 'Clear priority',
    alias: ['清除优先级', '删除优先级', '无优先级', 'no-priority', 'remove-priority'],
    group: '属性',
    icon: '🚫',
    action: () => {},
    fieldKey: 'priority',
    clearFieldValue: true
  },
  // deadline 和 scheduled 已移至"日期时间"分组，作为 dateRef 插入命令
  // 不再作为属性命令（属性面板仍可设置 deadline/scheduled 属性）
  {
    id: 'project',
    name: 'Project',
    alias: ['项目', 'proj'],
    group: '属性',
    icon: '📁',
    action: () => {},
    fieldKey: 'project',
    openEditor: true,
    acceptArgument: true
  },
  {
    id: 'area',
    name: 'Area',
    alias: ['领域'],
    group: '属性',
    icon: '🌐',
    action: () => {},
    fieldKey: 'area',
    openEditor: true,
    acceptArgument: true
  },

  // 文本格式
  {
    id: 'bold',
    name: 'Bold',
    alias: ['粗体'],
    group: '文本格式',
    icon: '𝐁',
    action: insertFormat('**')
  },
  {
    id: 'italic',
    name: 'Italic',
    alias: ['斜体'],
    group: '文本格式',
    icon: '𝐼',
    action: insertFormat('*')
  },
  // `/highlight` = 高亮块（format.callout），字形对齐菜单里的统一高亮标识（灯泡）
  {
    id: 'highlight',
    name: 'Highlight',
    alias: ['高亮'],
    group: '文本格式',
    icon: '💡',
    action: insertCallout
  },
  // 代码块在前：键入 `/code` 时两者同为 name 前缀命中（score 相同），数组顺序即展示顺序，
  // 保持「/code 回车 = 代码块」的既有肌肉记忆；行内代码（`Code`）排其后按 ↓ 选。
  {
    id: 'code-block',
    name: 'Code block',
    alias: ['代码块'],
    group: '文本格式',
    icon: '📄',
    action: insertCodeBlock
  },
  // `/code` — 行内代码（单反引号语义，GitHub 渲染效果）
  {
    id: 'code',
    name: 'Code',
    alias: ['代码', '行内代码', 'inline-code'],
    group: '文本格式',
    icon: '💻',
    action: insertInlineCode
  },
  {
    id: 'h1',
    name: 'Heading 1',
    alias: ['h1', '标题1', '一级标题'],
    group: '文本格式',
    icon: 'H1',
    action: ({ editor }) => {
      insertHeadingAtLineStart(editor, 1)
    }
  },
  {
    id: 'h2',
    name: 'Heading 2',
    alias: ['h2', '标题2', '二级标题'],
    group: '文本格式',
    icon: 'H2',
    action: ({ editor }) => {
      insertHeadingAtLineStart(editor, 2)
    }
  },
  {
    id: 'h3',
    name: 'Heading 3',
    alias: ['h3', '标题3', '三级标题'],
    group: '文本格式',
    icon: 'H3',
    action: ({ editor }) => {
      insertHeadingAtLineStart(editor, 3)
    }
  },
  {
    id: 'h4',
    name: 'Heading 4',
    alias: ['h4', '标题4', '四级标题'],
    group: '文本格式',
    icon: 'H4',
    action: ({ editor }) => {
      insertHeadingAtLineStart(editor, 4)
    }
  },
  {
    id: 'h5',
    name: 'Heading 5',
    alias: ['h5', '标题5', '五级标题'],
    group: '文本格式',
    icon: 'H5',
    action: ({ editor }) => {
      insertHeadingAtLineStart(editor, 5)
    }
  },
  {
    id: 'h6',
    name: 'Heading 6',
    alias: ['h6', '标题6', '六级标题'],
    group: '文本格式',
    icon: 'H6',
    action: ({ editor }) => {
      insertHeadingAtLineStart(editor, 6)
    }
  },
  {
    id: 'image',
    name: 'Image',
    alias: ['image', '图片', 'img'],
    group: '文本格式',
    icon: '🖼️',
    action: insertImage,
    convertBlockType: 'image'
  },
  {
    id: 'web',
    name: 'Web link',
    alias: ['web', 'web-link', '网页链接', '链接卡片', 'link-card'],
    group: '文本格式',
    icon: '🔗',
    action: insertWebLink,
    convertBlockType: WEB_LINK_TYPE
  },
  {
    id: 'table',
    name: 'Table',
    alias: ['table', '表格', 'tbl'],
    group: '文本格式',
    icon: '▦',
    action: insertTable
  },
  {
    id: 'query',
    name: 'Query',
    alias: ['query', '查询', '查询块', 'qb'],
    group: '文本格式',
    icon: '🔍',
    action: insertQuery
  },
  {
    id: 'divider',
    name: 'Divider',
    alias: ['divider', '分割线', '分隔线'],
    group: '文本格式',
    icon: '—',
    action: insertDivider
  },
  {
    id: 'embed',
    name: 'Embed',
    alias: ['嵌入', '引用'],
    group: '文本格式',
    icon: '📌',
    action: () => {
      // 由 SlashCommandMenu.vue 特殊处理：打开全局 BlockSelector
    }
  },


  // 链接引用
  {
    id: 'page-ref',
    name: 'Page reference',
    alias: ['页面引用', 'link', '链接'],
    group: '链接引用',
    icon: '🔗',
    action: insertPageRef
  },
  {
    id: 'tag',
    name: 'Tag',
    alias: ['标签'],
    group: '链接引用',
    icon: '🏷️',
    action: insertTag
  },

  // 页面操作（占位，由 SlashCommandMenu 特殊处理）
  {
    id: 'search-page',
    name: 'Search or create page',
    alias: ['搜索页面', 'page'],
    group: '页面操作',
    icon: '🔍',
    action: () => {
      // 由 SlashCommandMenu.vue 特殊处理
    }
  },
  {
    id: 'field_value',
    name: 'Add property',
    alias: ['属性', 'prop'],
    group: '属性',
    icon: '🏷️',
    action: () => {
      // 由 SlashCommandMenu.vue 特殊处理
    }
  }
]

/**
 * 过滤命令（模糊匹配 + 排序）
 * 排序优先级：name前缀匹配 > alias前缀匹配 > name包含匹配 > alias包含匹配
 */
export function filterCommands(query: string, commandList: Command[] = commands): Command[] {
  if (!query) return commandList

  const lowerQuery = query.toLowerCase()

  const scored = commandList.map(cmd => {
    const name = cmd.name.toLowerCase()
    const alias = cmd.alias?.map(a => a.toLowerCase()) || []

    let score = Infinity

    // name 前缀匹配（最高优先级）
    if (name.startsWith(lowerQuery)) score = 0
    // alias 前缀匹配
    else if (alias.some(a => a.startsWith(lowerQuery))) score = 1
    // name 包含匹配
    else if (name.includes(lowerQuery)) score = 2
    // alias 包含匹配
    else if (alias.some(a => a.includes(lowerQuery))) score = 3

    return { cmd, score }
  })

  return scored
    .filter(item => item.score !== Infinity)
    .sort((a, b) => a.score - b.score)
    .map(item => item.cmd)
}

/**
 * 按分组组织命令
 */
export function groupCommands(commandList: Command[]): Map<string, Command[]> {
  const groups = new Map<string, Command[]>()

  commandList.forEach(cmd => {
    if (!groups.has(cmd.group)) {
      groups.set(cmd.group, [])
    }
    groups.get(cmd.group)!.push(cmd)
  })

  return groups
}

/**
 * 解析命令和参数（例如 "/deadline 2024-05-20" -> { command: deadlineCommand, argument: "2024-05-20" }）
 */
export function parseCommandInput(input: string): {
  command: Command | null,
  argument: string | null
} {
  const trimmedInput = input.trim()

  // 查找匹配的命令
  for (const cmd of commands) {
    // 检查命令名是否匹配
    const commandNames = [cmd.name.toLowerCase(), ...(cmd.alias?.map(a => a.toLowerCase()) || [])]

    for (const name of commandNames) {
      // 完全匹配或者匹配前缀（后面跟空格）
      if (trimmedInput === name || trimmedInput.startsWith(name + ' ')) {
        const argument = trimmedInput.slice(name.length).trim()
        return {
          command: cmd,
          argument: argument || null
        }
      }
    }
  }

  return { command: null, argument: null }
}

/**
 * Slash Commands composable
 */
export function useSlashCommands() {
  return {
    commands,
    filterCommands,
    groupCommands,
    parseCommandInput
  }
}

// ─── 模板命令（Plan B Task 2） ─────────────────────────────────

/**
 * 触发模板插入：清除斜杠命令文本 → 渲染 → 写入 blocksStore → 定位光标。
 * 由 SlashCommandMenu.vue 在 command.id 形如 `template:<id>` 时调用。
 */
export async function executeTemplateCommand(
  blockId: string | undefined,
  templateId: string,
  editorInstance: Editor,
  range: { from: number; to: number }
): Promise<void> {
  if (!blockId) return

  const registry = useTemplateRegistry()
  if (!registry.isLoaded.value) {
    await registry.loadAll()
  }
  const template = registry.getById(templateId)
  if (!template) {
    console.warn(`[executeTemplateCommand] Template not found: ${templateId}`)
    return
  }

  const blockStore = useBlockStore()
  const editorStore = useEditorStore()
  const anchor = blockStore.blocks.find(b => b.id === blockId)
  if (!anchor) {
    console.warn(`[executeTemplateCommand] Anchor block not found: ${blockId}`)
    return
  }

  // 1. 清除斜杠命令文本（从 / 字符到当前光标）
  const editor = editorInstance
  const cursorNow = editor.state.selection.from
  editor.chain()
    .deleteRange({ from: range.from, to: cursorNow })
    .focus()
    .run()

  // 2. 构建上下文 + 渲染
  const pageTitle = usePageStore().getPage(anchor.pageId)?.title ?? anchor.pageId
  const context = await TemplateRenderer.buildContext(pageTitle)
  const drafts = TemplateRenderer.render(template, context, anchor)

  // 3. 写入 blocks（按 pos 倒序插入，保证 anchor.pos+1000, +2000... 递增）
  const sortedDrafts = [...drafts].sort((a, b) => b.pos - a.pos)
  const newIds: string[] = []
  for (const draft of sortedDrafts) {
    const created = await blockStore.createBlock({
      pageId: draft.pageId,
      parentId: draft.parentId,
      pos: draft.pos,
      content: draft.content,
      format: draft.format,
      type: draft.type,
    })
    newIds.push(created.id)
  }

  // 4. 定位到第一个含 cursorMarker 的 Block（若有），否则聚焦到第一个新 Block
  const firstCursor = drafts.find(d => d.cursorMarker === '__CURSOR__')
  if (firstCursor) {
    const target = blockStore.blocks.find(
      b => b.pageId === firstCursor.pageId && b.pos === firstCursor.pos
    )
    if (target) {
      editorStore.activateBlock(target.id)
    }
  } else {
    const firstNewId = newIds[newIds.length - 1] // 倒序插入后最后 push 的是 pos 最小
    if (firstNewId) {
      editorStore.activateBlock(firstNewId)
    }
  }
}

/**
 * 为所有 NormalizedTemplate 构建对应的 Command[]。
 * 调用方需先 await useTemplateRegistry().loadAll()，否则 user 模板缺失。
 */
export function buildTemplateCommands(): Command[] {
  const registry = useTemplateRegistry()
  return registry.all.value.map((t): Command => ({
    id: `template:${t.id}`,
    name: t.name,
    alias: ['template', 'tpl', ...(t.aliases ?? []), t.id.startsWith('user:') ? t.id.slice(5) : t.id],
    group: '模板',
    icon: t.icon,
    action: ({ editor, range, blockId }) => {
      void executeTemplateCommand(blockId, t.id, editor, range)
    },
  }))
}
