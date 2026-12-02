/**
 * 跨 Block 选择状态管理
 *
 * 选区按 ADR-0035 D2 建模为判别联合：任意时刻至多是 Block Selection 与 Text Range 之一。
 * 互斥由唯一写入口 transition() 拥有——转移即「整体替换目标态」，不存在「进这一态时
 * 记得清另一态」的散落清理，新增手势也无从漏清。
 *
 * 状态机（内部表示）：
 * - `{ kind: 'none' }`                              无选区
 * - `{ kind: 'block', ids, phase: 'tracking' }`      块选区拖拽中（对外视图 selectedIds）
 * - `{ kind: 'block', ids, phase: 'committed' }`     块选区已固化（对外视图 anchorIds）
 * - `{ kind: 'text', range }`                        跨块文本选区（对外视图 textRange）
 *
 * 手势临时量（dragStartBlockId / isDragging / trackingFromFieldValue / textDrag*）不参与
 * 选区互斥，单独保存；isDragging 由外部消费者（BlockList）在 mousemove 中设置。
 */
import { computed, ref } from 'vue'

import { propsRecordOf } from '../services/block-clip-properties'
import { COMIND_BLOCK_MIME, serializeBlocks, writeClipboardPayload } from '../services/block-clipboard'
import { collectPayloadIds, writeClipboardRefs } from '../services/clipboard-refs'
import { useBlockStore } from '../stores/blocks'
import { useFieldValueStore } from '../stores/fieldValue'
import type { Block, BlockClipPayload } from '../types/block'
import { sortByDocumentOrderIds } from '../utils/block-helpers'
import { useBlockRelationshipCleanup } from './useBlockRelationshipCleanup'

/**
 * 文本选区复制用于 text/plain、text/html 渲染的森林：整块引用换成已序列化的节点
 * （父块已带走的子块不再重复出现），文本片段原样落位 —— 与粘贴侧 `resolveClipRefs`
 * 的交织顺序同源。
 */
function interleaveClipUnits(plan: TextRangeClipPlan, forest: BlockClipPayload[]): BlockClipPayload[] {
  const nodeById = new Map<string, BlockClipPayload>()
  const index = (nodes: BlockClipPayload[]): void => {
    for (const n of nodes) {
      if (n.id) nodeById.set(n.id, n)
      index(n.children)
    }
  }
  index(forest)
  return plan.units.flatMap(u => (u.kind === 'inline' ? [u.node] : nodeById.get(u.blockId) ?? []))
}
// 内部剪贴板格式 MIME 单一来源（ADR-0025 D5）；此处仅转发供既有导入方使用
export { COMIND_BLOCK_MIME }
import { atomicUnitSpans } from '../services/selection-geometry'
import type { CellRange, CellRef } from '../services/table-cell-range'
import {
  cellRangeHasContent,
  cellRangeToTsv,
  clearCellRange,
  isWithinTable,
  normalizeCellRange,
} from '../services/table-cell-range'
import { readTableData } from '../services/table-model'
import type { BlockOffset, TextRange, TextRangeClipPlan } from '../services/text-range'
import { normalizeTextRange, planTextRangeClip, snapTextRangeToUnits, textRangeToText } from '../services/text-range'

/** 格选区：表格内两个格坐标张成的矩形（行列都含端点） */
export interface CellSelection {
  blockId: string
  anchor: CellRef
  head: CellRef
}

/**
 * 代码块内拖拽手势（普通左键按下在代码块 `.cm-content` 上）。
 *
 * 代码块的选字归 CodeMirror 自己：本手势不产生文本选区，只决定两件事 ——
 * `phase: 'inner'` 时指针仍在代码卡片内，选字完全交给 CM；指针离开卡片后转
 * `phase: 'block'`，由本模块的块选区接管（代码块作锚点、可继续扩展）。
 * 回拖进卡片则回退为 `inner`（CM 的拖拽会话未中断，无需重建选区）。
 *
 * 与文本拖拽临时量一样，不参与选区互斥；`blockId` 是本次手势的代码块。
 */
export interface CodeInnerDrag {
  blockId: string
  start: { x: number; y: number }
  phase: 'inner' | 'block'
}

/** 选区状态（判别联合）：块选区、文本选区与格选区三者互斥，由结构保证 */
type SelectionState =
  | { kind: 'none' }
  | { kind: 'block'; ids: Set<string>; phase: 'tracking' | 'committed' }
  | { kind: 'text'; range: TextRange }
  | { kind: 'cells'; sel: CellSelection }

/**
 * 块 id 视图：只读部分保持 Set 习惯（size / has / 迭代），写方法只留消费方实际用到的
 * add / clear，且一律转投 transition()——外部直接写也不会绕过互斥。
 */
export interface SelectionIdView extends Iterable<string> {
  readonly size: number
  has(id: string): boolean
  add(id: string): void
  clear(): void
}

/** 空集合常量：非块态或相位不符时视图统一读它（idsOf 先读 state.value，依赖仍可追踪） */
const NO_IDS: ReadonlySet<string> = new Set()

export function useCrossBlockSelection() {
  const blockStore = useBlockStore()
  const relationshipCleanup = useBlockRelationshipCleanup()

  /** 选区权威（唯一真相） */
  const state = ref<SelectionState>({ kind: 'none' })

  const dragStartBlockId = ref<string | null>(null)
  const isDragging = ref(false)
  /** 本次追踪是否起始于字段区（ADR-0035 D6）：字段区起点仅做块选区、不激活编辑器 */
  const trackingFromFieldValue = ref(false)
  /** 文本选区拖拽状态（ADR-0035 D1）：内容区起点 */
  const textDragAnchor = ref<BlockOffset | null>(null)
  /** 文本拖拽起始屏幕坐标（用于与单击区分的最小位移阈值） */
  const textDragStartPoint = ref<{ x: number; y: number } | null>(null)
  const isTextDragging = ref(false)
  /** 代码块内拖拽手势（见 CodeInnerDrag）：选字归 CM，离开卡片后移交块选区 */
  const codeInnerDrag = ref<CodeInnerDrag | null>(null)

  /** 唯一写入口：进入块态即无文本选区，进入文本态即无块选区；空块选区归一为「无选区」 */
  function transition(next: SelectionState) {
    state.value = next.kind === 'block' && next.ids.size === 0 ? { kind: 'none' } : next
  }

  function idsOf(phase: 'tracking' | 'committed'): ReadonlySet<string> {
    const s = state.value
    return s.kind === 'block' && s.phase === phase ? s.ids : NO_IDS
  }

  function idView(phase: 'tracking' | 'committed'): SelectionIdView {
    const read = () => idsOf(phase)
    const write = (ids: Set<string>) => transition({ kind: 'block', ids, phase })
    return {
      get size() {
        return read().size
      },
      has: (id: string) => read().has(id),
      add(id: string) {
        write(new Set(read()).add(id))
      },
      clear() {
        if (read().size > 0) write(new Set())
      },
      [Symbol.iterator]: () => read()[Symbol.iterator](),
    }
  }

  /** 拖拽中的块选区（BlockList 在 mousemove 中实时写入） */
  const selectedIds = idView('tracking')
  /** 已固化块选区：复制/删除等操作的作用对象 */
  const anchorIds = idView('committed')
  /** 已固化文本选区（只读视图） */
  const textRange = computed<TextRange | null>(() => {
    const s = state.value
    return s.kind === 'text' ? s.range : null
  })
  /** 格选区（只读视图）：表格内拖拽出格时由 TableBlock 写入 */
  const cellSelection = computed<CellSelection | null>(() => {
    const s = state.value
    return s.kind === 'cells' ? s.sel : null
  })

  function clearSelection() {
    transition({ kind: 'none' })
  }

  function clearTracking() {
    dragStartBlockId.value = null
    isDragging.value = false
    trackingFromFieldValue.value = false
    // 仅中断「拖拽中」的块选区；已固化选区与文本选区不受清追踪影响
    const s = state.value
    if (s.kind === 'block' && s.phase === 'tracking') transition({ kind: 'none' })
  }

  function startTracking(blockId: string, fromFieldValue = false) {
    // 块选区手势开始：清掉已固化选区与文本选区（此刻尚未产生选区，故归一为「无选区」）
    transition({ kind: 'block', ids: new Set(), phase: 'tracking' })
    dragStartBlockId.value = blockId
    trackingFromFieldValue.value = fromFieldValue
  }

  function computeRange(targetBlockId: string, pageId: string): Set<string> {
    const startId = dragStartBlockId.value
    if (!startId) return new Set()

    const result = new Set<string>()
    const visited = new Set<string>()

    function addDescendants(id: string) {
      if (visited.has(id)) return
      const block = blockStore.blocks.find(b => b.id === id)
      if (!block || block.pageId !== pageId) return
      visited.add(id)
      result.add(id)
      for (const child of blockStore.getChildren(id)) {
        addDescendants(child.id)
      }
    }

    if (startId === targetBlockId) {
      addDescendants(startId)
      return result
    }

    let current = startId
    let foundForward = false
    let walkCount = 0
    const MAX_WALK = blockStore.blocks.length * 2

    while (current && walkCount < MAX_WALK) {
      walkCount++
      if (current === targetBlockId) {
        foundForward = true
        break
      }
      const next = blockStore.findNextBlockInTreeOrder(current)
      if (!next) break
      current = next.id
    }

    const [fromId, toId] = foundForward
      ? [startId, targetBlockId]
      : [targetBlockId, startId]

    current = fromId
    walkCount = 0
    while (current && walkCount < MAX_WALK) {
      walkCount++
      addDescendants(current)
      if (current === toId) break
      const next = blockStore.findNextBlockInTreeOrder(current)
      if (!next) break
      current = next.id
    }

    return result
  }

  function finalizeSelection() {
    // 固化 = 拖拽中的块选区就地转为已固化块选区；非块态则固化为空（顺带清掉文本选区）
    transition({ kind: 'block', ids: new Set(idsOf('tracking')), phase: 'committed' })
    isDragging.value = false
    dragStartBlockId.value = null
    trackingFromFieldValue.value = false
  }

  function toggleBlock(blockId: string, pageId: string) {
    const toToggle = new Set<string>()
    const visited = new Set<string>()

    function collect(id: string) {
      if (visited.has(id)) return
      const block = blockStore.blocks.find(b => b.id === id)
      if (!block || block.pageId !== pageId) return
      visited.add(id)
      toToggle.add(id)
      for (const child of blockStore.getChildren(id)) {
        collect(child.id)
      }
    }
    collect(blockId)

    const ids = new Set(idsOf('committed'))

    if (ids.has(blockId)) {
      for (const id of toToggle) {
        ids.delete(id)
      }
    } else {
      for (const id of toToggle) {
        ids.add(id)
      }
    }
    // 块选中切换即固化块选区（文本选区随之失效）
    transition({ kind: 'block', ids, phase: 'committed' })
  }

  /**
   * Ctrl+Shift+A 全选页面所有 Block（含后代子树），固化到块选区。
   * excludeRootId：页面根 Block 不参与渲染/选区（与 buildTree 一致）。
   */
  function selectAll(pageId: string, excludeRootId: string | null = null) {
    // 中断进行中的拖拽/文本拖拽/代码块内拖拽态，避免随后的 mouseup finalizeSelection
    // 用空选区覆盖新选区
    clearTracking()
    clearTextTracking()
    clearCodeInnerDrag()
    const ids = new Set<string>()
    for (const block of blockStore.getBlocksByPage(pageId)) {
      if (block.id === excludeRootId) continue
      ids.add(block.id)
    }
    transition({ kind: 'block', ids, phase: 'committed' })
  }

  /**
   * 按给定 id 集合固化块选区（整体替换）。供撤销落点等**程序化**入口使用 ——
   * 与 selectAll 的差别是「给什么选什么」：受影响块由 diff 算出，不按页枚举。
   * 调用方须保证 ids 属于同一页、已从 store 过滤掉不存在的块，且**不含页面根块**
   * （根块不进选区是本仓既定口径，见 selectAll 的 excludeRootId）。
   */
  function selectBlocks(ids: Iterable<string>) {
    clearTracking()
    clearTextTracking()
    clearCodeInnerDrag()
    transition({ kind: 'block', ids: new Set(ids), phase: 'committed' })
  }

  function isBlockSelected(blockId: string): boolean {
    // 已固化看 anchorIds、未固化看 selectedIds —— 互斥保证同一时刻只有一个非空，故看当前块选区即可
    const s = state.value
    return s.kind === 'block' && s.ids.has(blockId)
  }

  /**
   * 块是否落在当前文本选区内（含两端点块）。
   *
   * 供无光标叶块（分割线 / 图片）复用「选中」视觉：文本拖拽不会产生块选区，
   * `isBlockSelected` 恒为 false，这两类块便没有点击选中时的反馈。
   */
  function isBlockInTextRange(blockId: string): boolean {
    const range = textRange.value
    if (!range) return false
    const block = blockStore.getBlock(blockId)
    if (!block) return false
    const { start, end, middleBlockIds } = normalizeTextRange(blockStore.getBlocksByPage(block.pageId), range)
    return blockId === start.blockId || blockId === end.blockId || middleBlockIds.includes(blockId)
  }

  // ── 文本选区（ADR-0035 D1/D3）──

  /**
   * 文本选区端点吸附出内联原子单元（`#tag` chip / `@date` / `[[wiki]]`）。
   *
   * 唯一的选区**制造**入口（拖拽 + shift 延伸都经 `updateTextDrag`）都过这里，
   * 故下游三个消费方——高亮、复制、删除——拿到的永远是「单元整体入选」的选区。
   * 删除侧另有兜底调用（`deleteTextSelection`），防止将来出现绕过本处的制造路径。
   */
  function snapTextRange(range: TextRange): TextRange {
    return snapTextRangeToUnits(blockStore.blocks, range, atomicUnitSpans)
  }

  /** 内容区 mousedown 开始文本拖拽：记录锚点，清旧选区（文本+块） */
  function startTextTracking(anchor: BlockOffset, startPoint: { x: number; y: number }) {
    // 拖拽尚未产生选区：整体替换为「无选区」即清掉块选区与旧文本选区（互斥）
    transition({ kind: 'none' })
    textDragAnchor.value = anchor
    textDragStartPoint.value = startPoint
    isTextDragging.value = false
  }

  /** 拖拽中更新头部，实时设置文本选区 */
  function updateTextDrag(head: BlockOffset) {
    if (!textDragAnchor.value) return
    isTextDragging.value = true
    // 端点落在 chip 内部 → 外扩成整 chip（原子语义）。否则删除会按字符偏移切出
    // 半截 chip（`#任`）——渲染态拖拽时编辑器已卸载，PM 侧闸门拦不到这条路径。
    transition({ kind: 'text', range: snapTextRange({ anchor: textDragAnchor.value, head }) })
  }

  /**
   * shift+click 延伸文本选区（ADR-0035 D10）：anchor 不动，head 立即跳到点击处。
   *
   * - 有选区：anchor = 既有 range.anchor（延伸语义）。
   * - 无选区但传入 anchorOverride：从光标位置起选（先用 startTextTracking 清块选区/
   *   旧文本选区，再立即置 head）。
   * - 两者皆无：no-op。
   *
   * isTextDragging 置真使既有拖拽循环直接接管：handleDocMouseMove 免 4px 阈值
   * 连续重调 head（shift+mousedown+drag 与浏览器行为一致），handleDocMouseUp
   * 走固化分支保留选区（不再触发单击激活）。
   */
  function startTextExtend(head: BlockOffset, startPoint: { x: number; y: number }, anchorOverride?: BlockOffset) {
    const range = textRange.value
    if (range) {
      textDragAnchor.value = range.anchor
      textDragStartPoint.value = startPoint
    } else if (anchorOverride) {
      // 无选区：从光标位置起选（anchorOverride），沿用新建选区的清场语义
      startTextTracking(anchorOverride, startPoint)
    } else {
      return
    }
    // head 跳转与后续连续调整同走 updateTextDrag，两条路径永不分叉
    updateTextDrag(head)
  }

  /** mouseup 固化文本选区：保留 textRange，清拖拽态 */
  function finalizeTextDrag() {
    isTextDragging.value = false
    textDragAnchor.value = null
    textDragStartPoint.value = null
  }

  /** 单击（未拖）时清拖拽态，不产生选区 */
  function clearTextTracking() {
    textDragAnchor.value = null
    textDragStartPoint.value = null
    isTextDragging.value = false
  }

  /** 仅清文本选区（块选区不受影响） */
  function clearTextSelection() {
    if (state.value.kind === 'text') transition({ kind: 'none' })
  }

  // ── 代码块内拖拽（选字归 CodeMirror，离开卡片移交块选区）──

  /**
   * 起手：清掉既有选区与其它手势的拖拽态，记录代码块与按下点。
   * 与文本拖拽起手同口径（新手势先整体替换为「无选区」）。
   */
  function startCodeInnerDrag(blockId: string, start: { x: number; y: number }) {
    clearTracking()
    clearTextTracking()
    transition({ kind: 'none' })
    codeInnerDrag.value = { blockId, start, phase: 'inner' }
  }

  /** 切换归属：inner（CM 选字）↔ block（块选区） */
  function setCodeInnerDragPhase(phase: CodeInnerDrag['phase']) {
    const drag = codeInnerDrag.value
    if (drag) codeInnerDrag.value = { ...drag, phase }
  }

  /** 手势结束或中断：只清临时量，不改选区 */
  function clearCodeInnerDrag() {
    codeInnerDrag.value = null
  }

  /**
   * 复制文本选区。两种口径，按选区里有没有非 text 块分流：
   * - 纯文本选区：只落纯文本（外部解析逐行成块，行为不变）；
   * - 含非 text 块（表格 / 代码块 / 图片 / 分割线……）：整块入选的块按 id 引用，走块选区
   *   复制同一条 v3 通道，粘回能还原成原类型；被切过的文本块作为无 id 的内联节点夹在
   *   同一份载荷里（`items`，ADR-0025 D5 / ADR-0035）。
   */
  async function copyTextToClipboard(pageId: string) {
    if (!textRange.value) return
    const range = snapTextRange(textRange.value)
    const pageBlocks = blockStore.getBlocksByPage(pageId)
    const plan = planTextRangeClip(pageBlocks, range)
    if (plan.wholeBlockIds.length > 0) {
      await writeTextRangeRefs(plan, pageId)
      return
    }
    const text = textRangeToText(pageBlocks, range)
    if (!text) return
    await writePlainText(text)
  }

  /** 文本选区里的整块 → v3 混合载荷：引用记 id，片段内联；text/plain、text/html 仍按可读文本渲染 */
  async function writeTextRangeRefs(plan: TextRangeClipPlan, pageId: string) {
    const whole = new Set(plan.wholeBlockIds)
    const roots = plan.wholeBlockIds
      .map(id => blockStore.blocks.find(b => b.id === id))
      .filter((b): b is Block => !!b && !whole.has(b.parentId ?? ''))
    const forest = serializeBlocks(
      roots,
      {
        resolveChildren: block => blockStore.getChildren(block.id),
        resolveProperties: block => propsRecordOf(block, useFieldValueStore()),
      },
      'copy',
    ).blocks
    await writeClipboardRefs(
      {
        version: 3,
        kind: 'block-refs',
        op: 'copy',
        fromPageId: pageId,
        ids: collectPayloadIds(forest),
        items: plan.units.map(u => (u.kind === 'ref' ? u.blockId : u.node)),
      },
      interleaveClipUnits(plan, forest),
    )
  }

  /** 纯文本落剪贴板：navigator.clipboard 优先，失败降级 execCommand（Tauri/无权限环境） */
  async function writePlainText(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {
      const textarea = document.createElement('textarea')
      textarea.value = text
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      document.execCommand('copy')
      document.body.removeChild(textarea)
    }
  }

  // ── 格选区（表格）────────────────────────────────────────────────
  // 表格的字符偏移跨格没有语义，因此表格内拖拽不走文本选区：
  // 光标留在起点格内 = 该格内的原生文本选择；光标出格 = 整格矩形选区。
  // 这里只持有「哪几格被选中」，几何与手势归 TableBlock（只有它知道格坐标）。

  /** 写入格选区（手势在 TableBlock，本函数是唯一写入口） */
  function setCellSelection(sel: CellSelection) {
    transition({ kind: 'cells', sel })
  }

  function clearCellSelection() {
    if (state.value.kind === 'cells') transition({ kind: 'none' })
  }

  /** 取格选区对应的归一化矩形；块缺失或坐标越界时返回 null（DOM 缓存的陈旧坐标） */
  function resolveCellRange(pageId: string): { blockId: string; range: CellRange; rows: string[][] } | null {
    const sel = cellSelection.value
    if (!sel) return null
    const block = blockStore.getBlock(sel.blockId)
    if (!block || block.pageId !== pageId) return null
    const data = readTableData(block.format)
    const range = normalizeCellRange(sel.anchor, sel.head)
    if (!isWithinTable(data, range)) return null
    return { blockId: block.id, range, rows: data.rows }
  }

  /** 复制格选区为 TSV（Excel / 表格软件可直接粘贴） */
  async function copyCellSelectionToClipboard(pageId: string) {
    const sel = cellSelection.value
    if (!sel) return
    const block = blockStore.getBlock(sel.blockId)
    if (!block || block.pageId !== pageId) return
    const data = readTableData(block.format)
    const range = normalizeCellRange(sel.anchor, sel.head)
    if (!isWithinTable(data, range)) return
    const tsv = cellRangeToTsv(data, range)
    if (!tsv) return
    await writePlainText(tsv)
  }

  /**
   * 清空格选区内容（表结构不变）。
   *
   * 与文本/块删除同一口径：先判「有没有可删的」，全空时不写库——避免制造一条
   * 无内容变更的保存（会刷新 updatedAt 并触发落库）。
   */
  async function deleteCellSelection(pageId: string): Promise<boolean> {
    const target = resolveCellRange(pageId)
    if (!target) {
      clearCellSelection()
      return false
    }
    const block = blockStore.getBlock(target.blockId)
    if (!block) return false
    const data = readTableData(block.format)
    if (!cellRangeHasContent(data, target.range)) {
      clearCellSelection()
      return false
    }
    await blockStore.updateBlockFormat(block.id, { table: clearCellRange(data, target.range) })
    clearCellSelection()
    return true
  }

  /**
   * 删除文本选区：按字符裁剪 + 端点合并（#95，决定表 ②③④）。
   *
   * 计算与落库分别委托纯模块与 block store；此处只负责「读选区 → 调用 → 清选区
   * → 回传落点」，供 BlockList 删除键分派后激活编辑态。
   *
   * 关系清理同源收口（#100 grill-up 锚定：判定口径 = 操作后本页 typed-link 存留）：
   * 先 plan 再清理再 apply——清理拿到完整操作计划（中间整块整删 + 端点被裁片段 +
   * 裁后内容 + 合并消失块），端点被裁片段里的唯一 inverse typed-link 不再漏降级，
   * 同时不会因转移存活的内容而假降级。
   */
  async function deleteTextSelection(pageId: string) {
    const range = textRange.value
    if (!range) return null
    const blocksBeforeDelete = [...blockStore.blocks]
    // 兜底吸附：即使选区由将来的新路径绕过 updateTextDrag 制造，删除也不会切出半截 chip。
    const plan = blockStore.planTextRangeDeletion(pageId, snapTextRange(range))
    if (!plan) return null
    await relationshipCleanup.cleanupAfterDelete(pageId, plan.middleBlockIds, blocksBeforeDelete, {
      removedBlockIds: plan.mergedAwayBlockId ? [plan.mergedAwayBlockId] : undefined,
      vanishedFragments: plan.vanishedFragments,
      contentAfter: plan.contentAfter,
    })
    const result = await blockStore.applyTextRangeDeletion(plan)
    clearTextSelection()
    return result
  }

  /**
   * 复制选中 block 为结构化剪贴板载荷（ADR-0025 D4/D5/D10/D11）。
   *
   * 选区侧只负责「块选区 → 文档序顶层根」；载荷序列化（完整子树 + properties 随行）
   * 与落盘（自定义 MIME + text/plain 兜底降级链）委托 block-clipboard 模块。
   *
   * `op` 由调用方按按键传：`Ctrl+C` → `'copy'`，`Ctrl+X` → `'cut'`（D4b：剪切才可搬移）。
   * 两个出口写的是同一份载荷，唯一的差别就是这个意图标记 —— 少了它，「复制后源块被删」
   * 会被粘贴侧误判成剪切而把原文搬走。
   */
  /**
   * 复制块选区到剪贴板。`ids` 供块左侧「复制当前块」入口复用同一条 v3 通道：
   * 不碰 anchorIds（不改选区、不闪色带），只把待复制的块临时当作森林顶层。
   */
  async function copyToClipboard(op: 'cut' | 'copy' = 'copy', ids?: Iterable<string>) {
    const roots = resolveClipRoots(ids)
    const payload = serializeBlocks(
      roots,
      {
        resolveChildren: block => blockStore.getChildren(block.id),
        resolveProperties: block => {
          const fieldValueStore = useFieldValueStore()
          return propsRecordOf(block, fieldValueStore)
        },
      },
      op,
    )
    // 复制走 v3：剪贴板只落 id + 顺序，正文粘贴时按 id 回库取（ADR-0025 D5）。
    // 剪切仍落完整载荷 —— 剪切的正文是「搬不动时回落新建」的材料（同一份剪贴板连粘两次、
    // 跨库粘贴都会走到那条回落），只留 id 会让第二次粘贴直接失败。
    if (op === 'copy') {
      await writeClipboardRefs(
        {
          version: 3,
          kind: 'block-refs',
          op,
          fromPageId: roots[0]?.pageId ?? null,
          ids: collectPayloadIds(payload.blocks),
        },
        payload.blocks,
      )
      return
    }
    await writeClipboardPayload(payload)
  }

  /** 森林顶层 = 文档序锚点中非「另一锚点后代」者；子树完整递归（D8/D10） */
  function resolveClipRoots(ids?: Iterable<string>): Block[] {
    const source = ids ? new Set(ids) : anchorIds
    if (source.size === 0) return []

    const anchors = sortByDocumentOrderIds(source, blockStore.blocks)

    const isUnderAnchor = (block: Block): boolean => {
      let pid: string | null = block.parentId
      while (pid) {
        if (source.has(pid)) return true
        pid = blockStore.blocks.find(b => b.id === pid)?.parentId ?? null
      }
      return false
    }

    return anchors
      .map(id => blockStore.blocks.find(b => b.id === id))
      .filter((b): b is Block => !!b && !isUnderAnchor(b))
  }

  async function deleteSelected() {
    if (anchorIds.size === 0) return
    const toDelete = [...anchorIds]

    // 先保存所有块的快照，在删除任何块之前！
    const blocksBeforeDelete = [...blockStore.blocks]

    // 按 pageId 分组被删块的 id
    const deletedByPage = new Map<string, string[]>()
    for (const id of toDelete) {
      const b = blocksBeforeDelete.find(x => x.id === id)
      if (b) {
        const existing = deletedByPage.get(b.pageId) || []
        existing.push(id)
        deletedByPage.set(b.pageId, existing)
      }
    }

    // 按页分别调用 cleanupAfterDelete，只传该页的被删块 id 和快照
    for (const [pageId, pageDeletedIds] of deletedByPage) {
      await relationshipCleanup.cleanupAfterDelete(pageId, pageDeletedIds, blocksBeforeDelete)
    }
  }

  return {
    dragStartBlockId,
    isDragging,
    trackingFromFieldValue,
    selectedIds,
    anchorIds,
    textDragAnchor,
    textDragStartPoint,
    isTextDragging,
    codeInnerDrag,
    textRange,
    clearSelection,
    clearTracking,
    startTracking,
    computeRange,
    finalizeSelection,
    toggleBlock,
    selectAll,
    selectBlocks,
    isBlockSelected,
    isBlockInTextRange,
    copyToClipboard,
    deleteSelected,
    startTextTracking,
    startTextExtend,
    updateTextDrag,
    finalizeTextDrag,
    clearTextTracking,
    startCodeInnerDrag,
    setCodeInnerDragPhase,
    clearCodeInnerDrag,
    clearTextSelection,
    copyTextToClipboard,
    deleteTextSelection,
    cellSelection,
    setCellSelection,
    clearCellSelection,
    copyCellSelectionToClipboard,
    deleteCellSelection
  }
}

export type CrossBlockSelection = ReturnType<typeof useCrossBlockSelection>