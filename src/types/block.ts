export interface Block {
  id: string
  pageId: string
  parentId: string | null
  pos: number  // 排序位置（Gap 排序，初始间隔 1000）
  content: string
  format: Record<string, unknown>
  type: 'text' | 'property' | 'query' | 'embed' | 'code' | 'image' | 'table' | 'web-link' | 'divider'
  /** Pre-computed render segments from Rust (S10). Array of structured instructions
   *  for rendering content. Empty for code/image/embed/query types. */
  renderSegments?: import('../wasm/types').RenderSegment[]
  /** Block 字段值，由 Rust 一并解析（4.2）。存库内 FieldValue 行原形。 */
  properties?: import('../types/field-value').FieldValue[]
  /** ADR-0049 D6：用户 tag id 列表（反规范化，落 Block.tags 列）。 */
  tags?: string[]
  createdAt: number
  updatedAt: number
}

export interface BlockRecord {
  id: string
  pageId: string
  parentId: string | null
  pos: number
  content: string
  format: string
  type: string
  createdAt: number
  updatedAt: number
}

/**
 * 树形节点 — Block 的树形视图
 *
 * 由 useBlockTree 从扁平 blocks[] 构建，
 * 作为 VueDraggable 的 v-model 数据源，
 * 驱动递归渲染和拖拽排序。
 */
export interface TreeNode {
  id: string
  block: Block
  children: TreeNode[]
}

export interface SubtreeNode {
  block: Block
  children: SubtreeNode[]
}

/**
 * 复制 block 时随行的剪贴板载荷节点（ADR-0025 D4）。
 *
 * - 携带：content / type / format / properties / children（子树，递归）
 * - 重生成（不携带语义）：id / parentId / pos / pageId / 时间戳 —— 粘贴时一律新建
 * - id 仅为「子树内部自引用重映射」而随行（ADR-0025 D6），
 *   粘贴时基于「旧 id → 新 id」映射重写 content 内部引用，绝不复用旧 id
 */
export interface BlockClipPayload {
  /** 源 block id，仅用于粘贴时重映射子树内部自引用 */
  id?: string
  content: string
  type: Block['type']
  format: Record<string, unknown> | null
  properties: Record<string, { value: string; type: string }> | null
  children: BlockClipPayload[]
}

/** 剪贴板顶层载荷（ADR-0025 D5），序列化为自定义 MIME `application/x-comind-block` 的 JSON */
/**
 * 内部剪贴板载荷的**意图**（ADR-0025 D4b）。
 *
 * - `'copy'`：粘贴一律新建块（id 全部重新生成）。
 * - `'cut'`：粘贴时若这些根块在本库仍处于软删状态，就**复活并搬走**它们（id 不变），
 *   否则回落新建 —— 剪贴板是系统级共享资源，可能来自另一台机器/另一个库。
 */
export type BlockClipboardOp = 'cut' | 'copy'

export interface BlockClipboardPayload {
  /** v2 起带 `op`；v1 载荷缺该字段，解析时按 `'copy'` 处理。 */
  version: 1 | 2
  kind: 'blocks'
  op?: BlockClipboardOp
  /**
   * 剪切时的源页（v2，仅 `op === 'cut'` 有意义）。
   *
   * 跨页搬移要把源页与目标页的撤销步配成一步，而剪切**已经从内存里摘掉了这些块**，
   * 粘贴时按 id 回查源页必然落空 ⇒ 只能在写载荷那一刻记下来。
   */
  fromPageId?: string | null
  blocks: BlockClipPayload[]
}

/**
 * 剪贴板载荷的**引用形态**（v3）：只记 block id 与顺序，正文在粘贴时按 id 回库取。
 *
 * 动机：v2 把整棵子树塞进剪贴板，载荷体积随页面体量线性增长（2000 块 ≈ 258 KB），
 * 且与库里那批块没有任何关联 —— 复制品是「死快照」。v3 让剪贴板只承担「指向哪批块」。
 *
 * 代价（已知，v1 接受）：粘贴取的是**粘贴那一刻**的库内容，源块被删则粘不出来。
 * `ids` 是**前序**（根在前、子随后），粘贴侧靠 `parentId` 重建层级、靠本数组顺序保持同级次序。
 */
export interface BlockClipRefPayload {
  version: 3
  kind: 'block-refs'
  op: BlockClipboardOp
  /** 源页：一律记下（粘贴侧靠它定位整页块，不再依赖「内存里恰好有这些块」） */
  fromPageId: string | null
  ids: string[]
  /**
   * 混合载荷（跨块文本选区复制，ADR-0035）：按文档序排列的粘贴单元序列。
   * 每项要么是整块引用（id，取粘贴那一刻的库内容，与 `ids` 同源），要么是无 id 的
   * 内联节点（被切过的文本块，粘回即新建）。缺省 = 纯引用载荷，单元序列就是 `ids` 里的根。
   */
  items?: (string | BlockClipPayload)[]
}
