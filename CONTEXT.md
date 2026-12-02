# Domain Glossary

This file is the single source of truth for domain terminology in comind. It is a glossary — no implementation details, no specs, no decisions. Those live in `docs/adr/`.

## Terms

### Page
A top-level document in the workspace. Identified by a UUID hex string. Has a title, type, and zero or more Blocks.

### Ideas Page (点滴页面)
A Page whose `type` is `ideas`. Titled with a date string in canonical `yyyy-MM-dd` format (e.g. `2026-08-05`). Represents a single day's journal/daily-notes entry.

Legacy compatibility: pages with `type` `journal` are treated as Ideas Pages.

### Today's Ideas Page (今日点滴页面)
The Ideas Page whose title matches today's local date. At most one exists per day.

### Snapshot (页面快照)
A materialized, immutable copy of an entire Ideas Page as it stood on its own day: the full block tree (content, type, format, structure) plus the property values of that day. All *page rendering* of an Idea Page older than today uses the snapshot, never live data; the snapshot is the storage-level immutability guarantee for history. Live Blocks of historical pages stay editable through block-level paths (Task Hub, BlockModal) — edits never touch the snapshot. One snapshot per page, never re-materialized. Supersedes **Freeze**. See ADR-0042. _Avoid_: 备份, cache, copy of page, 撤销历史栈 (a separate concept — see **History Stack**).

### Materialize (物化)
The act of generating a Snapshot: on startup, every Ideas Page whose date is older than today and has no snapshot yet is serialized into `page_snapshots`. Happens before anything else touches that page. See ADR-0042. _Avoid_: dump, export, freeze.

### Snapshot Context / Live Context (快照上下文 / 活上下文)
The two editability contexts of BlockModal: opened from a snapshot rendering, it renders the snapshot's data **read-only**; opened from block-level paths (Task Hub cards, bullet-to-open), it renders the live Block **fully editable** — regardless of the page's age. Editability is decided by context, never by page date. See ADR-0042. _Avoid_: frozen block, readonly-by-page.

### Freeze (冻结) — RETIRED
Formerly the UI-level read-only state of any Idea Page whose date is not today (`useIdeasFreeze`). Retired by ADR-0042: the Snapshot is the immutability guarantee, and live Blocks of historical pages remain editable via block-level paths. Remaining call sites are cleanup candidates during implementation. _Avoid_: lock, archive.

### History Stack (撤销历史栈 / Undo History)
The page-scoped, session-lived record of user-visible document changes that `Ctrl+Z` / `Ctrl+Shift+Z` (and `Ctrl+Y`) walk backwards and forwards. One entry per **input burst** — a run of typing sealed by a ≈500ms pause or a focus change. Covers all content and structure mutations (text, insert/delete, move/indent, block type, block properties); excludes **view noise** (collapse state, selection/cursor, scroll, page switching, page-level rename/delete). Not persistent: cleared on app restart, depth-capped. There is exactly **one** such stack per page — the editors' built-in histories (TipTap `UndoRedo`, CodeMirror `history`) must not run a second one, or `Ctrl+Z` would mean different things depending on where the focus is. See ADR-0046. _Avoid_: Snapshot, 快照, 页面快照 — that word belongs to the Ideas-page materialization (ADR-0042) and means something unrelated.

### Block
A unit of content within a Page. Has a parent-child relationship (tree structure). A Page with no Blocks has an auto-created empty root Block.

### Rendered Offset (渲染文本偏移)
A character offset measured in a Block's *rendered* text content — what the DOM `textContent` of the content area shows (decoded relationship labels, collapsed aliases). Produced by the geometry layer (`selection-geometry.ts`) from screen coordinates. Not the storage coordinate; convert to Encoded Offset via `renderedOffsetToEncodedOffset` before slicing `block.content`. See ADR-0035 D3 / open issue 1.

### Encoded Offset (存储原文偏移)
A character offset measured in a Block's *stored* `content` (`block.content`, the encoded form with `((type))` / `[[target|alias]]` intact). This is the canonical coordinate for `TextRange.offset` (ADR-0035 open issue 1, resolved #93). The geometry layer emits Rendered Offsets; the single conversion seam to Encoded Offset lives in `src/services/render-text.ts`.

### Image Block

A Block whose `type` is `image`. Stores its image reference in `content` as `![alt](asset://id)` or `![alt](url)`. Has no edit state; insertion is via the `/image` slash command, and operations such as zoom, copy, replace, delete, and alignment are exposed through a hover toolbar. When selected, it shows a bounding border with four corner handles for inline resizing (display size is persisted in `block.format.width/height`). Display alignment is controlled by `block.format.align`. See ADR-0037.

### BlockModal (单块子树编辑弹窗)
A centered modal that opens a single Block as the **root of a subtree editor**: it renders the Block and its full descendant tree, with working block-level keyboard (Enter/Tab/arrows) and auto-focused root on open. Triggered from list/board/calendar cards and from a Block's bullet dot. Distinct from **PageDrawer** — see ADR-0039.

### Subtree Editor (子树编辑器)
The editing model behind BlockModal: a Block plus its complete subtree is editable in place, but no new *root-level sibling* may be created (Enter at the root creates a child, staying inside the visible subtree). Contrast with a full-page editor. See ADR-0039.

### Bullet-to-Open
Interaction convention: clicking a Block's `bullet-dot` opens BlockModal for that Block (primary editor entry from any view). Collapse/expand is delegated to a separate `bullet-chevron` shown on hover when the Block has children. Inside BlockModal the dot is a no-op. See ADR-0039.

### Collapse (折叠)

The per-Block view state that hides a Block's descendant subtree **and its field band** (`.block-properties`: the list field zone plus the book-note source row). Persisted in `block.format.collapsed`, which is the **single authority** for "is this Block's detail hidden"; DOM classes and geometry consumers must derive from it rather than form their own truth. Invariant: a Block with neither children nor field rows is never collapsed — reconciled where a Block's child set changes, with a read-side fallback of `collapsed && (has children || has field rows)` shared by the chevron's visibility, the write path, and the animation gate (`canCollapse` in `useBlockCollapse`). Collapsing is view-only: it never deletes, moves, or changes the participation of hidden descendants in selection, copy, or delete semantics (copy takes the full subtree — ADR-0025). See ADR-0045.

### inBlockModal / blockModalRootId (注入键)
Two `provide`/`inject` keys used to scope Block behavior inside BlockModal: `inBlockModal` (true inside the modal → bullet dot is a no-op) and `blockModalRootId` (the modal's root Block id → its Enter forces a child, its Outdent is a no-op, keeping edits within the subtree). Absent in the main editor, so main-editor behavior is unchanged. See ADR-0039.

### Ensure (确保存在)
Get-or-create pattern. Returns the existing entity if present; creates and returns it if absent. Must be idempotent — calling it multiple times has the same effect as calling it once.

### Field Descriptor (字段描述符)
The unit through which a business entity exposes a filterable field to the query system. Carries a key, label, data type, and a way to read the field's value from an item. Business code registers Field Descriptors; the query engine knows entities only through them. An `Option` may carry a `color` for rendering (e.g. select option labels); the evaluator ignores it. Related but distinct from **Tag Field** / `TagFieldDefinition`: the Descriptor is the query-facing projection the query engine consumes, while the Tag Field is the definition body in the template — they share a `key` but are not the same object (see **Tag Field**).

### Tag (标签)
A category label declared inside a Block's content via `#title` syntax; `block.tags` is a **derived cache** recomputed from content on every write (打标 = content 输入，无独立 UI 入口). Titles match exactly (`#Foo` ≠ `#foo`); unknown titles auto-create a user Tag. A Tag may carry a **field template** (`field_ids` → Tag Field definitions). **System Tags** (`is_system`, e.g. `#task`, `#书笔记`) are built-in templates seeded at migration; deleting/renaming them is rejected. Un-tagging (removing the text) keeps already-filled field values — re-tagging restores them. The Tag chip renders inline from structured render segments. A Tag also carries an **identity** beyond its title: a one-line `description` and a palette `color` (stored as a design-token name from a fixed 9-entry palette (`--tag-color-1..9`); empty string = no color, and the legacy `--color-tag` token is an alias of the palette's first entry), shown and editable wherever the Tag appears (aggregate page title area and tag library detail). Its **field template** and **parent inheritance** (single parent — a Tag has at most one `parent_id`, per ADR-0050 D10), by contrast, are editable only in the tag library detail panel — the aggregate page offers a jump entry to that panel instead of duplicating the editor. Identity is per-Tag display state; the field template affects every referencing Tag, hence the asymmetry. See ADR-0049 and ADR-0050 D11/D12. _Avoid_: 属性, property, folder, category entity.

### Tag Field (tag 字段)
A single field in a Tag's field template — the definition body carried by `TagFieldDefinition` (key / title / type / closedValues / default_value). `TagFieldDefinition` is the ADR-0050 D8 target name for what code currently calls `FieldDefinition` (rename pending stage 3). Its per-Block value is a `TagFieldValue` (target name for current `FieldValue`), referenced from the block by `field_definition_id`. Distinct-but-key-linked concepts: **Tag Field / `TagFieldDefinition`** is the definition in the template; **Field Descriptor** (see separate entry) is the query-engine-facing projection the query engine consumes — the Descriptor is derived from the Tag Field, they share a `key` but are not the same object. Fields become visible and editable on a Block **because the Block carries the Tag** (挂载即显示) — there is no independent "property" entry point. Programmatic writers (e.g. TaskHub `ensureTodo`) perform "ensure the Tag is in content + write field value" as one atomic intent. See ADR-0049 (方向锚定段) and ADR-0050. _Avoid_: 属性, property, attribute.

### Field Definition (字段定义 / 字段实体)
The first-class **schema entity** for a structured, typed attribute (`key` / `title` / `type` / `closedValues` / `default_value` / `display_form_override`), persisted in the standalone `FieldDefinition` table — independent of any Tag. **A Tag is only the aggregator / namespace of field definitions**: it stores `field_ids` (a JSON list of references, see Tag Field), never the field data itself; the definition is globally shared with **no owner** (see Field Reference). Consequently, **deleting a Tag never deletes the FieldDefinitions it referenced** — they survive as orphan definitions (see Orphan Definition) and stay re-referenceable from any Tag's add-field candidates. System seed definitions are further shielded by an `is_system` guard that rejects deletion outright (`FieldDefinitionService::delete_with_cascade`, field_definition_service.rs:54-64). Call it an independent field entity, not "a tag's field". _Avoid_: tag field (as if owned by the tag), property.

### Field Declaration (字段声明)
The fact that a Tag's `field_ids` contains a FieldDefinition id — the unit of "this Tag's template carries this field". A declaration has one of two origins: created fresh via the add-field form, or brought in via **Field Reference** (see separate entry); the model does not distinguish them, only the UI does. Effective field resolution treats all declarations identically: own declarations (declared or referenced) outrank inherited ones. See ADR-0050 D10 (修订). _Avoid_: 自建 as a model concept — it is a UI origin, not a model state.

### Field Reference (字段引用)
Declaring an **existing** FieldDefinition into a Tag's field template instead of creating a new one. The definition is globally shared with no owner: editing it from any declaring Tag propagates everywhere, and same name always means same definition (no duplicate-title drift). Candidate scope when referencing: all live definitions (system and orphan ones included), minus those the Tag's effective field set already covers. _Avoid_: 导入, 复制, mixin — the reference is a live shared definition, not a copy.

### Orphan Definition (孤儿字段定义)
A live FieldDefinition that no surviving Tag declares. Two distinct operations can produce orphans, and **neither deletes the definition**: (1) removing a field from a Tag's template only un-declares it (drops the id from `field_ids`); (2) **deleting the Tag itself** (`TagService::delete`, tag_service.rs:163, a pure soft-delete of the tag row) likewise never touches `FieldDefinition` — the referenced definitions simply lose one declaring Tag. Either way orphan definitions remain referenceable from any Tag's add-field candidates. The only path that actually deletes a FieldDefinition is the explicit `FieldDefinitionService::delete_with_cascade` (field_definition_service.rs:54), and it rejects system seed definitions (`is_system` guard) — so the "deleted vs retained" split among fields lives in *that* operation, not in tag deletion. FieldValues on blocks are also left intact by tag deletion (restorable on re-tag); only `delete_with_cascade` soft-deletes the values tied to the specific field. _Avoid_: 删除字段 via tag delete — no such path exists; 误以为删 tag 会带走字段.

**Value-level orphan vs definition-level orphan (2026-10-09):** the entry above is about *definition*-level orphans (a FieldDefinition no Tag declares). A separate, value-level case is a block's **FieldValue whose key is no longer in any currently-declared tag's effective field set** — e.g. after un-tagging or deleting a Tag. Historically the `list` variant of `BlockFieldZone` (`src/components/Block/BlockFieldZone.vue`) gated rendering on `tags.length` and hid these retained values entirely (the "field zone disappears when you delete a tag" symptom). That was changed (option A): the `list` variant now renders value-level orphans with a weak-distinction style (`block-field-zone-row--orphan`, faded title + a `未关联标签` marker), so the retained value stays visible and editable; re-tagging the block merges it back into the normal tag-driven rows. The render gate is `tags.length || orphanFields.length` so a tagless block with leftover values still shows them. _Avoid_: 以为删 tag 后值真没了 — 它只是之前被 tag 本位门控隐身，现已被 A 改动显式浮现.

### Fields Pool (字段全量池 / `fields`)
The full set of **Tag Field** definitions a screen or registry holds. For a tag context it is parsed only from *used* field rows (the fields actually referenced), not every definition in the `TagFieldDefinition` table. The registry keeps the complete built-in field set so board grouping (`groupBy='status'`) and calendar (`dateRefKind='deadline'`) still resolve their descriptors. See ADR-0050 D7. _Avoid_: candidate pool, field list.

### Candidate Fields Pool (候选字段池 / `candidateFields`)
The narrower set of fields offered as add-column / show-field candidates in the field-management panel. For a tag aggregate page it is bounded to **content + source page + that tag's effective fields** (ADR-0050 D10) — never widened to all built-in fields, or a tagless tag would list every built-in field as a candidate. Defaults to the Fields Pool when a page does not narrow it. See ADR-0050 D7. _Avoid_: fields pool, all fields.

### Display Form (展示形态)
The visual form a field value takes in the block field zone. A single-dimension enum — `auto | icon | icon-text | text | chip` — where `auto` (the default) follows the type-driven mapping (enum → value chip, date → capsule, number → badge, boolean → ✓/✗, page → link chip, array → chip sequence, plain string → text). System fields are fixed by the compile-time override layer and are not user-configurable; user fields may be overridden per field via the persisted `display_form_override` column on the definition. Chip backgrounds use neutral surface tokens only — the color ring belongs to Tags alone. The same form registry dispatches every field-zone variant (`list` / `all`), so one field value never renders in two forms. See ADR-0050 D21. _Avoid_: displayStyle as the user-facing override (that enum survives only in the compile-time layer), 统一形态 as a design goal.

### Field Zone Hidden (块字段区隐藏态) — RETIRED
A former per-block UI preference that suppressed rendering of the block field zone without touching collapse, persisted in `block.format` JSON (`fields_hidden` key). **Retired 2026-10-12**: hiding the field band is now the Block's collapse itself — one hover chevron hides both the subtree and the field band, driven by the same `collapsed` flag (see **Collapse**, and ADR-0045 Decision 追加). The `fields_hidden` key is dead data: no code reads it, and it is deliberately neither cleaned nor migrated (read-side fallback rather than data migration). _Avoid_: re-introducing a separate field-zone hide channel or per-field visibility — both were rejected alternatives (ADR-0050 D21 决策 3 / 8, 已废止).

### Property (属性) — RETIRING
The legacy concept of block-level key–value data (`Property` table: `block_id` / `key` / `value`), superseded by **Tag Field**. The table is frozen; a compatibility adapter (`PropertyService`) serves the legacy JSON shape over FieldValue during transition and will be deleted; UI naming (`PropertyDisplay` etc.) migrates away. Do not use "属性/property" for new concepts — say **Tag Field**. See ADR-0049 (落地补充 + 方向锚定段). _Avoid_: using Property and Tag Field interchangeably.

### Auto Stat Cards by Field Type (按字段类型自动出统计卡) — RETIRED
A formerly zero-config mechanism that auto-generated a statistic card per numeric field type on a tag aggregate page (e.g. `sum` / `avg` of a number field). Removed by ADR-0050 D7 修订 for two defects: (1) near-zero hit rate — all 12 system fields are `string`, so numeric cards never appeared and the section degenerated to a duplicate of the "member count" card already shown in the subtitle; (2) fabricated data — `avg` used the count of *filled* members and hid the sample size, so 0 fillers rendered as `平均 0`, read as "the metric is 0" rather than "nobody filled it". Replaced by **explicit, per-view-config statistic fields** (chosen by the user, persisted with the tab config, and filtered alongside the query) — never zero-config auto-generation. _Avoid_: auto KPI, zero-config stats, 自动统计卡.

### Condition (条件)
A single predicate in a query: field + operator + value.

### Condition Group (条件组)
A node in a query tree that combines Conditions and nested Condition Groups with an AND/OR combinator. A flat condition list is the degenerate case of a Condition Group.

### Screen (屏 / 业务页面)
A business surface in the app (e.g. Task Hub, Pages Library). Distinct from **Page** (document entity). Views belong to a Screen. See ADR-0005.

### View (视图)
A concrete rendering interface for a Screen: a specific layout plus its own query and layout config. A Screen has at least one View; by default a Task Hub screen co-exists with Table, Board, and Calendar Views as tabs. A View is `{ name, viewKind, query, isDefault, config }`. See ADR-0005.

### viewKind (视图类型)
The layout kind of a View: `table` | `board` | `calendar`. Not a render flag on a query — it is what makes a View a distinct interface.

### View Config (视图配置)
Per-kind rendering metadata carried by a View, as a `LayoutConfig` discriminated union keyed by `viewKind` (see ADR-0006). Members: `TableConfig { columns: {key, width?, role?, cell?}[] }`, `BoardConfig { cardFields?: string[] }` (grouping column reuses `ViewQuery.groupBy`; `cardFields` lists card badge fields), `CalendarConfig { dateRefKind: 'deadline' | 'schedule' }`. Each member carries `version: 1`. `TableConfig.columns[].role` (`'primary' | 'link' | 'overdue-date' | 'done'`) and `TableConfig.columns[].cell` are render-only decoration kept here — off the headless Field Descriptor. `cell` is an optional string key that, when present and resolved through an injected `cellRegistry`, delegates the cell to a consumer-provided component instead of the built-in type/role renderer (see ADR-0010). Keeps rendering concerns off `ViewQuery`.

### Custom Cell (自定义单元格渲染器)
A consumer-provided `TableView` cell renderer. Declared by an optional `cell` string key on `TableColumnConfig` and resolved at runtime through an injected `cellRegistry` (so the Vue component stays out of the persisted, headless `LayoutConfig`). The component receives `{ item, value, field?, col, editable }` and emits `change(value)`, which `TableView` re-emits as the standard `cellChange(itemId, fieldKey, value)`. Opt-in: only used when `col.cell` resolves; otherwise the built-in type/role renderer runs. Introduced by ADR-0010. _Avoid_: custom field type, cell component stored on Field Descriptor.

### Generic Views (通用视图)
Entity-agnostic view renderers driven by `FieldDescriptor[]` + `LayoutConfig`, located at `src/components/views/` (see ADR-0008). `TableView` / `BoardView` / `CalendarView` are all `generic="T"`, no hardcoded task semantics, no `BlockCard` import; task UX is lifted to field metadata (option `color`, `done`/`deadline`/`content`/`page` builtin fields). A Screen wires them by injecting its registry fields + a `config` seam. `TableView` additionally owns **render-layer pagination** (records are sliced into pages of `pageSize` for rendering; the data source stays fully loaded so the query engine keeps filtering/sorting/grouping over the complete set) — see ADR-0024. Table clicks are reported as a **cell-level fact** `cellClick(itemId, fieldKey)` — no role inference, no navigate semantics; the *business layer* (TaskHub/PagesLibrary) decides whether a field key (e.g. `content`/`title`) triggers navigation. `BoardView`/`CalendarView` keep the card-level `navigate(itemId)` event. Cell **interactivity** is configurable per field via `FieldDescriptor.editable` (default editable: `select` pops the edit menu, `boolean` renders a checkbox; set `false` for read-only display, e.g. Page `type` label) — orthogonal to filtering, which always uses the field type. A column may additionally opt out of the built-in renderer entirely via `TableColumnConfig.cell` (see ADR-0010): when set and resolved by the injected `cellRegistry`, `TableView` renders the consumer's component with `{ item, value, field?, col, editable }` and re-emits its `change` as the standard `cellChange` — so custom cells reuse the same interaction contract as built-ins.

### View Query (视图查询)
The complete query model: a Condition Group tree plus sort and grouping rules. Excludes rendering concerns such as view type, which remain in the business layer. A ViewQuery is owned (composed) by exactly one View — it is headless data, never aware of the interface that renders it. See ADR-0005.

### Query Engine (查询引擎)
The headless core of the filtering system: a registry of Field Descriptors plus an evaluator over Condition Group trees. Contains no UI dependencies and no knowledge of concrete business entities.

### Query Page Frame (查询页外壳)
The page-level shell that assembles a Screen's standard query interface — title, named-view bar (Screen→Tab two-level), query toolbar, and chip bar — above a body region it renders by hardcoding the generic views (TableView/BoardView/CalendarView). It owns the chip-bar orchestration, the named-view store binding, and the view switching; business Screens (Task Hub, Pages Library) inject only their entity key, view types, fields, view data (items/groups/sort/configs), and event handlers. See ADR-0023.

### Entity Default Layout (实体默认布局)
The built-in default `LayoutConfig` of a business entity for each view kind (table/board/calendar), owned by the entity's registration point (`useBlockQueryRegistry` / `usePageQueryRegistry`) and injected into the named-view store via its options so seed/create writes an entity-correct config. The generic protocol layer (`core/view`) holds only the `LayoutConfig` types and parsing, never entity-specific defaults. See ADR-0023 D7.

### Sync (同步)
The cross-device consistency mechanism: after a write path commits, the affected records are reported to the sync layer so the paired remote can converge. Desktop (Tauri) has a sync peer; the web build has none, so sync is a no-op there. See ADR-0019.

### Block Clipboard Payload (剪贴板载荷)
The structured data carried when a Block is copied: `{ version, kind: 'blocks', blocks: BlockClipPayload[] }`, each item carrying `content`, `type`, `format`, `properties`, and recursive `children`. `parentId`/`pos`/`pageId`/timestamps are NOT carried — they are regenerated on paste. Exception: the source `id` IS carried on each item solely so subtree-internal self-references in `content` can be remapped to the new ids on paste (ADR-0025 D6); the id itself is never reused. Serialized to the OS clipboard as custom MIME `application/x-comind-block` plus a `text/plain` fallback. See ADR-0025. _Avoid_: clipboard text, copied string.

### Paste as Blocks (粘贴为 block)
Restoring an internal clipboard payload into one or more new Block trees inserted into the target page, rather than dropping the text into a single TipTap block. The missing half of copy today — copy existed but paste-as-blocks did not. See ADR-0025. _Avoid_: paste, paste text.

### Internal Clipboard Format (内部剪贴板格式)
The custom MIME type `application/x-comind-block` carrying the clipboard payload JSON, with a `text/plain` fallback. Two payload shapes: `BlockClipboardPayload` (v2 — the whole subtree snapshot) and `BlockClipRefPayload` (v3 — only `ids` in preorder + `op` + `fromPageId`, resolved from the DB at paste time). `Ctrl+C` writes v3 (ids only); `Ctrl+X` still writes v2 because cut needs the content as the fallback material when the move cannot happen. On Chromium (incl. Tauri's WebView2) the entry must be written under the `web ` prefixed name `web application/x-comind-block` — a bare custom MIME is rejected by `navigator.clipboard.write()`. A real `Ctrl+V` never surfaces that custom type in the paste event's `clipboardData` (measured: only `text/plain` + `text/html`, both names empty) — it is visible only to the async same-origin `navigator.clipboard.read()`. So internal-vs-external detection rides on a comment inside the copied `text/html`: `<!--comind-clipboard:v3:{…}-->` for refs, `<!--comind-clipboard:v2-->` for snapshots. See ADR-0025 D5. _Avoid_: clipboard store, in-memory clipboard.

### Block Clip Refs (块剪贴板引用)
The v3 clipboard payload: a preorder id list pointing at blocks that still live in the DB, plus the copy/cut intent and the source page. Paste resolves ids through `resolveClipRefs` — roots are ids whose parent is not in the set, same-level order follows the list, and subtrees come from the DB in full. Reference semantics, not snapshot: deleted source blocks mean the paste fails with a toast rather than producing a partial tree. _Avoid_: clipboard snapshot, in-memory id list.

### Paste as Plain Text (粘贴为纯文本)
`Ctrl/Cmd+Shift+V` — ignores the custom MIME and pastes the `text/plain` fallback as plain text into the current single block via TipTap's default behavior. Introduced by ADR-0025. _Avoid_: paste without formatting, paste as text.

### External Paste Splitting (外部粘贴拆分)
Parsing external clipboard content (`text/html` / `text/plain` from another app) into multiple comind blocks — preserving paragraphs, list nesting, and heading levels — instead of collapsing into a single block. Active only in a block-level paste context (selected/focused block); an inline-caret paste still falls through to TipTap's single-block behavior. Introduced by ADR-0026. _Avoid_: paste from clipboard, import external text.

### Block-level Paste Context (block 级粘贴上下文)
A paste scenario where a block is selected or focused (not editing inline text). Both internal block-paste (ADR-0025) and external paste-splitting (ADR-0026) trigger here; an inline-caret paste does not. See ADR-0026 D1/D8.

### External Paste Parser (外部粘贴解析器)
`src/services/external-paste-parse.ts` — parses `text/html` via the native `DOMParser` + a strict allowlist sanitizer into a `BlockClipPayload` forest, and splits `text/plain` on `\n` (trim, skip blank lines). New in ADR-0026. _Avoid_: innerHTML, DOMPurify (v1).

### Clipboard Source Priority (剪贴板源优先级)
For external paste, `text/html` takes precedence over `text/plain` (richer structure: paragraphs / lists / headings). See ADR-0026 D2.

### Content Copy Feedback (内容复制反馈)
The uniform user-facing acknowledgement when a block's own content — code text, image binary, raw link URL, or table range TSV — is written to the OS clipboard. Distinct from **Block Clipboard Payload**, which is structured data for copy/paste *within* comind; content copy targets *outside* applications and carries no internal MIME. Every content-copy button reports both outcomes through the global toast channel: `已复制` on success, `复制失败` on failure, at a shortened duration so the lightweight action does not linger. Cut actions stay silent. _Avoid_: block copy, 拷贝, clipboard payload.

### Selection (选区)
The user's currently active selected state. At any moment it is exactly one of **Block Selection** or **Text Range** — the two are mutually exclusive. See ADR-0035. _Avoid_: 选中集, highlight.

### Block Selection (块选区)
A set of Block ids selected as whole units, entered by dragging from the property strip / field band beneath a block (whole-row multi-select), or `Ctrl+Shift+A` (all blocks on the page); image and divider blocks select on plain click. `Ctrl/Cmd+Click` no longer toggles block selection. Powers block-level copy/paste/cut/delete (ADR-0025/0026; cut semantics per ADR-0035 D8). Distinct from **Text Range**. See ADR-0035 (D2/D6). _Avoid_: 多块选择, multi-select, 整块选择.

### Web Link Block (网页链接块)
A Block whose source content is an external HTTP(S) URL and whose presentation is derived from that URL. Link and title presentations are text chips; card and preview presentations are web-link blocks. Editing changes only the URL; derived metadata is refreshed while the current presentation is preserved. See ADR-0067. _Avoid_: bookmark, embed card.

### Text Range (文本选区)
A contiguous text range spanning multiple Blocks, bounded by two char positions — each a `{ blockId, offset }` into that block's raw content — with everything between them in document order selected, like a word processor. Created by dragging across block content, or by Shift+Click (extends an existing range's head to the clicked position; with no existing range, starts one from the caret). Powers text copy and keyboard deletion (Backspace/Delete trim the two endpoints by character and merge them into one block, removing middle blocks entirely; endpoints of non-text types are left intact) and cut. Distinct from **Block Selection**; the two are mutually exclusive. See ADR-0035 (D5/D8/D10). _Avoid_: 文字选择, selection range, 文本选择.

### Floating Menu (悬浮菜单)
Transient action chrome floating above the document: the inline format toolbar, block entry menu, slash command menu, alignment/color/link submenus, web-link toolbar, and the reader's selection/highlight toolbars. It is **not document content** — it never participates in Text Range selection, Block Selection, copy, or caret navigation, including when a drag-selection passes over it. It is also suppressed for the duration of a selection gesture (text or block): no Floating Menu appears until the gesture ends. Distinct from true modals/drawers (BlockModal, SettingsModal, PageDrawer), which are not transient action chrome. _Avoid_: 弹窗, modal, 浮动面板, 菜单内容可选中.

### Project (项目)
A Block's built-in string property (`key: 'project'`). Its value is free text — a project name, not a reference to an entity or Page. Editing surfaces offer previously used values (derived from the full block snapshot, usage-ranked) as input convenience; typing a new name and re-selecting an old name have identical semantics. _Avoid_: project entity, project relation, 项目引用.

### Area (领域)
A Block's built-in string property (`key: 'area'`). Same free-text semantics and input convenience as **Project**: the value is a string, never a reference. _Avoid_: area entity, 领域引用.

### Task Status (任务状态)
A task's lifecycle position, carried by the built-in `status` field's five closed values: `Todo / Doing / Done / Canceled / Archived`. Todo/Doing/Done are the **participating** states — they count toward progress statistics and parent-task auto-sync. Canceled and Archived are the two **non-participating terminal** states — they count in no statistics and are exempt from sync. Clicking a status icon cycles through participating states only; a terminal-state task returns to Todo (取回). See ADR-0056.

### Canceled (已取消)
A non-participating terminal state meaning the task is **repudiated** — explicitly given up. Visually distinguished (red de-emphasis). Contrast with **Archived**, which tidies attention without negating the task.

### Archived (已归档)
A non-participating terminal state meaning **out of the active view, not repudiated** — the task is set aside, not given up. Counts in no progress statistics (neither total nor done), is never auto-rewritten by parent-task sync, and sorts last in queries; remains a valid storable value selectable from the status menu. The Archive decision (exclusion from statistics, same treatment as Canceled) was made over "counts as done" and "mixed" alternatives — see ADR-0056. _Avoid_: 删除, complete, 备份.

### Book Page (书籍页面)
A Page whose `type` is `book`. Created by EPUB import; carries title/author/cover metadata. Dual identity: a plain note container in the editor (its child Blocks are reading notes), and the launch target of the Reader Window from the Library gallery. Synced as ordinary Page metadata; on devices without a reader it is just a normal note page. See ADR-0040.

### Reader Window (阅读器窗口)
A standalone Tauri `WebviewWindow` opened from the Library gallery or a Book Page's "start reading" action. Renders EPUB chapters in the main document (sanitized, no iframe) with TOC drawer, pagination controls, typography controls, and highlight overlay. Owns no editor: notes are appended as Blocks on the Book Page via the wasm client. See ADR-0040.

### Highlight (高亮)
A reader-local annotation entity (SQLite `BookHighlight` table, NOT in `SyncTable`): `{ id, bookPageId, cfi, text, chapter, color, blockId? }`. Created the moment text is selected; anchored by CFI so it re-renders across sessions and typography changes. Upgrading a highlight with a thought appends a note Block under the Book Page and backfills `blockId`. Deleting a highlight never deletes its note Block. Desktop-only. _Avoid_: annotation, 划线同步.

### Note Block (读书笔记 Block)
An ordinary bullet Block under a Book Page, carrying properties `book / chapter / cfi / quote`. Syncs to other devices as an independently readable note (the quote is embedded, no source book file needed). The `cfi` property powers jump-back-to-source on desktop. See ADR-0040.

### CFI (Canonical Fragment Identifier)
The EPUB spec's character-level position anchor, used uniformly for highlights, reading progress, and jump-back-to-source. Parsed/resolved via foliate-js `epubcfi` module; stable across typography changes. See ADR-0040 D1/D6.

### Library Gallery (书房视图)
A view of the Pages Library filtered to `type=book`, rendered by the fourth generic viewKind `gallery` (cover grid). Clicking a cover opens the Reader Window. Hidden by UI filter on devices without a reader. See ADR-0040 D9.

### Reading Progress (阅读进度)
The reader-local record of the last reading position, stored as a CFI anchor (SQLite `BookProgress` table, NOT in `SyncTable`). Restored on reopen by resolving the CFI and scrolling into view. Desktop-only.

### Batch Operation (批量操作)
The JSON envelope `{entity, action, params}` the frontend sends via `executeBatch`. Dispatch semantics live in **one** place: `crates/comind-core/src/services/batch.rs` (`apply_batch`); the Tauri and WASM `execute_batch` commands are thin adapters (transaction wrapping only). See ADR-0048.

### OpEffect (批量操作效果)
What `apply_batch` returns per op: `{value, sync, page_ids}` — `value` goes to the frontend (fire-and-forget), `sync` is `(SyncTable, row id)` pairs consumed by the Tauri layer for `record_and_notify`, `page_ids` drive the in-transaction page touch. WASM ignores `sync`/`page_ids`. Unknown ops are tolerated (Ok with an `error` field), any known-op failure rolls back the whole batch.

### NumberInput (数值编辑器)
The generic number editor (`src/components/common/NumberInput.vue`), the number-type counterpart of **DatePicker**. Mirrors DatePicker's contract: a `v-model` of `number | undefined` (`update:modelValue`), a `placeholder`, and optional `min` / `max` / `step` constraint props; undefined = empty (= `deleteFieldValue`). Renders as an **inline number input + ± stepper buttons** (no popover — numbers need no calendar-like panel). In the block field zone (`BlockFieldZone.list`), a number row's value area replaces the old chip badge with `<NumberInput>` and always shows the input (ghost placeholder when empty), mirroring how `date` rows inline `DatePicker`. Out-of-bounds input is **clamped on blur** to `[min, max]` and, when `step` is set, snapped to the nearest step multiple (base = `min`); free typing of decimals is allowed, and with no `step` the ± stepper increments by 1 with no decimal snapping. The `min/max/step` constraints come from the field definition (see **Field Definition**): both `FieldDefinition` and `PersistedFieldDefinition` carry optional `min?` / `max?` / `step?` slots, configured in the field-definition attribute editor (`TagsLibrary.vue`'s field-template table — a "数值约束" sub-row under each number field; `FieldManagerPanel` is only per-tab column management, not attribute editing). Values are stored through the existing `setFieldValue(blockId, key, value, 'number')` and JSON-encoded by `field-value-codec` (#117), unchanged. See ADR-0055. _Avoid_: NumberEditor (collides with block content editor), number attribute.
