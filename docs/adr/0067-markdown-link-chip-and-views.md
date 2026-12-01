# 0067 Markdown 外链 chip 与视图归属重构

- Status: accepted
- Date: 2026-11-25
- 取代: ADR-0066 的 D1（块类型与视图归属）、D2（URL 落点）、D5（默认视图）、D9（编辑边界）、D10（发现性入口）、D11（序列化）；D3/D4/D7/D8/D12 继续有效

## Context

ADR-0066 把链接做成独立的 `web-link` 块，四种视图都是它的 `format`。上线后的实际诉求是：链接/标题形态应当像普通文本一样参与行内编辑、跨块选区与正文流，而卡片/预览才需要独立块的展示能力。

CoMind 的正文解析链原本完全没有外链段生成：`[[https://…]]` 只在 `content_parse_service` 里产出 `is_external` 的 LinkDraft，但 `sync_links_for_block` 只入 internal links，渲染层的 `external_link` 段类型从未被生成过。也就是说「块正文里的外链 chip」是一个空位，不是既有能力。

Markdown `[标题](url)` 已在字段值的 mini-markdown 渲染里支持，但块正文走 `useContentRenderer` + Rust `renderSegments`，两条链互不相通。本决策把 markdown 外链接进正文链，并按「显示形态决定块类型」重新划分归属。

## 决策

### D1 链接/标题 = text 块正文里的 markdown chip；卡片/预览 = web-link 块

content 字面：`[标题](https://…)`，前后可夹普通文本。chip 是 text 块的**片段**，不是块；四视图仍是同一链接对象的可切换显示，但块身份随视图分组而变：

| 视图 | 块类型 | content |
|---|---|---|
| 链接视图 | `text` | `[URL](URL)`（显示文字=URL） |
| 标题视图 | `text` | `[标题](URL)`（显示文字=alias） |
| 卡片视图 | `web-link` | URL 原文 |
| 预览视图 | `web-link` | URL 原文 |

取代 ADR-0066 D1 的「一个块类型四视图」。理由：查询层读不到 `type`，但正文层读得到——把「像文本一样处理」的形态放回 text 块，跨块选区、搜索、导出自动受益，无需给 web-link 块单独补文本能力。

### D2 Rust 生成 external_link 段，前端只渲染标题

`render_segment_service` 直接扫描 `[标题](https://…)` 产出 `ExternalLink { start, end, url, display_text }`；段覆盖整个字面，`display_text` 是标题。外链不进 links 表（沿用现有约定），因此不走 link 查询路径。行内代码区间由 `inline_literal::visible_text` 掩成空白，代码里的 markdown 链接不出 chip。

前端 `useContentRenderer` 渲染 `<span class="block-link external web-link-chip" data-chip-url="…" data-chip-title="…">标题</span>`；`render-text` 的可见文本同步用 `display_text` 保持偏移换算一致。

segments 严格划分 content 的不变量不变；markdown 字面长 ≠ 可见长由既有的标记单元吸附处理，不新增换算规则。

### D3 视图切换 = 拆旧建新

chip → 卡片/预览：原 text 块拆成「前文本块 + web-link 块 + 后文本块」，前后为空则不建。保留原块 id 给前文本（有子块/字段时跟着走），web-link 块与其后文本块新建。

反向**非对称**：卡片/预览 → chip 是原块就地换形态——web-link 块改回 `text`，content 只写 `[标题](url)`（链接视图写 `[URL](URL)`），保住 id / 位置 / 反链；前后兄弟块一律不动，既不合并内容也不软删。理由：视图切换只关乎这一个链接的显示形态，相邻文本块是用户自己的正文，切换无权搬动它；合并还会让撤销退化成两步。

卡片↔预览互通不拆块，只改 `format.link.view`（同一 web-link 块原地换形态）。

拆出的新块沿用原位序（原块 `pos + 1` / `+ 2`）。保存路径以客户端给的 `pos` 为权威值：`BlockWriteService::save_blocks` 的新建分支走 `BlockService::create_with_pos`，gap 位置只服务「未指定位置」的插入。若新建时忽略显式 `pos`（旧行为按 gap 算法落 `positions[0] / 2`），本地 store 与库内位置不一致，刷新后新块会整体跑到页首。

代价：视图切换不再是同一块的纯 format 变更，块身份会变；这是明确接受的取舍（换取「chip 形态是普通文本」）。

### D4 悬浮条是唯一入口，菜单按宿主分集

悬浮条紧贴 chip / 卡片块浮出，取代 ADR-0066 的 hover「显示为」面板与块入口菜单链接项：

| 宿主 | 菜单项 |
|---|---|
| chip（text 块） | 编辑链接、移除链接、视图切换下拉、复制原始链接 |
| 卡片/预览（web-link 块） | 编辑链接（悬浮条内改 URL）、视图切换下拉、复制原始链接 |

「编辑链接」对 chip 是双输入框（显示文字 / 原始 URL）；chip 文字本身也可像普通文本一样直接编辑，等价于改 alias。对卡片/预览块只编辑 URL：点击后在悬浮条内展开单行 URL 输入框，确认后清空旧元数据并刷新内容，同时保留原卡片/预览视图；取消或 Esc 不修改内容。

### D5 移除链接 = 只去链接关系，保留文字

`[标题](url)` → `标题` 明文，URL 丢弃，块仍是 text。该操作进撤销栈，Ctrl+Z 可找回。移除后「复制原始链接」不再有对象——菜单项由链接关系是否存在决定，不保留失效按钮。

### D6 粘贴与新落点

整段粘贴 URL：落在空 text 块上就地把 content 写成 `[域名](url)`，否则插入新 text 块；不再直接建 web-link 块。抓取成功后异步把域名 alias 换成网页标题；一旦 alias 被改过（当前文字既非域名也非 URL），重抓不再覆盖。

`/web` 斜杠命令与块菜单「转为网页链接」同样落 chip；后者服务存量裸 URL 的显式转换。

### D7 元数据与资源策略不变

抓取通道（Rust `fetch_web_link_metadata`）、本地 asset 化（favicon/封面）、抓取失败降级、全局开关、预览 iframe 的 CSP 策略全部沿用 ADR-0066 D3/D7/D8/D12；sandbox 策略按 D11 调整。

### D8 编辑态与读态同形：装饰隐藏语法字符，不改真源

编辑态用 TipTap/ProseMirror 装饰扩展扫描 `[别名](url)`：给 `[`、`](`、`url`、`)` 挂零宽透明样式，只露别名；读态仍由 Rust 的 `external_link` 段渲染。文档内容一个字都不改，保存、撤销栈与 `inlineMarks` 偏移仍以完整字面为准。行内代码里的字面不装饰，与 D2 的掩白同口径。

隐藏区是**可编辑**的真实文本，两截都不加 `contenteditable=false`：不可编辑的零宽 inline 之后 Chromium 摆不出插入符，`→` 走到 `[` 前会被甩回块首，别名的第一个字永远进不去。取而代之的是**位置守卫** `normalizeHiddenPos`：任何落在隐藏区的光标位置在按键之前收到最近的可编辑落点——前缀格等价于**字面之前**，尾巴格等价于「字面之后」。语法字符因此既挡不住光标，也不会被键盘或输入法改坏。

前缀格必须按「字面之前」处理，不能按「别名开头」：两者像素重合，若判成别名，块首链接前打一个空格就会把空格塞进网址、整段字面被重建成纯文本，链接当场消失（2026-11-26 用户报障）。判成字面之前后，前缀格上的打字/退格/粘贴只动正文，`[url](url)` 一个字节都不动；Delete 按「删下一个可见单元」整条删掉，留下的不会是残骸。代价是别名的第一个字不能从左侧「重打」——改它要先落到别名内部再退格。

键盘按「可见字」而非文档字符定语义：方向键跨过隐藏区；退格/删除只改可见别名一个字符，别名删空则整段 chip 消失；删除键在别名末尾跳过 chip 删右边第一个可见字。标题视图只改别名、URL 不变。链接视图的**任何编辑都整段重建**——打字、退格、Delete、选区删除一律把别名与 URL 两截一起改，删到或改到不再像网址就拆掉隐藏 URL、只留剩下的文字。只改一截会得到 `[新文字](旧地址)`：别名≠URL 立刻被判成标题视图，屏幕文字和跳转目标从此不一致。在别名末尾打空格或标点不算改网址（那是接着写正文），字符落到 chip 右侧、链接保留。

拆成纯文本是可逆的：用户把错字改回来、文本重新合法时，原位重新成 chip。判据是**编辑区间与某段裸网址相交**，不要求网址收在光标之前——改错字时插入点往往在网址中间，只看「光标前那截」永远命中不了，链接就再也回不来（2026-11-27 用户报障）。只包与编辑相交的那一段，同段里其它裸网址不动；行内代码与既有字面内部不参与。程序化写入（加载文档、远程同步）与粘贴不触发，避免把历史内容里的裸网址批量改写。

块首是 chip 时：Home 落在**字面之前**（与块首同一位置），块尾是 chip 时 End 落在别名末尾。chip 顶在块首时前缀格上的退格**不拦**，交回默认路径交给块级合并——拦下来（旧实现）既没删字也没合并，用户看到的就是「按退格没反应」。

`chip.to`（链接之后那一格）必须是**合法插入位**。光标落在这里是常态——退格删掉链接后面的字、按 → 跨过 chip 都停在这。零宽字面本身不提供插入符，落点由守卫在按键前收口，因此 `titleFrom` 与 `chip.to` 都是真实插入位，默认退格也不会啃掉隐藏的 `)`：光标停在 `chip.to` 时退格按「可见的最后一个字」算（链接视图两截一起改，标题视图只掉别名最后一个字），落在零宽字缝里的任何键入都改写到字面之后。

零宽语法让四个边界压在两个像素上：`chip.from` 与 `titleFrom` 重合（前缀格），`titleTo` 与 `chip.to` 重合（尾巴格）。方向键按**视觉格**移动，不按文档位置：落在任一格里按一次 → 只前进一个字，不会卡在同一像素上要按两次才动；从字面之前按 → 直接落到别名首字之后，从别名首字前按 ← 一次跨过整个前缀格。Enter 先把光标送到字面之后再由默认 `splitBlock` 分块，`[别名](url)` 不会被从中间劈成两段；只有光标本来就在字面之前时按 Enter 才就地分段。

隐藏区在 DOM 里是真实文本节点，Shift+方向键、鼠标拖选、双击选词都会把它圈进选区。删除一律按**可见区间**裁剪（`planVisibleDelete`）：别名被整体选中才整段消失，只选中几个字就只掉那几个字，一个别名字符都没选中则字面原样保留；退格、Delete、打字替换选区、粘贴替换选区、剪切五条路径统一走它。不裁剪会啃掉隐藏尾巴，留下 `[飞书文档](https://a.com` 这种残骸，或者整行只剩一个 `[`。

chip 正好在块尾时别名末尾就是这一行的最后一个可见字符，那里的输入按正文处理：键入由 `handleTextInput` 直接插到字面之后；IME 合成绕过该钩子，改在 `compositionend` 之后把别名增长的那一截搬回正文。想改别名末尾的字，先按 → 走到 `chip.to`；块中间的 chip 不受影响，别名末尾打字本来就有明确去向。

悬浮条的编辑链接/移除链接在编辑态走 ProseMirror 事务就地改写，由常规 save 流程回写 store，保留光标与撤销栈；切卡片/预览会拆旧建新，先同步在途正文再走 D3。点击编辑态 chip 只落光标，不被 StarterKit 的 link mark 导航走。

### D9 视图切换的落地语义

四个菜单项都必须真的改变展示形态，判定与落地规则如下：

- **chip 的两种文本视图是别名字面本身**，不存 `format` 开关。切链接视图把别名写成 URL 原文（`[url](url)`）；切标题视图按回退链 **meta.title → 域名 → URL** 取别名（存档见 D12；meta.title 恰为 URL 时跳过落域名，标题视图不产出 `title === url` 的字面）。手写别名被覆盖后靠撤销找回。编辑态走 ProseMirror 事务就地改，避免 store 改写被编辑器防抖回写冲掉。
- **卡片/预览切回文本**时，落到哪个文本视图由点击项决定：链接视图写 URL 原文，标题视图写 `meta.title`（退域名），不再一律取 `meta.title`。
- **拆旧建新必须收拾原块**：chip 整块正文都搬进卡片时，原 text 块若没有子块就删除，有子块则清空内容；只保留前文本的做法会在页面上留下重复的 chip。
- **抓取失败不清空既有 meta**：失败只盖 `error` 与 `domain`，保留 chip 带过来的标题/摘要，否则卡片切回文本时别名会退化成域名。
- **悬浮条由指针持有**：指针进入悬浮条期间冻结目标，宿主块的离场排队与其它 chip 的 hover 都不得改写目标或关闭下拉；同一宿主重复 hover 不重置已展开的下拉。

### D10 键入裸网址即成 chip

粘帖整段网址落 chip，键入同样要落：文本输入时若「光标前的字 + 本次输入的字符」末尾正好是一段网址，就把这一段原地包成链接视图字面 `[url](url)`，光标留在别名末尾——所见即所得，屏幕上文字不变，只是从普通文本变成可点、可悬浮操作的 chip。句中的网址只包它自己，前后文字不动。

网址字面字符集排除空白与括号：`[别名](url)` 用 `)` 收尾，URL 里带括号会让字面解析不完整；中文标点因此天然成为网址边界，`https://a.com，然后` 的逗号不会被吃进 URL。

逐字包裹是安全的：包完光标落在别名末尾，后续字符由链接视图的「打字同步两截」接走，不会重复包裹；只有打到 `https://` 时还不成网址（协议后至少要有一个字符）。

同一套判定还要求斜杠命令把 `https:` / `https:/` 这类中间态也算作「正在写网址」：否则 `https://` 里的斜杠会打开斜杠命令面板，而这个面板是模态层，会 `preventDefault` 掉 Esc，块再也退不出编辑态。

### D11 预览 iframe：跨源补 `allow-same-origin`

预览视图的 sandbox 基础项仍是 `allow-scripts allow-popups allow-forms`，但对**跨源**地址追加 `allow-same-origin`。规则做成纯函数 `previewSandboxFor(target, pageOrigin)`，解析不出 origin 时按同源处理。

理由：缺 `allow-same-origin` 时 iframe 处于 opaque origin，页面脚本读 `localStorage` 抛 `SecurityError: The document is sandboxed and lacks the 'allow-same-origin' flag`，`indexedDB.open` 同样被拒。首屏依赖存储的站点（豆包等）因此直接白屏、控制台满屏红；补上后正常渲染。跨源隔离并不因此失效——父文档仍读不到 iframe 的 DOM 与 location。

反过来，同源地址必须继续不加：`allow-scripts` + `allow-same-origin` 的组合能让页面脚本访问父文档、甚至摘掉自己的 sandbox。笔记里贴本站地址做预览时宁可能白屏，也不交出父文档。

### D12 标题视图别名的单源：meta.title 存档

标题视图别名不再固定取域名，改用抓取到的页面标题，存档在 text 块 `format.webLinkMetas[url]`（chip 宿主可含多颗不同 URL 的 chip，按 URL 键控；无存档的旧 chip 自然落回域名档）。

- **抓取收口 `applyFetchedChipMeta`**：存档无条件更新；alias 本身只在「占位」时跟随抓取结果——占位 = 域名 / URL / 上次存档的 meta.title。用户手动改过的别名不属于占位，重抓永不覆盖；占位含旧存档意味着站点改标题而用户未动别名时，重抓会跟踪到新标题。
- **卡片切回 chip 时带入存档**：卡片 `format.link.meta.title` 非空且不为 URL 时写入 `webLinkMetas`，chip↔卡片往返不丢 meta。
- **链接视图下标题不可改**：编辑弹层在链接视图隐藏标题行（标题 = URL，无信息量），焦点落链接输入框；编辑态键入/删除在链接视图下两截同步重建或拆成纯文本（见 D10 的键入口径），本就不产生「标题 ≠ URL」的字面，无需额外拦截。
- 别名改写沿用同拍补段（读态零裸文本窗口）。

## 已否决的替代方案
| 方案 | 否决理由 |
|---|---|
| 四个独立块类型 | 与正文流的文本操作不兼容，且查询层读不到 type |
| 一个 web-link 块 + format 切四视图（ADR-0066 D1） | 链接/标题形态拿不到 text 块的行内编辑与正文语义；本次明确改为按显示形态分块 |
| 扩展 `[[url|标题]]` 自绘语法 | 与 markdown 生态不兼容；标准 `[标题](url)` 已有字段侧渲染基础 |
| alias 存 format、content 只存显示文字 | 搜索/选区/导出拿到的是显示文字而非 URL，与「URL 是真源」冲突 |
| 视图切换原地换类型（不拆块） | 做不到 chip 前后夹普通文本；选择拆旧建新以保留正文顺序 |
| 移除链接后保留 URL 明文 | 选择保留标题文字、丢弃 URL（撤销可找回） |
| 悬浮条与旧 hover 面板/入口菜单并存 | 同一动作三处入口，菜单规则无法保证一致；悬浮条为唯一入口 |
| 编辑态用原子节点替换整段字面 | 保存要拼回字面、偏移与撤销需另设序列化；且原子内部不能直接打字，与 D4 的「chip 文字可直接编辑」冲突 |
| 编辑态只加 `contenteditable=false`、不加键盘护栏 | ProseMirror 的退格/删除走自身事务，不受浏览器 contenteditable 限制，仍会删掉隐藏字符写坏字面 |
| 按 URL 为 key 把别名存 format/字段值 | 一段正文可含多个链接，块级容器无法逐链接绑定；字段值还会污染全局字段定义与查询列 |

## 后果

### 改动面

| 位置 | 动作 |
|---|---|
| `crates/comind-core/src/types/page_with_blocks.rs` | `ExternalLink` 段加 `display_text` |
| `crates/comind-core/src/services/render_segment_service.rs` | 新增 markdown 外链扫描与段生成 |
| `src/wasm/types.ts` / `crates/pkg` | 段类型同步并重编 wasm |
| `src/composables/useContentRenderer.ts` | 外链 chip 只渲染标题，暴露 data 属性 |
| `src/services/render-text.ts` | 可见文本改用 `display_text` |
| `src/utils/web-link-chip.ts` | 新增：chip 字面读写单源 |
| `src/utils/web-link.ts` | 新增 `previewSandboxFor`：预览 iframe 按源决定是否补 `allow-same-origin` |
| `src/services/web-link-split.ts` | 新增：拆建计划纯函数 |
| `src/services/web-link-actions.ts` | 新增：编辑/移除/复制/拆建/alias 填充动作 |
| `src/composables/useWebLinkChipToolbar.ts` | 新增：悬浮条全局状态 |
| `src/components/Block/handlers/web-link/WebLinkToolbar.vue` | 新增：悬浮条与分集菜单、双输入框 |
| `src/components/Block/handlers/web-link/WebLinkBlock.vue` | 撤除旧 hover 面板与块入口菜单链接项，改驱动悬浮条 |
| `src/components/BlockList.vue` | chip 事件委托、粘贴落 chip、alias 异步填充 |
| `src/composables/useSlashCommands.ts` / `useBlockMenuActions.ts` | `/web` 与「转为网页链接」改落 chip |
| `src/extensions/WebLinkChipExtension.ts` | 新增：编辑态 chip 装饰、键盘护栏、链接视图输入同步、键入裸网址即成 chip |
| `src/extensions/SlashCommandExtension.ts` | `isInURL` 认网址协议中间态，`https://` 里的斜杠不再开面板 |
| `src/services/web-link-editor-actions.ts` | 新增：悬浮条在编辑态的就地改写与即时同步 |
| `src/components/Editor.vue` | 注册编辑态 chip 扩展，补零宽隐藏与光标样式 |
| `tests/web-link-view-switch.spec.ts` | 四项视图切换与编辑态回写的端到端回归 |
| `tests/web-link-typing.spec.ts` | 键入网址即成 chip、行尾补字、句中网址、链接视图退格两截同步的端到端回归 |

### 已知代价

1. 视图切换会变块身份（拆旧建新），反链/字段值不跨形态保留。
2. 菜单写入 chip 字面时方括号替换为全角替身；手动键入方括号仍可能破坏字面语法，导致 chip 拆解。编辑态的键盘护栏覆盖常见方向键/退格/删除与直接输入，IME 组合输入只在「块尾 chip 续写正文」这条路上做了收尾搬移（`chip.to` 上的合成实测由浏览器直接落到字面之后，无需搬移），其它位置的合成编辑尚未覆盖。
3. alias 自动填充只在仍是域名占位时发生，alias 被改过即锁定——永不自动更新到网页新标题；chip 切到链接视图时手写别名会被 URL 覆盖（撤销可找回）。
4. `external_link` 段是新增解析路径，与字段值的 mini-markdown 渲染并存两套实现。
5. 预览只覆盖「跨源正常、同源白屏」这一侧：贴本站地址做预览仍会因严格 sandbox 而无法读存储。若将来要在预览里打开本站页面，需要另设白名单而不是放开全域 `allow-same-origin`。

### 未做

- 编辑态 IME 组合输入（除块尾续写正文外）与跨 chip 拖拽选区的边界语义。
- 粘贴到句中（非空块的行内粘贴）不触发裸网址成 chip，只有键入与整块粘贴覆盖。
- 存量笔记里已存在的裸网址不会追溯成 chip；块上一次也没被编辑过就一直保持普通文本。
- 卡片/预览视图下 chip 语法反向嵌入（一件链接两处显示）。
- 链接块进查询投影与字段化。
- 移动端悬浮条的触摸替代交互。
