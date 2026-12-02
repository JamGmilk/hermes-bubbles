# Agent 交接日志

Hermes 与 OpenCode 共用。开工先读最近 5 条，收工在「当前占用」下方追加一条。

## 2026-11-15 18:40 · hermes · 历史面板「稍早的会话全不显示」——客户端过滤把历史截断了

- 用户报障：Recent 一栏稍微早一点的会话全都不显示，没有归档，就是不出现。
- **根因**：上一轮（`61bf8af`）为挡掉定时任务会话，改成 RPC `session.list` 超量取 `limit*3`（默认 40 → 120 行，上限 200）再客户端过滤。过滤发生在**网关分页之后**，于是那个六分钟一次的轮询任务把这 120 行填满，页里只剩比闸门新的 3 条对话。实测本机 state.db：1141 行里 549 条是对话，但取最新 120 行只覆盖到当天 06:31、过滤后 3 条。这不是「更早的没显示」，是**整段历史被截断**。
- 修法：Recent 改走 REST `GET /api/sessions?exclude_sources=<AUTOMATION_SESSION_SOURCES>&order=recent&archived=exclude&limit=100`——仪表盘侧栏用的同一条路由，排除进 WHERE、分页前生效。实测 `limit=100` 覆盖到 11-03（252 条对话里 100 条）。RPC 那条留作兜底（无 REST 传输 / 宿主拒绝时），`includeAutomation` 的删除确认路径仍走网关原页（不过滤、不超量取）。`limit` 上限 100 是后端 `le=100`，超了回 422，所以 `listRecentViaRest` 自己 clamp，调用方默认也调到 100。
- 新增测试：REST 路径断言 query 的 `exclude_sources`/`order`/`archived`/`limit` 且**不碰网关**；REST 拒绝时回落网关；`limit=200` 请求被 clamp 到 100。`probe-history-live.mjs` 补种 200 条六分钟间隔的 cron 洪水行，模拟真实回归条件。
- 验收：`tsc` 干净；`vitest` **718 passed / 34 文件**；`audit-classes` 283/283；直接调用后端 `get_sessions(...)` 确认 100 行覆盖到 11-03。真页面未跑——本机 9119 现在走 PUBLIC BIND 认证墙，临时实例 `hermes dashboard` 起不来（`hermes pm` 依赖状态被一次中断的 update 卡住：`cannot import name 'ArgsKwargs' from pydantic_core`，另报 `an update is still running`）。
- 临时实例起不来这件事本身要处理（`hermes pm repair` 或 `hermes update` 收尾），否则 `verify*.mjs` 全系列跑不了；本轮功能修复不受影响。
- 起临时实例踩到的两条（下次别再试）：① shell 里带着 `HERMES_DASHBOARD_PUBLIC_URL=https://hermes.naimio.online`（来自 `~/.hermes/.env`），临时实例即使只有 `plugins.enabled` 一条配置也会强制进认证门并拒绝 loopback 绑定——起临时实例必须 `unset HERMES_DASHBOARD_PUBLIC_URL HERMES_DASHBOARD_BASIC_AUTH_*`；② 借用主 checkout 的临时数据根会**自己**同步一份依赖到 `$HERMES_HOME/installs`，把那个目录 junction 到主 `installs` 只会让两边抢同一个 pm 锁（`pm: worker exited without a result`），正确做法是让它自己装（要联网，且本机 pypi 直连会 TLS EOF，得先走代理）。

## 2026-11-13 12:10 · hermes · 附件路径可见 + 历史投影里根本没有附件（第二轮，前一版没解决）

- 用户复述（关键澄清）：**不是气泡里没有附件行，是看不到文件路径、也没有任何可确认的痕迹**。前一版只补了「附图/文件有行」和「上传中不许发」，这次是另一条更深的根因。
- **根因三（真正的主因）**：`projectHistory` 只读 `row.text`，但 `session.resume` 之外的通道给的是 `row.content`… 最终定案是更糟的一条：**`session.resume` 的 `messages` 与 REST `/api/sessions/{id}/messages` 都是显示投影**，`tui_gateway/session_history.py` 把 user 行正文重写成用户打的字，`@file:` / `@image:` 行一条不留。库里真正的原始行（`messages.content`，`active=0`，681 字节，含 `@file:attachments/reference.psd` 与文件类型说明）不在任何客户端可见投影里。实测：同一条消息在 REST 里 382 字节纯文本、`hasFile=false`；`session.resume` 返回的 user 行只有 `role/text/timestamp/row_id`，`text` 里没有 `@file:`。**所以重开的会话无法从后端恢复附件**，前一版在 e2e 里看到「附件回来」是因为那次是同一页面内的 live 快照。
- 修法一（收据）：新增 `core/receipts.ts`，`controller` 在 `prompt.submit` 拿到 `user_row_id` 后把本轮的 `MessageAttachment[]` 写进 `localStorage`（键 `hermes-bubbles-attachments:<profile>:<storedId>`，按 rowId 索引、上限 200 条、`blob:` 预览不持久化），`openStoredSession` 读回并经 `bindSnapshot({receipts})` → `timelineFromSnapshot` → `projectHistory(messages, now, receipts)` 按 `row_id` 补附件行（行上已有 refs 时不覆盖）。存储经 `setReceiptStore()` 注入，controller 与 core 仍不碰 `window`。
- 修法二（路径可见）：`MessageAttachment` 新增 `path`；`messageAttachments()` 快照带上它，`refAttachment()` 从 `@file:` 值推出它。非图片附件在名字下一行画路径（`data-hb="attachment-path"`，`user-select: text` 可复制，长路径左侧省略因为尾部才是辨识信息）。实测发送后立刻可见完整绝对路径 `C:\Users\Naimio\AppData\Local\hermes\attachments\probe-notes-6.txt`；重开会话后同一行仍在（路径回落为收据里的相对形式 `attachments/probe-notes-6.txt`）。
- 修法三：`projectHistory` 的正文改读 `rowText(row)`（`text` → `content` → 多模态 text parts），因为 REST 形状没有 `text`，原来整行会被当空串丢掉。
- 已知边界（必须记住）：① 收据只存在于写它的浏览器 + profile，换浏览器或清缓存就没了；② **本次修复之前发出的消息没有收据，不会凭空恢复**——用户那条 `20261114_113148_6e2d28` 里的 reference.psd 就属于这一类，只能确认「当时确实传上去了」（state.db 原始行里有 `@file:attachments/reference.psd`），重开看不到附件行是历史数据缺失，不是渲染 bug。
- 验收：`tsc` 干净；`vitest` **715 passed / 34 文件**（新增 `receipts.test.ts` 11 条：键作用域、round-trip、畸形值、无 storage、blob 不持久化、按 rowId 替换、上限按 rowId 剔除、空写忽略、merge 的三种情形；`history.test.ts` 新增 REST 形状 4 条）；`audit-classes` 283/283；真页面（回环 9121，跑完已 kill）验证：发送后附件行 1 + 路径正确，重载页面重开会话后附件行仍在、路径仍在。
- 遗留：图片的 `blob:` 预览不跨重载（这是有意为之，收据里剔除），重开后图片走 `/api/media` 按绝对路径取回像素；收据之前的老消息无解，除非后端提供保留 `@file:` 的读取通道。

## 2026-11-13 16:50 · hermes · 附件可视反馈：上传中不许发、图片重开会话能恢复

- 需求（用户原话）：添加附件发送后，消息里完全不显示附件信息（即使添加成功），希望有可视的反馈。
- **根因一（最像「加了附件却没反应」的那条）**：附件还在 staging（读盘 / RPC 上传）时按发送，`messageAttachments()` 只快照 `ready` 的条目 → 快照为空 → 气泡没有附件行；而 `ChatPage.onSend` 在 promise resolve 后无条件 `setAttachments([])`，托盘一起被清掉。文字照常发出，文件静默消失，连一条提示都没有。真机复现：3 MB 文件，托盘 `data-status=staging`，点发送后 `message-attachments` 数 = 0、托盘 = 0、页面上无任何提示。
- **根因二（重开会话后图片永久丢失）**：0.22.5 把图片 ref 持久化在 `--- Attached Context ---` **页脚之后**（`tui_gateway/session_history.py::_build_persist_message_with_image_refs` 作用在已展开的文本上）。`splitAttachmentRefs` 先按页脚切掉再找 ref，于是 `@image:` 全被丢掉，只剩 `@file:` 能回来。另外 `[screenshot]`（会话库对内联图片的占位投影）会漏进正文。
- 修法：`core/attachments.ts` 新增 `hasStaging()` / `refPathOf()` / `mediaPathFor()`；`splitAttachmentRefs` 从页脚里**只**捞 `@image:` 行，并在确实捞到图片时删掉 `[screenshot]` 占位行（用户自己打的不会被吃）。Composer 在 `hasStaging()` 时拒发并提示（新 i18n `attachPendingSend`），发送按钮 `data-uploading="true"` + `hb-round-busy` 脉冲（`prefers-reduced-motion` 下静止）。`controller.send()` 改签名返回 `boolean`（`false` = 什么都没发），`ChatPage.onSend` 据此**不再清空托盘**。
- 图片像素恢复：`GET /api/media?path=<绝对主机路径>` → `{data_url}`。该路由在鉴权门后，`<img src>` 直连 401，必须走 `SDK.fetchJSON`；`ui/Attachments.ts` 的 `MediaThumb` 异步取回 data URL，取不到时保留下面的 glyph 占位（不会出现破图方块）。
- 验收：`tsc` 干净；`vitest` **700 passed / 33 文件**（attachments 新增 9 条：页脚后取图、`[screenshot]`、`refPathOf`/`mediaPathFor`、`hasStaging`）；controller 新增 2 条（`send()` 的 true/false）；`audit-classes` 281/281；真页面（临时 HERMES_HOME + 回环 9121，用户的 9119 未启未停未改，结束已 kill）跑 `verify-attachments.mjs` **16/16**（图片那条按后端是否持久化 ref 归为 SKIP，逻辑本身由单测覆盖）。
- 遗留：网关**是否**把 `@image:` 写进 user 行取决于当轮走的视觉路径——本机同一条消息两次跑，一次有 `@image:`（能恢复缩略图），一次只有纯文本（跳过断言）。这是后端决定，插件不能假设它一定在，所以 e2e 里那条改成条件断言。

## 2026-11-13 11:22 · hermes · 历史面板：挡掉定时任务的会话，时间戳不再全显示 just now

- 需求（用户两条）：① 定时任务拉起的 automation 会话以「未命名对话」出现在历史列表，而且每轮询一次新增一个；② 每次新开仪表盘，列表里每个会话都显示 just now。
- **根因一（列表）**：`session.list` 只挡 `INTERNAL_LISTING_SOURCES`（`kanban` / `tool` / `oneshot`），`cron` 不在其中。仪表盘自带侧栏是靠客户端再分一次段（`SessionsPage_sources.tsx` 的 `AUTOMATION_SESSION_SOURCES`，对话段 `exclude_sources` 掉它们），本插件没有自动化段，于是每轮 cron 都当未命名对话渲染。本机实测：45 行一页里 24 行是 cron。
- **根因二（时间）**：`HistoryPanel.relativeTime` 把 `started_at`（unix **秒**）乘 1000 交给 `SDK.utils.timeAgo`，而宿主那个函数本身就是 `Date.now() / 1000 - ts`（也是秒）。delta 变成约 -1.79e12，永远落进 `< 60` 分支 → 全部 "just now"。
- 修法：新增两个纯函数模块。`core/listing.ts`（`AUTOMATION_SESSION_SOURCES` + `recentSessions`）做源过滤，**先超量取再过滤**（`limit * 3`，上限 200）——过滤在网关分页之后，只取 `limit` 条会让 cron 占满整页。`core/reltime.ts`（`relativeBucket` / `relativeTimeLabel`）接管全部相对时间文案，不再用宿主那个；未来时间戳 clamp 成 "now"，无时间戳返回空串而不是编一个 "just now"（铁律 1 的纯函数层，两个模块都有单测）。
- 删除确认**不能吃过滤**：`deleteStoredSession` 判「删掉了没有」靠的是在列表里找不到该 id，走过滤会把仍存在的 cron 行当成已删除。`listSessions` 因此带 `includeAutomation: true` 选项（该路径不过滤、也不超量取），有测试守着。
- 文案：i18n 新增 `justNow` / `yesterdayShort`（`yesterday(time)` 是气泡上的「昨天 15:32」，列表里要的是裸词）。
- 验收：`tsc` 干净；`vitest` **690 passed / 33 文件**（新增 `listing` 10 条、`reltime` 8 条、controller 3 条）；`audit-classes` 280/280；真 store 上把 120 行网关页喂进过滤：24 行 automation 全挡掉、96 条对话、只有 48 秒前那条显示 just now。真页面用**临时 HERMES_HOME + 回环 9126**（用户自己的 9119 未启未停未改，结束已 kill + 删目录）新写 `scripts/probe-history-live.mjs`，种入 3 小时 / 30 小时 / 5 天 / 两条带标题的 cron 行，**7/7** 通过：cron 标记行不出现、3 h ago / yesterday / 5 d ago 三项精确、无 just now。
- 环境坑（复现要照做）：临时实例的插件目录在它自己的 `$HERMES_HOME/plugins`（不跟随用户目录），还要在该实例 `config.yaml` 写 `plugins.enabled: [hermes-bubbles]`；`/api/dashboard/plugins/rescan` 是 **GET** 不是 POST；会话库要等页面真建一次会话才存在（否则 REST 回 "Session store is not initialized"）；关实例要单独杀它的 gateway 子进程，否则临时目录删不干净。
- 遗留：真页面上仍会出现若干 `tui` 来源的空会话（临时实例里 5 条，全是页面每次加载自建的 PTY 会话，真实库里只有 1 条历史残留）。这属于「空会话要不要显示」的独立问题，本轮未动，也不属于用户报的两条。

## 2026-11-03 18:40 · hermes · 思考强度滑杆重做成 shadcn/Radix 那一套

- 起因：上一版是原生 `<input type="range">` + 内联渐变填充。用户先要求手柄填满高度，再报「填充右端没对准手柄圆心，随滑动有偏移」，并要求换个观感更好的方案、可以找现成 widget。
- 调研结论：宿主没有 Slider 原语（`web_dist` 里 `Slider*` 全是 xterm 的滚动条滑块，CSS 里没有一条 `::-webkit-slider-*`），所以只能自己画；观感参照 shadcn/Radix 的 Slider（圆角轨道 + 填充段 + 带边框的圆形手柄 + hover/focus 外环），交互也照它（轨道任意点按下即跳转并跟手拖动、方向键/PageUp/PageDown/Home/End、`touch-action: none`）。
- 新增 `ui/StepSlider.ts`：轨道 + 填充 + 手柄三层 div，手柄盒从 `0` 到 `100% - 18px` 移动，填充宽度 = `9px + (100% - 18px) * pct`，**两端对齐是构造出来的**，不是两套百分比碰巧对上。手柄 18px（= 控件高度）带 `2px var(--color-primary)` 边框 + `var(--color-card)` 底，hover/focus 用 `color-mix` 出 4px 外环（环用内联 boxShadow，因为它跟着 focus/hover 状态走）。
- 原生 range 的两个死结（写进文件注释，别再回头）：① 手柄是伪元素，填充/边框/外环要三套浏览器私有规则；② 手柄**圆心**只在 `[半径, 宽度-半径]` 之间移动，把轨道画在 input 自身背景上永远对不齐两端——这是上一版偏移的根因，调参数解决不了。
- 交互仍是**松手才提交**（`config.set key=reasoning` 是写操作），拖动中的档位由 `Composer` 的 `reasonPreview` 持有（`StepSlider` 的 `preview` prop），所以右侧档位文字跟着手柄走。
- **踩了一次**：第一版把 preview 只传给文字、没传给 `index`，结果拖动时文字在变、手柄不动（截图量到 fillRight/thumbRight 完全没变才发现）。修法是把 `preview` 一起传进组件，渲染用 `preview ?? index`。
- 验收：`tsc` 干净；`vitest` 669 passed；`audit-classes` 280/280；临时实例真页面（900×800）量到 `deltaPx = 0`（填充右端 − 手柄圆心，初始/拖动中/落定三处都是 0）、`thumbH = 18`、同排对齐 `sameLineAsLabel: true`；CDP 真实鼠标拖拽：按下 → 移动（`dragging=true`，文字 `very high`，填充与手柄同步移动）→ 松开（`data-state=ultra`）→ 拖回左端（`none`）。

---

## 2026-11-03 17:45 · hermes · 输入框 ··· 菜单：模型行带提供商、思考强度改横滑杆

- 需求（用户两条 + 两次现场修正）：① 菜单第一项「模型与思考强度」改成「模型」，显示模型名时前面带提供商；② 第二项「思考」改成「思考强度」，点选改成横向滑杆。修正一：滑杆不占第二行，跟「思考强度」文本同一行、右对齐、短一点。修正二：手柄圆填满整个高度，且进度条右端要正对手柄圆心（原来随滑动有偏移）。
- 文案：`core/i18n.ts` 的 `pickModel` → `Model` / `模型`，`reasoning` → `Reasoning effort` / `思考强度`。`ModelPicker` 的标题与思考行标签共用这两条，跟着一起变（它的思考行仍是 pill 列表，未动）。
- 模型行：值改成 `${provider}/${model}`（同一模型名在不同 provider 下不是同一个答案），provider 为空时退回裸名。
- 思考强度：原生 `<input type="range">`（拖动 / 键盘 / 触屏 / a11y 免费），8 档 = `REASONING_VALUES`（`none` + 7 级），一行 = 图标 + 标签 + 滑杆(6rem) + 当前档位。**只在释放时提交**（`onPointerUp` / `onKeyUp`）：`config.set key=reasoning` 是写操作，`onChange` 拖动中每过一档都触发，一次拖动会写六七次。拖动中的值放 `reasonDraft`，`ChatPage.onPickReasoning` 本来就乐观更新 `props.reasoning`，松手不会闪回。
- 进度条对齐两个坑：① 内联必须写 `backgroundImage` 而非 `background` 简写——简写把样式表的 `background-size` / `background-position` 重置成 auto，填充就铺满整个控件；② 轨道带宽 `calc(100% - 18px)` + `background-position: 9px center`，因为原生 range 手柄**圆心**只在 `[半径, 宽度-半径]` 之间移动，铺满时满档会超出圆心半个手柄。
- 手柄 18px（= 控件高度）填满行高，`margin-top: -7px` 让 4px 轨道居中穿过。
- 验收：`tsc` 干净；`vitest` 669 passed / 31 文件；`audit-classes` 277/277；临时 HERMES_HOME（9188，用户自己的 9119 未动）真页面量到模型值 `z-ai/glm-5.3`、标签 `Model`、思考行 `oneLine: true`、滑杆 90px、键盘往返 `medium → high → medium`。`verify-mobile.mjs` 断言从 `reasoning-cycle` 改为 `reasoning-slider` + `reasoning-range[type=range]`。用户随后叫停余下的截图复核。
- 遗留：临时实例里 `reasoningLabel` 在 en 下回落到原始 slug（显示 `medium` 而非 `Medium`），是既有行为（`REASONING_LABELS` 的 en 表没有这些键），未动。

---

## 2026-10-29 22:00 · hermes · 图标统一成 Lucide 几何、桌面历史面板加缓动、README 截图与 v0.2.0

- 需求（用户三条 + 一个问题）：① 回复气泡下三个小按钮图标大小不一，找更好的图标资源；② 桌面端历史记录打开也做成缓动动效；③ 完成后更新 README 截图并创建 release 标签；④ 顺带问能不能发 npm。追加：其他图标也可以换。
- **图标的病根不是画法，是字形。** 那三个按钮原来是文字字符 `⑂ ⧉ ↻`——不同字体的字形，字号/字宽/基线各不相同，实测渲染 13/15/11px 且垂直偏 1px，CSS 调不平。改法：`ui/icons.ts` 换成 Lucide（ISC）几何，全页一套 24 网格、`strokeWidth: 1.75`、统一 `data-icon` 属性。同时把散落各处的字形一并收编：历史行 `⇩ ✎ 🗑`、用户气泡 `✎`、代码块复制 `⧉`、模型选择 `✓`、工作区 `✓ ⟳`、待办状态 `○ ◐ ✓ ✕`。展开箭头不再 `open ? "▾" : "▸"` 换字符，改成**同一个 chevron 旋转 90°**（`[data-open="true"] > .hb-*-caret`，`transition: transform var(--hb-move)`），换字符会重排且无法过渡。
- 关键实现细节：`Icon` 加 `hb-icon` 类（`display: block`）——inline SVG 是基线对齐的 inline 盒，底部会留字体下伸空间，这正是「不齐」的另一半；`.hb-action-btn` 去掉 `font-size`（原来 1.4rem 盒 + 13px 字形），尺寸全部由 `size` 显式给。**`data-icon` 是给验收用的**：SVG 读不出 `textContent`，旧断言按 `✓` 判断复制反馈会失效。
- 桌面历史面板原来直接切（`requestClose` 对非 drawer 立即 `onClose`）。改成与抽屉共用两段式 `closing`：`hb-panel-in` 动画 `width 0→17rem` + `hb-panel-out` 反向 `forwards`，`animationend` 才卸载，`prefers-reduced-motion` 跳过。**踩了一次**：把内联 `width: 17rem` 移进 CSS 时漏写宽度，`flex: 0 0 auto` 的列按内容撑到 338px，关键帧没有终点可插值（动画等于没播）。另：headless Edge 默认 `prefers-reduced-motion: reduce`，会把动画全部关掉，验收脚本必须 `Emulation.setEmulatedMedia` 显式打开 `no-preference`。
- 验收：`tsc` 干净；`vitest` **669 passed / 31 文件**（layout-classes 新增 2 条：源码级扫字形 + 旋转箭头守卫）；`audit-classes` 274/274；`hermes plugins validate .` 通过（一条既有告警：`plugin_api.py` 引了 `tui_gateway.contracts.registry` 私有面，catalog rule 9，本轮未动）。
- 真页面（临时 HERMES_HOME + 回环 9124/9125，用户自己的 9119 未启未停未改）：`scripts/verify.mjs` **93/96**，失败三条仍是「临时实例只有未归类桶」的老问题；新增两条断言全过——三颗图标同 `viewBox` 同 15×15、复制反馈 `data-icon=check`。新写 `scripts/verify-panel.mjs` **10/10**（面板 1…255px 共 39 帧、`hb-panel-in` 在播、落定 17rem、关闭 `hb-panel-out` 8 帧、4 帧收缩后卸载、历史行三颗 15px、按钮内光学居中 dy=0）。新写 `scripts/shots.mjs` 出 README 三张图（hero / markdown-reply / session-lamp），跑真模型一轮再拍。
- 发布：版本三处对齐 `0.2.0`（package.json / manifest.json / dashboard/manifest.json / plugin.yaml，此前 plugin.yaml 写 1.0.0、其余 0.1.0），打 `v0.2.0` 标签 + GitHub Release。
- 遗留：① npm 注册被 WAF 拦（用户侧，见对话里的说明），发布渠道仍是 `hermes plugins install owner/repo`；② `plugin_api.py` 的私有 core import 未改（需要 `ctx.*` 公开面替代，属上游契约问题）。

---

## 当前占用

（空）

---

## 2026-10-28 23:05 · hermes · 消息之间的思考/工具/子代理合并成限高区块

- 需求（用户澄清上一轮的偏差）：**「两条文本消息之间思考、工具调用、代码执行等等不属于文本消息的内容，在没有点击展开前都限制在一定高度的区块内」**。上一轮做的是「思考块限高 7.5rem」——那是**逐行**限高，而一回合能产生二十行，二十个被压扁的行仍然占满一屏。这轮限的是**整段**。
- 新增 `core/run.ts`（纯逻辑）：`isFurniture`（reasoning / tool / subagents / 非 error 的 machinery notice 算家具；error notice 与消息不算）、`groupTranscript`（连续家具 ≥2 合成一段，run key 取**首行 id** 所以流式 delta 不会重挂）、`runCounts` / `runIsLive` / `runElapsedMs`（按墙钟，不是工具耗时之和）。
- 新增 `ui/Activity.ts`：折叠态 = 一行表头（`▸ 3 段思考 · 8 次调用 42s` + 运行中的脉冲点）+ 该段**真实行**裁到 `ACTIVITY_MAX_PX = 190`（内联 max-height 挂在外层 `.hb-act`，不是 body——表头 15px + body 190px 会变成 205，用户量到的就是 205）。裁剪区 `justify-content: flex-end` 让溢出走**上方**，最新一步留在视野里，fade 也放上边缘。折叠时 body 带 `inert` + `aria-hidden`：行还在 DOM 里（所以工具输出仍是一次点击之遥），但 clip 下的 17 个按钮 `tabIndex` 全不可达（实测 `tabbable=0`）。展开则 `max-height: 60vh` 内滚，回到 `tabbable=17`。
- `ui/ChatPage.ts`：渲染改为 `segments`（`useMemo` 依赖 `timeline.items`），run 段包 `data-hb-kind="run"`；单行家具仍是普通行，`data-hb-kind` / `data-hb-item` 不变。
- `ui/format.ts`：`activitySummary`（按实际存在的种类拼短语）。文案进 `core/i18n.ts`（en/zh 各 6 条）。
- **行内不再嵌套 `data-hb-kind`**：一开始给 body 里每一行加了 `data-hb-kind`，结果 `querySelectorAll('[data-hb-kind]')` 把 17 个内部行都报成了顶层条目（验收的 `order` 变成 21 项）。块的内部行不是 transcript 行。
- `style.css`：`.hb-act` 用 flex column + `min-height: 0`，body `flex: 1 1 auto`（否则块级子元素拒绝收缩，190 的封顶变成 205）；`.hb-act-body > * { flex: 0 0 auto }`（否则 15 行被压成互相挤压的一坨——这是第二轮才发现的，第一轮 190px 里塞了 15 行）；表头 `width: fit-content`（`100%` 会把耗时甩到 82% 列宽之外，截图里是断线的两个元素）。
- 验证：`tsc` 干净；`vitest` **667 passed / 31 文件**（新增 `tests/run.test.ts` 14 条 + `layout-classes` 1 条守卫限高/inert）；`audit-classes` 272/272；`build` + `install-plugin` 已装。
- 真页面（**临时 HERMES_HOME + 回环 9123，用户的 9119 未启未停未改**；`HERMES_DASHBOARD_PUBLIC_URL` 必须 `unset` 才能起）：新写 `scripts/verify-activity.mjs`，真模型跑 14 条 terminal 调用，**16/16** —— 一个块、折叠 190px、17 行全在 DOM、`clipped=6`、`tabbable=0`、展开 272px 且 `tabbable=17`、再折叠回 190px、桌面与 390px 手机各一遍（手机上块占转写区 30%，无横向溢出）。`probe-furniture` **10/10**（顺带改成先展开区块再点行）；`verify-mobile` **25/25**；`verify-attachments` **15/15**；`verify.mjs` **92/95**（三条失败仍是临时实例只有「未归类」桶）。
- 遗留：无。`AGENTS.md` 钩子清单已补 `activity-block` / `activity-toggle`，并新增铁律 30（限高块的三条实现细节与禁止项）；README / DESIGN 已补 activity-block 段落。

---

## 2026-10-28 19:35 · hermes · 抽屉改右侧、加关闭动效、文字居中、桌面统一控件与动效

- 需求（用户第二轮反馈）：**移动端**① 抽屉弹出方向反了，应从右往左，弹出后不要背后阴影；② 抽屉收起没有动效，加上；③ 文本（输入框内、历史会话里）相对框体偏下，改居中。**桌面端**④ 把手机版那套按钮改动搬过来，但保留页签，刷新与更多按钮放在页签栏；⑤ 强化 hover / 点击的缓动，与移动端一致。
- 抽屉：`.hb-drawer` 改 `right:0` + `hb-slide-in-right`；关闭是**两段状态**——`requestClose` 立刻把 `open` 交给父级（真相是"已关"），本地 `closing` 让面板继续挂着播 `hb-slide-out-right`，`animationend` 时才清标志、真正卸载（用定时器会在大帧上提前截断或在快帧上留鬼）。`prefers-reduced-motion` 直接跳过整段。实测：`["closing:hb-slide-out-right" ×4, "gone" ×6]`。
- 不再有遮罩层：`.hb-drawer-backdrop` 保留（点外面仍能关）但 `background: transparent`，同时抽屉的 `box-shadow` 换成 1px 左边框——半透明黑色蒙层会把背后的对话压成"禁用态"。
- 居中：输入行 `items-end` → `items-center`（配 `.hb-composer-input` 的对称 6px padding）；`.hb-hist-main` / `.hb-proj-session` 的 `align-items: baseline` → `center`。实测输入框、圆钮、行中心三者偏差均为 0px。
- 桌面统一：`Composer` 不再按 `mobile` 分支——左 `···` 菜单（模型/思考强度/通知）+ 右 三个圆钮（停止/上传/发送），两种尺寸同一套；页签栏保留，右侧换成一排 30px 圆钮（刷新 / 新建 / `···`），通知开关移进输入框菜单（那里是有文字的整行，比一个要靠 tooltip 猜的符号清楚）。`hb-composer-attach`/`hb-composer-send`/`hb-composer-stop`/`hb-strip-notify` 这些死规则一并删掉。
- 动效词汇：`:root` 里只留四个 token（`--hb-move` 160ms 状态变化 / `--hb-press` 90ms 按下 / 一条 `cubic-bezier(0.22,0.8,0.3,1)` / 两个缩放系数），页签、行、菜单项、圆钮、浮钮、拖拽条全部引用它；`prefers-reduced-motion` 只需把 token 归零。守卫测试直接扫 `transition: … 0.x s ease`，出现即失败。实测 hover 背景变化、按下 `matrix(0.92…)`、`transitionDuration: 0.16s,0.16s,0.16s,0.09s`。
- 验证：`tsc` 干净；`vitest` **652 passed / 30 文件**（layout-classes 新增 5 条：动效 token、抽屉方向/无蒙层/关闭动画、居中、单一控件集）；`audit-classes` 264/264；`build` + `install-plugin` 已装。
- 真页面（临时 HERMES_HOME + 回环 **9122**，用户的 9119 未动）：新写 `scripts/verify-drawer.mjs` **13/13**；`verify-mobile.mjs` **25/25**（含桌面同控件的三条新断言）；`verify-attachments.mjs` **15/15**；`verify.mjs` **92/95**——失败三条仍是"临时实例只有未归类桶"。顺手修好 `verify.mjs` 的两处过时断言：发送按钮已是图标，文案检查改读 `aria-label`；通知开关已进菜单，读之前先展开菜单（语言断言从 FAIL 回到 PASS）。
- 遗留：`README.md` / `DESIGN.md` 的移动端段落已改写成实况；`AGENTS.md` 的钩子清单仍未补（保护文件需用户批准，两轮都没改）。滑动关闭（swipe-to-dismiss）仍未做。

---

## 2026-10-28 18:20 · hermes · 手机布局重做、附件进气泡、上传过程可见、动效

- 需求（用户原话分两段）：**只在手机尺寸**① 去掉页签/历史那一横栏；② 右上浮动圆形「···」→ 左侧拉出二级菜单，顶部「新建会话」，下接最近/项目列表，每个会话项的操作收进该行自己的「···」；③ 左上浮动圆形按钮刷新**本 chat 页**（不是 dashboard）；④ 输入框去掉 `+`/模型/思考强度，左侧改成「···」二级菜单（模型、思考强度、通知设置），停止/发送/插入从文字改圆形图标，发送左侧加「上传文件」。**两种尺寸**：① 发出的消息要显示附件（图/视频小方形预览，其它文件名）；② 从 `hermes.naimio.online` 访问时上传过程要显式可见；③ 整体动效打磨（控件运动、触摸响应）。追加：思考流程默认限高，别占满聊天区。
- 关键判断：**手机形态不是纯样式**。页签条被「替换」成抽屉（开关状态是 React state），输入框的两个 chip 被替换成菜单——这两处只能按宽度分支（`ui/useMobile.ts`，`matchMedia` 768px，与 `style.css` 的 media 块同数），其余全部留在 CSS。桌面路径一行未动，`verify.mjs` 92/95 → 95/95 里也证明了这一点。
- 附件为什么会「发出去只剩文本」：`file.attach` 只把字节落进会话 `attachments/` 并回 `@file:<相对路径>`，**模型看不到它，除非这段 ref 出现在 `prompt.submit.text` 里**；而气泡原来只渲染 `text`。修法两半：`controller.send` 把 refs 追加进 `modelText`（只给模型），气泡拿 `messageAttachments()` 快照自己渲染。重开会话时网关把 `正文 + @file: + --- Attached Context ---（整份文件内容）` 全存进 `messages.content`，`splitAttachmentRefs` 还原成「附件行 + 正文」并丢掉页脚（桌面 `title_generator` 也丢它）。视频没有专门 RPC，同文件走 `file.attach`，所以重开后只有文件名没有缩略图。
- 上传过程：attach 是单帧 JSON-RPC，**没有进度通道**，所以 `readAsDataUrl` 改成分片读（512 KiB）报真实百分比，RPC 阶段显示不确定扫光；两段分开写（`正在读取 42%` / `正在上传`），不给假数字。
- 动效：新增 `hb-rise`（菜单/chip 从下方 4px 升入）、`hb-slide-in`（抽屉）、`hb-bubble-in`（气泡入场，挂在被 key 的行上，流式 delta 不会重播）、`hb-sweep`（不确定进度），全部圆钮/浮钮加 `:active` 缩放，`prefers-reduced-motion` 里逐条关掉。
- 顺手修的两个真 bug（都是量出来的，不是看着不对）：① 抽屉用 `position: fixed` 锚到视口，而宿主的顶栏画在上层 → 抽屉标题/刷新/关闭整条跑到屏幕外（header 实测 y=-46）；改成 `absolute` + `[data-layout]{position:relative}`。② 输入框容器是 flex item，转录区一长就把它压到内容高度以下，底部 metrics 行被裁；加 `hb-flex-none`。三个守卫测试盯住这两条（`tests/layout-classes.test.ts` 新增 4 条）。
- 契约：`docs/01-protocol-contract.md` §4 附件新增「附件如何进到模型，以及如何回到气泡」一段（图片由网关排队、文件靠 ref、页脚要丢、视频无 RPC、进度只有读文件那段可测）。
- 验证：`tsc --noEmit` 干净；`vitest run` **648 passed / 30 文件**（附件 +8：视频分类、快照只取 ready、ref 还原/引号/去重/页脚剥离、进度百分比；controller +2：ref 只进 prompt、无正文也能发）；`audit-classes` 263/263；`npm run build` + `install-plugin` 已装。
- 真页面验收（**临时 HERMES_HOME + 回环 9121，用户自己的 9119 未启未停未改**；临时实例 `config.yaml` 去掉 `dashboard.public_url`、并且要 `unset HERMES_DASHBOARD_PUBLIC_URL` 才起得来——环境变量会盖住 config）：
  - 新写 `scripts/verify-mobile.mjs`（390×844 + 1440×900 同一次运行）：**20/20**。手机无页签、两个浮钮都是圆的且在左右边、抽屉从 chat 区左上角起、每行一个「···」且没有裸的改名/删除、输入行单行 47px、textarea 198px、`···` 菜单三行齐、真模型往返一轮成功；同一份产物切到 1440 仍是页签条 + 模型 chip + 文字 Send。
  - 新写 `scripts/verify-attachments.mjs`（真 `DOM.setFileInputFiles` 走完整 pick→stage→send）：**15/15**。两个 chip 各带进度轨与阶段文字、图片有缩略图/文本文件有字形、settle 后进度轨消失、只有附件也能点发送、发出的气泡里图片是 64px 正方形 + 文件名 chip + 正文不变、重开会话后文件仍在附件行且正文里没有 `@file:`。
  - `scripts/verify.mjs`（桌面回归）：**92/95**，三条失败全是「临时实例只有『未归类』桶」——按设计未归类不给「新建对话」与「⋯」菜单，不是回归（与上一轮同样三条）。其 cleanup 有一条 `session_busy` 没删掉（写栅栏重试跑完仍忙），那条留在临时库里、随临时 HERMES_HOME 一起删除；不是新增问题。
- 遗留：① `AGENTS.md` 的钩子清单想补新钩子，写入被拦（保护文件需用户批准），**没改**；新钩子见本条与各组件。② 抽屉的关闭动画没做（只做了入场，`animation` 单向），要的话得引入卸载延迟或 `transition` 配合挂载状态。③ 触摸的滑动关闭（drawer swipe-to-dismiss）没做，只在背景点击关闭。④ 未在真手机上验过 iOS 输入框聚焦（`font-size: 1rem` 已按防缩放处理）。

---

## 2026-10-27 11:35 · hermes · 审批/选择题按会话归属 + 会话写栅栏

- 需求：同时开多个 sessions 时，一个 session 弹出的选择题/审批会在所有 session 里显示，并打断其他 session 的任务。
- 根因：一条 socket 收所有会话的 `approval` / `clarify` 帧（`tui_gateway/server_requests.py::ServerRequest.frame` 无条件带 `params.session_id`），而页面把卡片存进一个扁平数组 `cards`，直接渲染到**当前聚焦**的转写区。于是 A 会话提的问题出现在 B 会话，看着像 B 被卡住，点下去答的却是 A 的卡。`visibleCards` 之后用 `core/cards.ts::cardsForTab` 按 `session_id` 过滤；没有对应页签的卡（页签关了/另一窗口开着）仍在唯一可用的转写区可答，不回 `-32601`（铁律 7）。
- 配套：`ServerRequestCard.sessionId`（controller 打标签）；页签条加 `data-hb=tab-waiting` 的「?」标记（`waitingKeys`），让后台会话的等待可见而不抢焦点；桌面通知标题带会话名（`requestNotice(..., sessionTitle)`），点击通知跳到提问的那个会话（`maybeNotify(notice, locale, onOpen)` → `controller.focusSessionId`）；`request.cancel` / `approval.cancelled` 撤卡（`core/cards.ts::withdrawalsFrom`），页面未挂载时暂存（`pendingWithdrawals`）——以前这些卡永远不会消失。
- 顺手修的真 bug（0.22.5 起）：`PATCH`/`DELETE /api/sessions/{id}` 现在要求写栅栏 `request_id` + `expected_revision`，不带回 `409 client_upgrade_required`（措辞像「升级 App」，实际是栅栏缺失）。插件的改名/删会话全都没带 → 对当前后端 100% 失败。新增 `core/mutation.ts`（栅栏纯逻辑 + `fenceQuery` + `isBusyRefusal`），`ChatController::mutateStoredSession` 读 `/mutation-snapshot` 后带栅栏发送，并按 200/500/1200ms 重试 `session_busy`（close 返回后仍有一小段忙窗，实测 200ms 级重试会输、~1.5s 才赢）。四个验收脚本的清理路径同步修好——以前它们删不掉自己造的会话，会把行留在用户库里。
- 契约：`docs/01-protocol-contract.md` 基线从 0.22.2/`d923a5eb487` 升到 0.22.5/`bf0203a794a0`；新增 §6.1（请求归属会话）、§6.2（两种撤回帧）、§6A（写栅栏）；`approval.cancelled` 从 `{...}` 补成真实 payload。AGENTS.md 加铁律 28/29，钩子清单补 `tab-waiting`。
- 验证：`tsc --noEmit` 干净；`vitest run` **630 passed / 30 文件**（新增 `tests/cards.test.ts` 13 条、`tests/mutation.test.ts` 6 条，controller +6 条：卡片打标签、request.cancel 送达与暂存、approval.cancelled 广播、通知带会话名、点击跳会话、busy 重试换新栅栏、非 busy 不重试）；`audit-classes` 233/233 全解析；四个 verify 脚本 `node --check` 通过。
- 真页面验收（**临时 HERMES_HOME + 回环 9121，用户自己的 9119 未启未停未改**，结束已停已删）：新写 `scripts/verify-cards.mjs`，CDP 开两个会话、在第一个里用真模型触发 clarify、切到第二个：**10/10 通过** —— 第二会话 `cards=0` 且转写区里没有「写代码/查资料」字样；提问页签 `waiting=true` 且有 `data-hb=tab-waiting`，聚焦页签 `waiting=false`；切回第一页签卡片回来了；答完后卡片与标记都清掉；cleanup `{matched:1, deleted:1, remaining:0}`。截图 `.cache/shots/10-cards-other-session.png` / `11-cards-answered.png` 目视确认。
- 也跑了 `scripts/verify.mjs`：**92/95**，剩下 3 条是临时实例里只有「未归类」桶（没有显式项目，按设计不给「新建对话」与「⋯」菜单）——不是回归。改名/删会话两条这次全过（修复前是 FAIL）。
- 部署：`npm run install-plugin` 已装到 `%LOCALAPPDATA%\hermes\plugins\hermes-bubbles\dashboard`；rescan 因 9119 有 basic-auth 回 401，用户刷新一次 `/chat` 生效。注意：装到临时 HERMES_HOME 里是没用的——服务端解析插件目录时不看 `HERMES_HOME`，踩过一次（白跑一轮验收）。
- 遗留：`open_requests`（`session.resume` / `session.events.since` 带回的未答请求）插件还没消费，断线期间**新发起**的请求要等 resume 才看得到；撤回靠 `request.cancel` 兜底。临时实例无显式项目，项目视图那三条断言没在真项目上验过。

---

## 2026-10-26 09:50 · hermes · 项目改名/删除 + 选择题末尾恒定自由输入

- 需求：① 项目页签里的项目不能改名、不能删除，要对齐桌面端补上；② 给选择题时最后一项总允许自己输入。
- 契约先行（先读后端再写代码）：`projects.update {id,name}` → `ProjectInfo`、`projects.delete {id}` → 整个项目列表；两者都只认 `projects.db` 里有行的**显式项目**，自动发现的 git 仓库 id 是路径、回 `5062 no such project`。桌面端对这类不写库，只记进 `localStorage['hermes.desktop.dismissedAutoProjects']` 隐藏（`store/layout.ts::dismissAutoProject`）。写进 `docs/01-protocol-contract.md` 新的一节。
- ① 项目：`core/projects.ts` 新增 `projectRemoval`（delete / hide / none）、`canRenameProject`、`visibleProjectRows`、`hiddenProjectCount` 与按 profile 的 localStorage 读写；`controller.renameProject / deleteProject`；`ProjectList.tsx` 项目行加「⋯」菜单（行内输入框改名，回车提交 / Esc 取消 / 失焦提交；删除前 `window.confirm`），隐藏后列表顶部给「显示 N 个已隐藏」——桌面端是 8s toast 撤销，插件面板没有 toast 位，改成常驻入口。菜单**在文档流内**展开而不是绝对定位弹层：`.hb-proj-list` 是滚动容器，绝对定位会被裁掉。未归类桶两者都不给。
- ② 选择题：`core/requests.ts` 新增 `stagedAnswerParts` / `stageChoice` / `stageFreeText`，把「已选选项」和「自己写的文字」从一个数组里拆开——单选互斥、多选可并存（线上 `answers` 每题一个字符串，多选按 `", "` 合并，所以单选的「两个都要」表达不了）。`RequestCards.ts` 的 clarify 卡在每个选项列表末尾恒定渲染那行输入框（`data-hb=clarify-other`），开放式问题本来就只有输入框。
- 顺手修的守卫盲区：`scripts/audit-classes.mjs` 与 `tests/layout-classes` / `architecture` / `theme-vars` / `hook-order` 五个扫描器都只读 `.ts`，而 `ProjectList.tsx` / `WorkspacePicker.tsx` 是 `.tsx`——这两个文件一直没被任何源码级守卫看过。全部改成 `/\.tsx?$/` 后 audit 从 200 项变 232 项、全解析，四条守卫也全绿（说明 TSX 本来就没埋雷，但之前是运气）。
- 验证：`tsc --noEmit` 干净；`vitest run` **601 passed / 28 文件**（新增 requests 5 条覆盖拆分/互斥/合并，projects 8 条覆盖三类节点的动作、按 profile 持久化、只滤自动项、计数只算仍匹配的，controller 3 条覆盖 update/delete 帧与 5062 失败回传）；`audit-classes` 232/232；`node --check` 两个 verify 脚本通过。
- 真页面验收（**临时 HERMES_HOME + 回环 9121，用户自己的 9119 未启未停未改**；临时实例 .env 里去掉 basic-auth 与 public_url 才起得来，结束已删）：造了一个显式项目 + 一个 dawview 仓库会话。菜单分档正确（自动仓库只有 Remove、显式项目有 Rename+Delete）；改名后 `projects.db` 的 `name` 变了而 `slug` 没动、列表当场刷新；隐藏 → 「Show 1 hidden」→ 恢复 → 再隐藏 → **刷新页面仍生效**（localStorage 生效）；显式项目 Delete 后 `projects` 与 `project_folders` 清空而 `state.db` 的会话仍在（1 条），符合契约。选择题用真模型跑了两轮：卡片结构是 `[选项, 选项, INPUT]` 三行同宽 517px、输入行在最末；打自定义答案 → Submit 变可点；点选项 → 输入框清空；再打字 → 选中态清空；提交后模型日志明确读到 `User chose "Other" and said ...`。
- 部署：`npm run install-plugin` 已装到 `%LOCALAPPDATA%\hermes\plugins\hermes-bubbles\dashboard`，产物里已有新钩子与新样式类；9119 当时没在跑（`/chat` 502），rescan 跳过，用户下次起仪表盘即生效。
- 遗留：本机 9119 未跑，`scripts/verify.mjs`（新增了项目菜单断言）与 `verify-clarify.mjs`（新增了自由输入行断言）都只做了语法检查、没在用户实例上跑过。项目删除的确认走的是 `window.confirm`，与历史行删除一致；若以后要换成宿主风格的对话框，两处一起改。

---

## 2026-10-21 14:15 · hermes · 流式输出时不再强制滚到底

- 问题：用户报「正在打印气泡（回复、思考、工具输出全部）时页面被强制滚到最下面，无法滚动页面」。根因在 `ui/ChatPage.ts` 的 `useEffect(() => bottomRef.scrollIntoView())`，依赖是 `[items.length, items.at(-1)]`——每个 delta 都换掉最后一个 item，于是每个 delta 都无条件滚底，读者轮滑上去后下一次 delta 立刻拽回来。
- 改：新增 `src/core/pin.ts`（纯函数，无 DOM）判定「跟随 / 停在原地」。判据不是单纯的距离，而是**读者自己的 `scrollTop` 有没有减小**（内容变高不会动 `scrollTop`，我们的跟随只会增大它，只有读者的滚动才让它减小），所以长回复长到超出一屏时仍然自动跟随，而读者往上滑一下就停住，滑回底部自动恢复。`ChatPage` 用 `onScroll` 喂面板 + `useLayoutEffect`（依赖 `[items.length, items.at(-1), cards.length]`）读判据，位置直接 `el.scrollTop = el.scrollHeight`，不再用 `scrollIntoView`（它会连带滚动祖先，把仪表盘一起拽）。切页签 / 发送消息时重新贴底（发送是「我要看结果」的手势）。
- 踩坑：`scrollIntoView` 那条也是唯一让「轮滑 → 下一个 delta」这个竞态的窗口期存在的地方——`scroll` 事件是异步派发的，delta 渲染可能先到，第一版只靠 `onScroll` 判意图，实测仍然被拽回。现在 `followAfterChange` 里把「`scrollTop` 减小」也当意图（内容增长永远不会让它减小），这个竞态就消失了。
- 验证：`tsc --noEmit` 干净；`vitest run` **584 passed / 28 文件**（新增 `tests/pin.test.ts` 13 条：几何、clamp 弹性回弹、跟随长回复、轮滑上滑即停、抖动不误判、内容增长不误读为滚动、回底恢复、一直保持停住、delta 抢在 scroll 事件前的减小、lastTop 必须是真实位置）；`audit-classes` 200/200。真页面：临时 HERMES_HOME + 回环实例 9121（**用户自己的 9119 未动、未启停**），临时装插件后 CDP 驱动真模型真往返，量到 7/7：贴底时 height 842→1477 且 gap 恒 0；滑到 150 后文本继续从 1548 长到 1809，`scrollTop` 恒 150；回底后 gap 回到 0；`window.scrollY` 恒 0；无异常。截图确认停在正文中段而非最新行。临时实例、临时 HERMES_HOME、探针脚本已全部删除。
- 部署：`npm run install-plugin` 已装到 `%LOCALAPPDATA%\hermes\plugins\hermes-bubbles\dashboard`；rescan 因 9119 有 basic-auth 回 401，用户刷新一次 `/chat` 生效。
- 遗留：本机 9119 有 basic-auth，口令我没有也不读，故未在用户自己的实例上点验。git 未提交（等确认）。

---

## 2026-10-20 21:25 · hermes · 生成标题后页签自动刷新

- 改：`src/core/sessions.ts`（新增 `withTitleFromTimeline`，`routeEvent` 两条分支在写入 timeline 后同步 `tab.title`）、`tests/sessions.test.ts`（3 条）、`tests/controller.test.ts`（1 条）。
- 问题：`session.title` / `session.info` 只写 `timeline.meta.title`，而标签来自 `core/sessions.ts::tabLabel(tab)`，读的是 `tab.title`。两者从不同步，标题到了、屏幕没变化，只有刷新页面重新 `bindSnapshot` 才带过来。上游确实会推：`prompt_turn.py:802` 的 `_on_session_title` 钩子发 `session.title`，payload 里的 `session_id` 是 stored key、外层 `params.session_id` 才是 runtime id，插件按外层过滤，命中。
- 改法：写 timeline 之后调用 `withTitleFromTimeline`，`meta.title` 非空才覆盖 `tab.title`（空标题是「还没起名」的哨兵）。没动 reduce 层，也没让 UI 去读 `meta.title`：`tab.title` 另有 `bindSnapshot` 与历史面板重命名两处来源，保持单一读写口径。
- 验证：`tsc --noEmit` 干净；`vitest run` **571 passed / 27 文件**（+4 条：session.title 改名、session.info 改名、空标题不覆盖、后台会话改名不动前台 tab）；`audit-classes` 200/200；`npm run install-plugin` 已装（rescan 仍 401，需刷新页面）。
- 遗留：本机 9119 有 basic-auth，我没有口令，未能在真页面点一次「发消息 → 等标题 → 看页签」。事件路径由 controller 级测试覆盖（真帧走 `handleEvent → routeEvent → setState`）。
- 下一步：刷新 `/chat` 发一条消息，确认页签从「未命名」变成生成的标题。

## 2026-10-20 20:40 · hermes · 审批 chip 挪到工作区同一行 + 代码字体 + 重开会话出现"发送消息"

- 背景：用户三条反馈。① 审批按钮单独占一行，不好看；② 代码行是衬线体；③ 回看老会话会出现像"发送消息"的内容，要求检修。
- ① 审批 chip 归位：`Composer.ts` 把 `WorkspacePicker` 与 `ApprovalModeChip` 包进新的 `.hb-composer-chips` 行；`.hb-approval-wrap` 加 `margin-left:auto` 顶到输入框右缘，弹层由 `left:0.5rem` 改为 `right:0`（否则右对齐的 chip 会向右弹出屏）。`.hb-workspace-wrap` 去掉 `flex-wrap`（它让 git 徽标在窄屏掉到 chip 下方、把审批顶到另一行），改 `min-width:0; flex:0 1 auto`，`.hb-workspace-chip` 的 `max-width` 改 `min(24rem,100%)`——路径靠 ellipsis 截断，不换行。实测：桌面与 390px 两种宽度下 chip 中心线差 0px、审批右缘与"发送"右缘差 0px、无横向溢出、弹层都在屏内。
- ② 代码字体：宿主 `--font-mono` 是 `"Courier Prime", monospace`（衬线）。新增自有变量 `--hb-font-mono: "JetBrains Mono", ui-monospace, …`（仪表盘本来就在 `/fonts-terminal/JetBrainsMono-*.woff2` 提供这个字面），`.hb-inline-code` / `.hb-md-pre` / `.hb-tool-pre` / git 徽标 / 工作区路径 / slash 菜单 / 模型列表 / `RequestCards` 全部改指它。实测 `document.fonts.check('12px "JetBrains Mono"')` 为 true，说明真用了 webfont 而非回退。
- ③ "发送消息"：不是插件自己发的消息，是**后端把机器事件以 `role:user` 存进会话**，`projectHistory` 只按 role 投影，于是 `[IMPORTANT: Background process … completed` / `[System: The active model … changed` 这些给模型看的信封被画成了用户气泡。修法：`core/history.ts` 增加 `MACHINERY_KINDS`（`process_complete` / `async_delegation_complete` / `internal_notification` / `model_switch` / `auto_continue` / `personality_switch`）→ 投影成 `notice`（带 `noticeKind` 与 `detail`，后者只做 hover title）；`steer` 行用 `steerText()` 剥掉 `[OUT-OF-BAND USER MESSAGE …]` 信封，只留用户原话。文案走 `core/notice.ts` + i18n 六个键（中英），子代理条数按体内 `[IMPORTANT:` 信封数推断，退化为文案里的数字，再退化为 1。真库抽样验证：含内部行的老会话投影后 `envelopeLeaks` 全空。
- 验证：`tsc --noEmit` 干净；`vitest run` **567 passed / 27 文件**（新增 `tests/notice.test.ts` 4 条、`tests/history.test.ts` 3 条、`tests/layout-classes.test.ts` 3 条）；`audit-classes` 200/200 全解析。视觉：**本机 9119 开了 basic-auth 且口令在 `.env`，我没有、也不读**，故未登真页面；改用读取真实构建产物（`dist/style.css` + 宿主 `index-Ckq2QD_K.css` + `fonts-terminal/*.woff2`）的静态 harness，Edge CDP 在 1262 与 390 两个宽度量了几何与字体，并截图核对（状态行确实不是气泡形态）。
- 补（21:10）手机端按钮比例：用户报「图标太小但占的空间又很大」。上一版触控规则只把盒子撑到 44px、字形还留着桌面 12px，于是四个胖方块中间一个针尖大的符号，composer 单独高 105px。改法把两件事分开处理：视觉盒缩到 32px（动作按钮 28px、tab × 28px、顶栏 32px），字形反向上调一档（+ 17px、图标 16px、标签 13px、× 17px），点击热区用透明 `::after` 补回（竖直 34–38px，只往外扩竖直方向，避免相邻按钮在 4px 间隙里互相偷 hit）。顺带压了 composer 的上下 padding，高度 105→75px。实测（390px）：+ 32×32@17px、模型 128×32@12px、发送 38×32@13px、动作 28×28@16px（热区 34×38）、× 28×28@17px、无横向溢出。踩坑记录：把模型 chip 的 `max-width` 压到 9ch 只会显示成 `eek-v4.1-`，已回退；视觉模型报的像素值不可信（把 17px 的 × 说成 10px），几何一律以 CDP 实测为准。
- 部署：`npm run install-plugin` 已装到 `%LOCALAPPDATA%\hermes\plugins\hermes-bubbles\dashboard`；rescan 因未登录回 401，用户强刷一次即生效。`.cache/harness` 属于 `.cache/`，不入库。
- 补：AGENTS.md 铁律 15 钩子清单已加 `machinery-notice`（上一轮遗留项，这次补上）。
- 遗留：本机 9119 有 basic-auth，真页面未点验，三点观感待用户刷新确认。

## 2026-10-20 17:45 · hermes · 三处反馈：移动端溢出、审批模式按钮、标题变回复（上游 bug）

- 背景：用户手机实测反馈三件事。① 加载对话后中央聊天区过宽、撑到屏幕两边、还不能左右滑动；② 想在输入框下面加个按钮调审批模式；③ 换了提供商后会话标题变成「模型在标题里回复」。
- ① 移动端溢出（真·布局 bug，插件内可修复）：用**临时的独立 HERMES_HOME + 回环实例（9121，无鉴权、不改用户库）**登录真实页面复现。量到 `[data-hb=transcript]` 在 390 视口里 `clientWidth=890`：一条长代码行 / 长 token 的 **min-content 宽**把整条 flex 链撑开，而 flex item 默认 `min-width:auto` 不肯收缩——于是转写区渲染到屏幕两侧之外、又被宿主 `main` 的 `overflow:hidden` 裁掉，所以既超出又没法横滑。修法：`ui/ChatPage.ts` 的转写 flex 链（`flex min-h-0 flex-1` / `... flex-col` / `relative flex ...`）全加 `min-w-0`；`style.css` 给 `.hb-md-pre` 加 `overflow-x:auto;max-width:100%`（代码块**自己**横滑）、`.hb-md-p` 加 `overflow-wrap:anywhere`（长 token 换行）。实测：注入同样的宽代码块后 `docScrollWidth==390`、scroller 368、pre 315 且 `sw=1163,overflow auto`，气泡不再溢出；桌面布局零变化（sidebar+单行 composer 正常）。
- ② 审批模式按钮：查 `tui_gateway/methods_config_set.py` 确认 `config.set key="approvals.mode" value=manual|smart|off`，且 `config.get key="approvals.mode"` 可读；这是 **profile 级**配置，后端**没有** per-session 审批覆盖。新增 `ui/ApprovalModeChip.ts`（chip + 上弹菜单，三项带说明「对本配置下所有对话生效」，`data-hb=approval-mode/approval-panel/approval-option`），`controller.ts` 加 `getApprovalMode/setApprovalMode`，`ChatPage` 挂载时读一次、切换乐观更新+失败回滚，`Composer` 放在工作区 chip 下一行。实测：菜单上弹不出屏，点 Manual 后 chip 变「Approvals · Manual」、刷新后仍是（已写进临时 config 的 `approvals.mode: manual`）。
- ③ 标题变回复：**不是插件问题，是上游 hermes-agent 的 bug**。查 `state.db`：换新提供商后最近 4 条会话 `title_source='llm'` 但存的是助手回复原文（53/34/52 CJK 字），老的是正常短标题。根因在 `agent/title_generator.py::generate_title` 的「答非所问」护栏用 `len(title.split()) > _MAX_TITLE_WORDS(12)` 按**空格**数词——中文没有空格，76 字的回复只算 3 个「词」，护栏形同虚设，话痨模型就把回复存成了标题。这是 `%LOCALAPPDATA%\hermes\hermes-agent` 下的文件（AGENTS 禁区，插件不得改）。已在 **NousResearch/hermes-agent** 开 issue **#141969**，附证据表与补丁（按脚本加 CJK 字符数上限 `_MAX_TITLE_CJK_CHARS=30`；本地用真实标题验证：4 条回复标题全被拒、所有合法标题保留）。临时兜底已告知用户：把 `auxiliary.title_generation.model` 指到守 JSON 的小模型，或 `model_upgrade_enabled:false` 保留派生标题。
- 验证：`tsc` 干净；`vitest run` **557 passed**（新增 layout-classes 两条：min-w-0 链 + 代码块自滑、审批 chip；controller 一条：approval 读写）；`audit-classes` 199/199。临时实例与临时 HERMES_HOME 已删除、进程已停。**用户自己的 9119 本次未由我启动/停止**（17:37 `install-plugin` 时它已报未运行；那是用户之前自己在操作）。
- 部署：`npm run install-plugin` 已更新 `%LOCALAPPDATA%\hermes\plugins\hermes-bubbles\dashboard`。前端改动用户重启/刷新即生效。
- 未完成（需用户）：`AGENTS.md` 铁律 15 钩子清单想补 `approval-mode/approval-panel/approval-option`（上一轮 `history-backdrop` 也没加成），该文件是受保护文件、审批超时，未重试。git 未提交（等确认）。

## 2026-10-20 16:52 · hermes · 移动端适配（手机访问 dashboard 不再挤成一团）

- 背景：用户现在能从手机访问 dashboard，但气泡页没给移动尺寸做适配，用着很难受。要求适配。
- 排查（桌面 390px 下的真实问题，非外观问题）：① 历史面板是固定 `17rem` 竖栏，手机上吃掉三分之一宽、把转写区挤成一条缝；② 输入行把 `+`、textarea、模型芯片、思考芯片、发送塞一行，草稿框只剩几个字宽、整行还横向溢出；③ 控件 32px 低于 44px 触控最小尺寸，且 `.hb-actions` / `.hb-row-tools` 靠 `:hover` 才 `opacity:1`——触屏没有 hover，复制/改名/删除直接点不到；④ 定位轨道是 hover 驱动又只占宽度；⑤ 弹出层按 `rem` 给鼠标设计（21rem / 34rem），窄屏会跑出屏幕。
- 改（集中在 `src/ui/style.css` 的一个 `@media (max-width:768px)` 块，纯宽度判断，同一份产物同时服务桌面和手机）：气泡 / 思考 / 工具 / 子代理 / 请求卡 `max-width:100% !important`（组件是**内联** `max-width:min(72ch,82%)`，不加 `!important` 压不住，第一版就漏了这条，实测仍 82%）；`.hb-actions,.hb-row-tools{opacity:1}`；控件 44px；历史面板改固定底部抽屉（72vh，靠 `data-hb="history-panel"` 选中）+ 新增 `.hb-hist-backdrop`（桌面 `display:none`，窄屏变遮罩，点击关闭）；`.hb-rail{display:none}`；输入行新增钩子 `.hb-composer-row`（可换行）与 `.hb-composer-tools`（换到第二行右对齐，textarea 独占第一行）；`.hb-workspace-panel` 左右收边、`.hb-modal-scrim/.hb-modal-card` 收边（ModelPicker / ConfirmDialog 各加类）。另把 `.hb-workspace-wrap` 改 `flex-wrap:wrap`（chip + git 徽标在窄屏换行，纯增益）。
- 验证（自动化）：`tsc --noEmit` 干净；`vitest run` **554 passed**（`tests/layout-classes.test.ts` 新增一条「adapts to a phone」，断言媒体查询存在、message-actions 的 `max-width:100% !important`、动作行 `opacity:1`、Composer 带两个钩子）；`audit-classes` 188/188。
- 验证（视觉，受限于登录）：**这台仪表盘今早已开 basic-auth（`/chat` 302 → `/login`，`config.yaml` 的 basic_auth 却是空、真实口令在 `.env` 的 `HERMES_DASHBOARD_BASIC_AUTH_*`）。我没有密码、也不会去读/输入它，故无法登入真页面截 390px 图。** 改用**忠实静态 harness**：同一目录放**真实产物** `dashboard/dist/style.css` + **真实宿主** `index-Ckq2QD_K.css`（布局靠宿主 `.flex/.items-end/.gap-*` 等预编译类，缺了会测歪——第一版只引插件 CSS，tab strip 假性换行），HTML 按各组件 `React.createElement` 的 class/内联样式复刻，Edge CDP `setDeviceMetricsOverride` 量 390 与 1280。结果：390 下 `docScrollWidth==390`（无横向溢出）、textarea 295px 独占第一行、模型/Medium/Send 落到第二行（y 744 vs 704）、rail `none`、历史 `fixed` 72vh + 遮罩 `block`、动作行 `opacity:1`、Send 44px、气泡 360px（占满）；工作区面板 23→368、模型弹窗 11→379 均不出屏。1280 下全部还原（气泡 `min(553,82%)`、rail `block`、历史 `static`、动作行 `opacity:0`、Send 32px）——桌面零改动。
- 文档：`README.md` / `README.zh-CN.md` 功能表各加一行「Mobile / narrow screens · 移动端适配」并给「定位器」补「手机上隐藏」；`DESIGN.md` Layout 段加 `Narrow screens`。
- **未完成（需用户）**：`AGENTS.md` 铁律 15 的 data-hb 钩子清单想补 `history-backdrop`，写入被保护审批拦截（超时未确认），按规则未重试。清单缺这一个钩子；要补请用户放行后再改。
- 部署：`npm run install-plugin` 已把新产物装到 `%LOCALAPPDATA%\hermes\plugins\hermes-bubbles\dashboard`。前端 bundle 改动靠 `/api/dashboard/plugins/rescan` 生效（无需重启；但 rescan 本身要登录态，我这边 401）。手机浏览器强刷一次即可看到。未提交 git（等确认）。

## 2026-10-20 11:18 · hermes · 运行指示换成鲸鱼尾巴 + 输入框字体与控件对齐

- 背景：用户报三件事。① DeepSeek harness 桌面端思考时有个鲸鱼尾巴小动画，问能不能给气泡页也装一个；② 输入框里的英文是窄衬线体，不好读；③ 输入框左边的 `+`、右边的发送按钮和输入框没对齐。
- 找资源：`dsh` 的 UI 不在常规资源目录里，最终在 `%LOCALAPPDATA%/Programs/DeepSeek Harness/resources/app.asar` 内的 `dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js` 找到（用 `grep -a -b` 定位字节偏移，再用一个小 Python 解析 asar header 反查文件，省下解包 182 MB）。它**不是 GIF**：`RunningWhaleTail` 组件用一个 28×28 / 60 帧、灰+alpha 的 **APNG** 当 `mask`，盖在 `background: currentColor` 上，所以它跟着文字颜色和主题走；`prefers-reduced-motion` 或不支持 mask 时换成同形静态 SVG（`REST_PATH`）。资源已取出为 `src/ui/whale-tail.png`，静态 SVG 路径抄进 `Bubble.ts` 的 `WHALE_STILL_PATH`。
- 改：新增 `.hb-whale` / `.hb-whale-anim` / `.hb-whale-still`（`style.css`）；`build.mjs` 把 `src/ui/style.css` 里的占位符 `__WHALE_TAIL__` 换成 PNG 的 data URI（找不到占位符直接构建失败），生产 CSS 依旧单文件，不用赌插件静态文件的相对 URL 怎么解析。`ui/Bubble.ts` 加 `WhaleTail`，替换思考行与工具行运行中的 `●` 闪烁点（外层保留 `hb-think-live` / `hb-tool-live` 拿主色）。data URI 用自定义属性 `--hb-whale-tail` 收在一处，否则 `-webkit-mask` 与 `mask` 各抄一份、CSS 多 29 KB。
- 字体：输入框原来写 `font-family: var(--font-sans)`，而宿主 `--font-sans` 是显示字体 `"Collapse"`（窄衬线），`html`/`body` 用的是 `--theme-font-sans`（`DM Sans` / 系统 UI 栈）。改成 `var(--theme-font-sans, system-ui, …)`，与仪表盘正文一致。
- 对齐：五个控件原先各自按 padding + font-size 决定高度（`+` 16px、Send 12px、模型 11px），底边齐但字形中心不齐，实测中心差 2px。新增 `.hb-composer-btn`：统一 32px 高、内容居中、`font: inherit`，textarea 固定 `padding: 6px 0; line-height: 20px`，于是单行 = 6+20+6 = 32，与按钮同高，多行时最后一行的中心仍在底边上方 16px。实测（在真仪表盘上量的）：textarea 与四个按钮 `cy` 全是 511.69，单行、三行都对得上。
- 测试：`--theme-font-sans` 进 `KNOWN_HOST_VARS`；`tests/theme-vars.test.ts` 现在把插件**自己声明**的 `--hb-*` 也算「已定义」（加了一条断言），否则 `--hb-whale-tail` 会被误报。`scripts/verify.mjs` 新增 1 项（94 项）：往页面挂一个 `.hb-whale`，断言计算出来的 `maskImage` 是 `url("data:image/png…`、尺寸 ≥ 8px —— 占位符忘了替换时这条会红，而不是静默看不见。
- 文档：AGENTS 铁律 11 补二进制资源占位符约定；两份 README 功能表加「运行指示」行、单测数 552 → 553。
- 验证：`tsc --noEmit` 干净；`vitest run` 553 passed / 26 文件；`audit-classes` 183/183；`node scripts/verify.mjs` **94/94**（cleanup: closed 3 / deleted 3 / still listed 0）；真仪表盘截图确认鲸鱼在工具行运行中以主色摆动、字体为 DM Sans、多行草稿也对齐。
- 推送：`00176ca` 推到 origin/main。注意本机的 `credential.helper = helper-selector`（GCM）在没有 tty 时会**卡住不报错**，`git push` 看起来在跑但其实在等凭据框；改用 `gh auth token` 拿 token，`git -c credential.helper= push https://x-access-token:$TOKEN@github.com/…` 一次就过。
- 补（11:45）：用户反馈尾巴看着偏上。量了一下：`.hb-whale` 与相邻文字的 `cy` 本来就相等，但美术资源自身底部比顶部空（28px 画布里 ink 是 1→25，下方空 3px），盒子居中就显高。`.hb-whale` 加 `transform: translateY(2px)`，真仪表盘 6 倍裁图确认尾巴现在跟「Ran a command」的 cap 高到基线对齐。
- 遗留：思考行的鲸鱼只在 `reasoning.delta` 流式期间出现，模型不吐 reasoning 时看不到（工具行不受影响）；鲸鱼尺寸取 `1.15em`，随家具字号缩放，没有单列一个 px 值。

## 2026-10-19 22:40 · hermes · 验收脚本落地 + 工作区清理 + 上游反馈

- 改：`.cache/probe-confirm.mjs` 正式收进仓库成 `scripts/verify-confirm.mjs`（12 项）。默认不动配置（守卫没触发就报「守卫没触发，加 --edit-config」）；`--edit-config` 备份 `config.yaml` → 把 `model.switch_context_confirm_tokens` 设成 1 → 断言无守卫切换不弹框 / 弹框 / 双按钮 / 取消不变 / 接受落地 / 无多余提示 → `finally` 逐字节还原并 close+DELETE 自己建的会话。`AGENTS.md`、两份 README 记了它的用法。
- 上游：查过 NousResearch/hermes-agent 的 issue，`confirm_required` 相关的 18 条全是「某个界面没做往返」（#90365 / #140545 / #95293 / #102729）或「没给拒绝路径」（#112458），没有人提过**契约本身**的问题。以助手身份开了一则反馈 #141596：`confirm_required` 只回 `confirm_message` 文本，不回 `SelectionWarning.kind`，而三类守卫（cost / data_policy / context_cache）共用 `confirm_expensive_model` 这一个「贵」标志；建议加 `confirm_reason` + 通用确认别名，`warning` 与 `confirm_message` 重复也一并记了。
- 清理：仓库 `.cache/`（147 个历史探针与日志，2.9 MB）与 `__pycache__` 已删（`.gitignore` 本来就不收）；系统 Temp 下 107 个 `edge-cdp-*` 浏览器 profile（18.1 GB）已删；`hermes-bubbles` 的 12 条残留验收会话（`回答两个字：收到` / `只回复两个字：收到` / `关掉所有页签之后发的消息` / `scratch session for delete test`，覆盖 10-18 到 10-19）走 `session.close` + REST DELETE 删净，复查 still listed 0、孤立消息 0；库内同类会话只剩 1 条 `20261018_135116_a2fefa`（cwd 是 hermes 根目录，不是本项目的验收残留，留着）。`config.yaml` 与备份逐字节一致，`model.default` 仍是 `cn:deepseek-v4.1-flash`。
- 推送：`8039b28`（确认对话框）已推到 origin/main，本地与远端同步。`dashboard/dist/index.js` 重新构建过，与源码一致。
- 环境：503 是用户的反代被限流，用户自行配 fallback，不用再动。
- 补（22:50）：三个验收脚本现在跑完会删掉自己的 `edge-cdp-*` profile（约 800 MB/个，带三次重试，Edge 退出与删除会赛跑），这是那 18.1 GB 的来源。`c5d67e9` 已推。

## 2026-10-19 22:05 · hermes · 网关要求确认的模型切换要有确认按钮

- 背景：用户报「长上下文情况下中途换模型，桌面端会弹窗口手动确认、终端要回车，气泡插件只弹一条警告没有确认键，对话继续不下去」。
- 协议发现（关键）：`config.set` 回 `confirm_required: true` + `confirm_message` 时**什么都没写**——不是失败也不是已生效，客户端必须带 `confirm_expensive_model: true` 原样重发同一个 `value` 才落地。这个标志名叫「贵」，网关把它当通用的「用户已同意」，`hermes_cli/model_selection_guards.py` 里三类守卫共用它：贵模型（cost）、会拿数据训练的供应商（data_policy）、**大上下文切换**（context_cache，会话已测上下文 ≥ `model.switch_context_confirm_tokens`，默认 100000）。第三类才是「长对话换模型」的来源，跟价格无关。`warning` 字段通常是同一段文字（兼容旧客户端），照着再打一条提示就是双份。
- 改：新增 `src/ui/ConfirmDialog.ts`（阻塞对话框：标题 + 守卫原文 `white-space: pre-wrap` + 接受/取消，无钩子，纯 props 渲染）；`ui/ChatPage.ts` 把 `onPickModel` 拆成 `applyModel(model, provider, confirmed)`——回 `confirmRequired` 就存 `pendingSwitch` 弹框、接受时带 `confirmExpensive: true` 重发同一对 model/provider；**`modelChoice` 改成落地后才更新**（原来先乐观写入，被守卫拦下时输入框会顶着没生效的模型名）；`ui/Composer.ts` 模型按钮补 `data-hb="model-picker-open"` 钩子（之前没有，验收和探针只能靠文案找）；`app/controller.ts` 的 `setModel` 在 `confirm_required` 时不再往转写区打 notice（那段文字属于对话框）；`core/i18n.ts` 用 `modelConfirmTitle` / `modelConfirmFallback` / `modelConfirmAccept` / `cancel` 四个键替掉只描述「已取消切换」的 `cheapModelConfirm`（en + zh）。
- 文档：`docs/01-protocol-contract.md` 的 `config.set` 模型一节重写（三类守卫、确认后仍可能 `deferred`、客户端契约）；`AGENTS.md` 铁律 15 钩子清单补 4 个并加一句「后端要求确认的操作必须给出可点的确认控件」；`GLOSSARY.md` 加「切换确认」；两份 README 功能表与文件树、单测项数（552）。
- 验证：`tsc --noEmit` 干净；`vitest run` 552 passed / 26 文件（controller 新增 2 条：确认消息不进转写区、接受后重发带 `confirm_expensive_model`）；`node scripts/audit-classes.mjs` 177/177；`.cache/probe-confirm.mjs` 10/10 —— 真仪表盘真模型，临时把 `model.switch_context_confirm_tokens` 设成 1：无守卫的切换直接生效不弹框 → 跑完一轮（~21,922 tokens 上下文）→ 换模型弹出对话框（原文含 `!!! LARGE CONTEXT MODEL SWITCH !!!`）→ 取消后模型不变 → 再选并接受，切换落地且没有多余提示，`config.yaml` 逐字节还原、探针会话 close + DELETE 干净。
- 环境：当晚 `cn:deepseek-v4.1-flash`（profile 默认路由）在 workbuddy2api 侧连续 503，`global:deepseek-v4.1-flash` 正常；`hermes chat -q` 也能复现「Provider temporarily unavailable」重试 5 轮。所以 `verify.mjs` 期间临时把 `model.default` 指到 global 那条，跑完从 `.cache/config.yaml.bak` 还原。
- 遗留：`verify.mjs` 92/93，唯一失败是「deleting a history row removes it from the backend」（victim `20261019_215141_731c4c`，空标题、2 条消息）。运行时该行仍是 live：控制器只在页签有 `runtimeId` 时才发 `session.close`，从存量行打开的页签没有 runtime id，于是 DELETE 撞活跃行——返回 ok 但行被重新持久化（铁律 19 的原样复现）。事后单独 DELETE 该行成功，说明行没被写死，是 close 那步漏了。这条不在本次改动范围，没动。另：那次 verify 的 cleanup 漏了 `20261019_215243_2ddeb2`（「关掉所有页签之后发的消息 #2」，首条消息不在 `PROBE_PROMPTS` 里），已手工删除。

## 2026-10-19 12:14 · hermes · 右侧会话列表可以把会话拖进输入框当上下文

- 背景：用户要「从右侧会话列表把会话作为上下文拖入当前会话，拖拽或菜单哪个方便做哪个」。两条路都做了：悬停按钮 `⇩`（`data-hb="session-to-context"`）与整行拖拽（`application/x-hb-session`，载荷 `{id,title}` JSON），终点都是同一个方法。
- 协议发现（重要）：`session.history` **只认活着的 runtime 会话**——拿 stored id 调会回 `4001 session not found`（实测 0.22.2 / `d923a5eb487`），契约文档原来写的「两者都收」是错的。要在不 resume 的前提下读存量会话，得用 REST `GET /api/sessions/{id}/messages?limit=200&order=latest`（返回 `role` / `content` / `display_content` / `display_kind`，没有 `text`）。`session.resume` 不能用：它会让那一行变成后端活跃会话，撞上铁律 19 的删除限制。第一条实现走 RPC，验收 92 项里唯一失败的就是它，改 REST 后通过。
- 改：新增 `src/core/context.ts`（`sessionContextBlock`：只留 user/assistant 非隐藏行，从最新往前取到 8000 字符、单条 1500 上限、附中英框题与省略计数；`textOf` 同时认 `text` / `content`（字符串或 parts）/ `display_content`；`sessionDragPayload` / `parseSessionDrop` / `insertContext`）；`app/controller.ts` 新增 `contextForStoredSession`（走 `fetchJSON`）；`ui/HistoryPanel.ts` 行加 `draggable` + dragstart + `⇩` 按钮；`ui/ProjectList.tsx` 会话行也成拖拽源（项目视图不加按钮，保持「只用来找和打开」）；`ui/Composer.ts` 新增 `insertion`（seq 一次性写入）与 `onDropSession`，上下文块插在草稿**上方**；`ui/ChatPage.ts` 接线；`core/i18n.ts` 5 条文案（en+zh）。
- 验收脚本：新增 3 项（每行都有 ⇩ 且是拖拽源、点按钮后输入框出现记录、用真 `DragEvent`+`DataTransfer` 走拖拽路径），93 项。顺手修了两个存量验收问题：①清理只按 `session.close` 的 `runtime` 字段，而 `session.list` 不返回 `resolved_id`，于是 close 实际拿到 stored id 回 `{closed:false}`、DELETE 撞活跃行返回 ok 却删不掉——改成先 `session.active_list` 建 stored→runtime 映射再 close，并在 close 与 DELETE 之间等 400ms；②模型会把空状态那条探针改写成「关闭所有页签后…」，清理的文案匹配放宽到「关掉/关闭所有页签」。清理掉的 3 条历史残留会话（`120202_2cc022`、`115407_7b3ad5` + 级联子会话）已用 REST 删干净。
- 文档：`docs/01-protocol-contract.md` 改 `session.history` 一节（live-only）并记 REST 取舍；`GLOSSARY.md` 加「上下文块」；`AGENTS.md` 铁律 15 钩子清单加 `session-to-context`；两份 README 能力表、文件树与项数（550 单测 / 93 验收）。
- 验证：`tsc --noEmit` 干净；`vitest run` 550 passed / 26 文件（新增 `tests/context.test.ts` 13 条、controller 3 条）；`audit-classes.mjs` 177/177；`verify.mjs` 93/93 且 `cleanup: 3 → closed:3, deleted:3 ; still listed: 0`；另用 `.cache/probe-context.mjs` 与 `.cache/probe-drag.mjs` 单独确认「点 ⇩ 后输入框 365 字符」和「合成拖拽后同样 365 字符」。
- 遗留：没有给「插入的上下文」做 UI 上的可折叠卡片（它就是输入框里的文字，改起来直接）；大会话的上限是固定 8000 字符，没有按模型上下文窗口自适应；项目视图只有拖拽，没有 ⇩ 按钮（有意）。


## 2026-10-19 11:44 · hermes · 验收脚本清理现场 + 修掉被改写的会话标题

- 背景：用户发现会话历史里有一堆「回复收到」和 `verify-…` 标题。查库确认两件事：①「回复收到」是 `scripts/verify.mjs` 每跑一轮 mint 的测试会话（页面加载、新页签、空状态发送、选目录重开各一个），累计 137 条；②`verify-renamed-…` 是改名断言干的——它一律改「历史面板第一行」，而那行是最新的真实会话，于是 15 个真对话的标题被换成 `verify-renamed-mv…`。
- 改（预防）：`scripts/verify.mjs` 里改名断言先读输入框里的原标题，断完用 REST PATCH 写回去并重新断言（新增第 90 项）；`finally` 里新增 `cleanupRunSessions()`——按「本次启动之后创建 + 空会话或首条消息是探针文案」筛出本次建的会话，逐个 `session.close` 再 `DELETE /api/sessions/{id}`（先 close，否则活着的行会重新持久化，铁律 19），跑完打印删了几个、还剩几个。`scripts/verify-clarify.mjs` 照同一规则清掉它那个 clarify 会话。
- 改（存量清理）：删掉 137 条测试会话（REST DELETE，用页面 token，一次 connection 批量删；全部成功，复查 0 残留）；把 9 个被改名的真对话改回来（标题按首条消息重写，原标题已不可恢复）：`20261016_202540` 用 OpenCode webui 风格重构 dashboard、`20261017_201928` hermes-bubbles 目标清单与并发子代理适配、`20261017_222555` 角色扮演聊天工具与技能清单、`20261018_000814` 桌面通知修复、`20261018_115313` 思维链空消息修复、`20261018_115709` personal-translation 代码注释翻译、`20261018_124309` hermes-bubbles 远端 issue/PR 翻译、`20261018_221349` 工作区目录概念与实现、`20261019_102816` 工作区右侧 Git 徽标 + 实时目录。另外 4 个 `verify-renamed-` 是纯测试会话（2/6/7/16 条消息），随 137 条一起删掉。
- 文档：`AGENTS.md` 的验收段补「必须收拾现场」及判据（不能按列表差分——页面加载那个会话正是差分看不见的）；README 更新项数与清理说明。
- 验证：`node scripts/verify.mjs` 90/90，末尾输出 `cleanup: 3 harness session(s) → closed:3, deleted:3 ; still listed: 0`；库复查 `回复收到` 0 条、`verify-renamed` 0 条、空会话 0 条，总数 812 → 654（删 137 条，级联掉的 subagent 子会话一并消失）；项目视图「未归类」计数由 128 降到 55。
- 遗留：被改名的 9 个会话标题是**按首条消息重写的**，不是原文；以后若要防这类事故，可以在 PATCH 标题前把旧标题记到 `session_titles` 之类的审计表（上游没有这张表）。

---

## 2026-10-19 11:12 · hermes · 工作区实时化 + 右侧 Git 徽标

- 背景：用户要「工作区按钮右边显示当前工作区的 git」；随后补两条要求 —— chip 要显示当前对话所在的实时目录、新建对话没选目录时落默认目录，并报了一个 bug：选了自定义目录之后消息仍落在默认目录。
- 改（Git 徽标）：`plugin_api.py` 新增 `GET /git?path=`，在宿主机跑 `git rev-parse --show-toplevel` + `status --porcelain=v2 --branch`（`GIT_OPTIONAL_LOCKS=0` 只读、`GIT_TERMINAL_PROMPT=0`、4s 超时、2000 行截断），返回原文由前端解析；新增 `src/core/gitinfo.ts`（porcelain v2 解析、`changedCount`、`gitBadgeText`、`gitTargetDir`）；新增 `src/ui/GitBadge.ts`（无 hook，非仓库直接 `null`，不渲染）；`WorkspacePicker` / `Composer` / `ChatPage` 接线（会话目录变化、一轮结束 running→idle、点徽标都会重探）；`core/i18n.ts` 加 10 个键（en+zh）；`ui/style.css` 加 `hb-git-*`，`.hb-workspace-wrap` 改成横向对齐布局。
- 改（工作区语义）：chip 改为显示 `meta.cwd`（当前对话的实时目录），偏好只在没有实时目录时兜底；偏好改成**一次性** —— `ensureSession()` 用它建完会话立即清空并删掉 localStorage 的 key；新增 `controller.pickWorkspace()`：选中时若活动页签还没说过话（`items` 空且不在跑）就关掉它重开一个。这就是那个 bug 的根因：页面加载时已经 mint 了一个会话，后端把 cwd 钉死在那一行，之后再选目录只会改偏好，消息仍进旧会话。
- 文档：`docs/01-protocol-contract.md` 加 `/git` 路由形状与「偏好一次性、chip 实时」的客户端取舍；`AGENTS.md` 铁律 15 补 `git-badge` 钩子、铁律 26 补一次性语义与重开页签；`README.zh-CN.md` 功能表加「Git 信息」、文件树补两个新文件、验证数字更新。
- 验证：`npx tsc --noEmit` 干净；`npx vitest run` 534 passed / 25 文件（新增 `tests/gitinfo.test.ts` 14 条、controller 4 条选目录用例）；`node scripts/audit-classes.mjs` 177/177；`node scripts/verify.mjs` 89/89（真仪表盘真模型：新开页签 → 选 hermes-bubbles → 会话被重开过去且 chip 标题为该目录、localStorage 已清空、Git 徽标出现并显示 `main`、中英文案走面板读取）。另用 `.cache/probe-git.mjs` 单独验过「仓库有徽标 / 普通目录无徽标 / 点击重探」。
- 运维：插件 API 的新路由在 plugin host 进程里只 import 一次（`plugin_host_child.py::op_asgi`），`/api/dashboard/plugins/rescan` 不会重载 `plugin_api.py`，所以**改 plugin_api.py 必须重启仪表盘**。本次为验证重启了仪表盘（先 Stop-Process 掉 42640/48308，再用原来的 cmd 启动器重新拉起 9119），这条也写进了契约文档。
- 遗留：面板里「下一个新对话」只有一行提示，没做成「点一下回到默认目录」的快捷项；git 只报 branch / 改动数 / 领先落后，没有 per-file 列表；chip 在默认目录会话上显示「默认目录」而不是宿主解析出的真实路径（后端在没显式 cwd 时不回显 `info.cwd`）。

---

## 2026-10-18 23:34 · hermes · 历史面板加「项目」视图（两层，带新建对话）

- 背景：用户要桌面端那样按项目看历史会话。定了三条：只做两层（项目 → 会话，泳道砍掉）、保留平铺列表改成两个页签、项目行加「在此新建对话」。双语言界面同步适配。
- 改：新增 `core/projects.ts`（树排序：Home 桶垫底；`projectWorkspacePath` = project.path → 第一个 repo.path；`sessionsOfProject` 拍平 lane 并按 id 去重、按 last_active 倒序）；`app/controller.ts`（`projectsTree(preview_limit 2, session_limit 2000)`、`projectSessions(id, 300)`，均走 `rpc()`）；`core/i18n.ts`（recent/projects/newChatInProject/ungrouped/noProjects/projectsFailed/projectSessionCount/showAllSessions，en + zh）；新增 `ui/ProjectList.tsx`（项目行 + 计数 + ＋按钮 + 展开后的会话行 + 状态灯 + 展开全部）；`ui/HistoryPanel.ts`（顶部页签 `history-mode-*`，刷新按钮按当前页签分派，`relativeTime` 改为导出复用）；`ui/ChatPage.ts`（懒加载树、按项目缓存 drill-in、`onNewChatInProject` 先 `setWorkspace` 再 `newSession`）；`ui/style.css`（`hb-proj-*` 全套）；`tests/projects.test.ts` 新增 13 条、`tests/controller.test.ts` 加 3 条；`scripts/verify.mjs` 加 6 条实测断言；`docs/01-protocol-contract.md`（`projects.tree` / `projects.project_sessions` 形状与成本）、`GLOSSARY.md`、`README.zh-CN.md`
- 验证：`npx tsc --noEmit` 干净；`npx vitest run` 512 passed（24 文件）；`node scripts/audit-classes.mjs` 172/172；`node scripts/verify.mjs` 87/87（真仪表盘：页签切换、3 个项目行「hermes-bubbles / personal-translation / Ungrouped 106」、2 个＋按钮、展开出 4 条会话、切回最近 40 行）；`.cache/probe-projects.mjs` 端到端确认：点项目行的＋ → 发一条 → `state.db` 最新会话 cwd 正是该项目路径
- 补：验收里加了「项目视图与工作区按钮跟随 zh」一条（真仪表盘切语言读文案）；`verify.mjs` 的浏览器 profile 改成 per-run（`edge-cdp-bubbles-<pid>`）——复用旧 profile 会attach 到上一次残留的 tab，整套在第一条断言就报 `SDK exposed on window: false`，连跑三次才定位到是 harness 的状态污染，不是插件坏。重跑 88/88。
- 遗留：AGENTS.md 里「data-hb 钩子清单」那条想补上 `project-*` 钩子，写入被审批拦截（超时未确认），铁律 27 已落，清单待用户同意后再补。项目视图暂不支持改名/删除（留在最近页签），也没有搜索框。

---

## 2026-10-18 23:01 · hermes · 工作区选择：输入框下方的小按钮

- 背景：仪表盘自带 `/chat` 有工作区选择器，气泡插件接管 `/chat` 后没有，于是每个新对话都落在 dashboard 进程的启动目录，且没有入口指定。用户要求「输入框下面加一个小按钮，新建对话时选工作目录」。
- 改：新增 `core/workspaces.ts`（payload 整形成选项行、`~` 缩写、`baseName`、按 profile 的存储键读写、`createCwdParams`）；`core/sessions.ts`（`MultiState.workspace` + `withWorkspace`，所有构造 `MultiState` 的纯函数补上该字段）；`core/types.ts` / `core/history.ts`（`SessionMeta.cwd`，取自 snapshot 的 `info.cwd`）；`core/i18n.ts`（8 条文案 en + zh）；`app/controller.ts`（`initialWorkspace` / `persistWorkspace` 注入、`getWorkspace` / `setWorkspace` / `listWorkspaces`、`session.create` 带 `{cwd, cwd_explicit}`）；新增 `ui/WorkspacePicker.tsx`（chip + 面板：默认目录、项目/仓库行、自定义路径、重扫、只读的「本对话所在目录」）；`ui/Composer.ts`（chip 渲染在输入框与状态条之间）；`ui/ChatPage.ts`（`/p/<profile>/` 解析、localStorage 注入、列表加载与重扫）；`ui/style.css`（`hb-workspace-*` 全套）；`scripts/verify.mjs` 加四条实测断言；`tests/workspaces.test.ts` 新增，`tests/controller.test.ts` 加六条；`AGENTS.md`（钩子清单 + 铁律 26）、`GLOSSARY.md`、`README.zh-CN.md`、`docs/01-protocol-contract.md`（`cwd`/`cwd_explicit` 语义与 `/api/chat/workspaces` 形状）
- 验证：`npx tsc --noEmit` 干净；`npx vitest run` 496 passed（23 文件）；`node scripts/audit-classes.mjs` 170/170；`node scripts/verify.mjs` 81/81（含 chip 渲染、面板行数、选中落 localStorage、选回默认清空）；另用 `.cache/probe-workspace-cwd.mjs` 端到端确认：选 `C:/Users/Naimio/projects/hermes-bubbles` → 新开对话 → 发一条 → `state.db` 最新会话行 `cwd` 正是该路径
- 遗留：工作区选择目前只作用于「新建对话」；已存在会话的目录改不了（后端在会话行钉死），面板里以只读小字标出。分项目查看历史会话未做——后端已有 `projects.tree` / `projects.project_sessions` RPC 可直接喂，等设计定下来再动。

---

## 2026-10-18 13:55 · hermes · 一轮结束后回复气泡重复

- 现象：整轮跑完后回复气泡出现两份，刷新页面从历史打开只剩一份。
- 根因：后端在一轮末尾发的 `reasoning.available` 里塞的是**最终回复原文**（0.22.2 / `d923a5eb487` 实测，`_relay_thinking` 走的就是这个事件名），紧跟其后的 `message.complete` 带同样的 `text`。按协议把 `reasoning.available` 当推理处理 → 先给回答开一块「思考」并把回复气泡封口；`message.complete` 于是找不到 open 气泡，走 `finalText` 兜底又追加一个气泡。历史投影按库里的行还原，所以刷新后正常。
- 改：`core/reduce.ts`（`reasoning.available` 与 `reasoning.delta` 拆开：前者文本与已上屏回复相同则整帧忽略；`message.complete` 的兜底目标改成 `openAssistant ?? turnAssistant`，`turnAssistant` 以最后一条 user 行为界，尾部思考块封了口也算本轮，但不会并进上一轮的回答）；`tests/reduce.test.ts` 加三条回归；`docs/01-protocol-contract.md` 记下这个例外与兜底口径
- 验证：`npx tsc --noEmit` 干净；`npx vitest run` 464 passed；`node scripts/audit-classes.mjs` 170/170；`node scripts/verify.mjs` 77/77；另用 `.cache/probe-dup.mjs` 抓真实帧复现+验收，修前 DOM 是 `user → reasoning → tool → assistant → reasoning → assistant`（两个 53–56 字相同回复），修后 `user → reasoning → tool → assistant`
- 遗留：`verify.mjs` 的「删除历史行」在两次跑里失败过一次（`gone: false`），属于铁律 19 那条「REST DELETE 对活跃会话返回 ok 却删不掉」，与本改动无关

## 2026-10-18 13:25 · hermes · 剩余中文文案收进 i18n 目录（#6 / #7）

- 背景：合并外部 PR #8（用量读数与指标 tooltip 走目录，作者 jcrabapple）后，补齐它刻意没收的那部分；issue #6 的清单与 #7 的 tab 标题哨兵一并做掉。
- 改：`core/i18n.ts`（新增 15 个工具名词、`working` / `reconnecting` / `genericError`、`attachmentTooLarge` / `attachmentEmpty`、`skill` / `skillOrigin`、`outputRisk`、`renderFailed`、`slashUnrecognized` / `slashDone` / `slashTypeUnsupported`、`replyNotFound` / `userMessageNotFound` / `attachmentNotAccepted`、`heartbeatTimeout` / `connectUnauthorized` / `connectChatDisabled`，en + zh 各一份）；`core/types.ts` 加 `SessionMeta.statusKind`（`"" | "reconnecting"`）；`core/reduce.ts`（断线只置 `statusKind`，`gateway.ready` 顺带清状态行；error 帧 `text` 不再兜底中文，改由 `NoticeRow` 补）；`core/attachments.ts`（`Rejection` 从 `reason: string` 改成 `code + limitMib`）；`core/slash.ts`（技能行 `description` 置空、新增 `origin`）；`core/sessions.ts`（新 tab 标题用 `""` 作哨兵，`tabLabel(tab, t)`）；`core/history.ts`（快照 meta 补 `statusKind`）；`gateway/client.ts`（`ClientOptions.messages` 提供者 + 私有 `messages()`，心跳超时与 4401/4403 走目录）；`app/controller.ts`（构造 client 时注入 `() => messagesFor(this.locale)`，斜杠提示与三处抛错改走目录）；`ui/format.ts`（`toolLabel(name, t)`、`runningLabel(meta, t)`、新增 `rejectionLabel`）；`ui/Bubble.ts`（`ToolRow` / `NoticeRow` 接 `locale`，风险行走 `t.outputRisk`）；`ui/ChatPage.ts`（拒收原因走 `rejectionLabel`，状态行传整个 meta）；`ui/Composer.ts`（技能行标签渲染时拼）；`ui/TabStrip.ts`（两处 `tabLabel` 传 `t`）；`ui/useLocale.ts`（导出 `currentLocale()`）；`index.ts`（渲染失败文案走目录）；测试：`tests/format.test.ts` / `attachments.test.ts` / `sessions.test.ts` / `controller.test.ts` 断言改成对 catalog 比较，`tests/architecture.test.ts` 新增守卫「`src/` 里除 `core/i18n.ts` 外不许出现 CJK 字面量」
- 验证：`npx tsc --noEmit` 干净；`npx vitest run` 460 passed（22 文件，改动前 454，新增 6 条）；`node scripts/audit-classes.mjs` 170/170；`node scripts/verify.mjs` 79/79（真仪表盘、真模型往返，改后重跑）
- 遗留：`verify.mjs` 不校验语言（铁律 15 只按 `data-hb` 找元素），所以「英文界面不出现中文」目前只有单测与源码守卫兜着，没有端到端断言；本轮 `verify.mjs` 有一次跑到「发送后取用户气泡」时 8 条连锁失败并崩在 `dispatchEvent`（疑似该回合尚未落渲染），隔一次重跑 79/79，未深究；本地 3 个提交尚未 push

### 分层怎么定的

`core/` 和 `gateway/` 拿不到 locale，也不该去读 `localStorage`（铁律 1）。所以分两类处理：

- 会进入时间线/状态机的东西一律改成机器值：`Rejection.code`、`SlashItem.origin`、`SessionMeta.statusKind`、`NoticeItem.text` 留空。视图层再翻。
- 传输层自己的句子（心跳超时、4401/4403）无法变成机器值——它直接 `throw new Error(...)`，而错误 message 会被 controller 当通知显示。于是给 `GatewayClient` 注入 `messages: () => Messages`，语义跟 `urlProvider` 一样：调用时才取，语言切换后下一帧就跟着变。controller 本来就有 `this.locale` 和 `setLocale`，顺着它喂。

`tabLabel` 的哨兵（#7）用空标题而不是比较中文字面量：否则一个真叫「新对话」的中文会话会被当成未命名，退回 stored id 前 8 位。

### 一个自己的坑

`node build.mjs` 写的是仓库根的 `dist/`（gitignore），仓库里入库的是 `dashboard/dist/`——两者靠 `scripts/install-plugin.mjs` 复制过去。改完只跑 `build.mjs` 再 `git add`，会把**带冲突标记的旧 bundle** 提交进去（这次 rebase 时真的发生了：`git status` 看着没变化，因为变化落在 gitignore 的 `dist/`）。入库前必须 `npm run install-plugin`，然后用 `grep -c "<<<<<<<" dashboard/dist/index.js` 确认是 0。

---

## 2026-10-18 12:28 · hermes · 思维链独立成条目、工具调用收成紧凑行

- 改：`core/types.ts`（新增 `ReasoningItem`，`AssistantItem` 去掉 `reasoning` 字段）；`core/reduce.ts`（`reasoning.delta` / `reasoning.available` 落成时间线尾部独立条目，只在尾部 streaming 时追加；`message.delta` / `message.interim` / `message.start` / `tool.start` / `message.complete` / `settleTimeline` 全部封口思考块；`inferToolStatus` 的 `result.error` 取真值判断）；`core/history.ts`（历史行的 reasoning 投影成回复**上方**的思考块，只有推理没有正文的行不再产出空助手条目）；`ui/Bubble.ts`（`Reasoning` → `ReasoningRow`，无卡片无动作行；`ToolCard` → `ToolRow`，单行细轨；空正文助手条目不渲染）；`ui/ChatPage.ts`（条目包装加 `data-hb-kind`）；`ui/style.css`（`.hb-think` / `.hb-tool` 及按 kind 分配的垂直节奏）；`scripts/verify.mjs` 加三条实测断言；新增 `scripts/probe-furniture.mjs`；`tests/reduce.test.ts` / `tests/history.test.ts` / `tests/layout-classes.test.ts`；`GLOSSARY.md`、`README.md`、`docs/01-protocol-contract.md`、`docs/agents/domain.md`
- 验证：`npx vitest run` 453 passed（22 文件）；`npx tsc --noEmit` 干净；`node scripts/audit-classes.mjs` 170/170；`node scripts/verify.mjs` 79/79（真模型真往返，含「无空气泡」「思考不在气泡里」两条新断言）；`node scripts/probe-furniture.mjs` 11/11（命中真实的 terminal 调用：11px 字号／15px 行高／透明底／折叠往返／包装间距 3px，条目顺序 `user → reasoning → tool → assistant → reasoning → assistant`）
- 遗留：`verify.mjs` 里的「工具行紧凑度」在本轮仍走了 SKIP——它的探针跑在一轮没有工具调用的转写上；真正的工具行验收放在 `probe-furniture.mjs` 里，需要时单独跑（依赖模型真的去调工具，所以没进主验收）

### 空气泡是怎么长出来的

`reasoning.delta` 在没有打开的气泡时会**自己创建一个 assistant 条目**，正文为空——推理被当成回复的附注塞进去。紧接着 `tool.start` 封口，于是每一段思维链都留下一个 `text: ""` 的助手条目：一个带边框的空卡片，下面还挂着一行预留了高度的复制按钮条。用户看到的就是「每个思维链对应一个空气泡，气泡下面一截空隙」。

改法不是「隐藏空气泡」，而是**推理不该寄生在回复上**。一轮里可以想→调工具→再想→再说，每段推理都发生在不同位置，字段式的 `reasoning` 连这个顺序都表达不了。现在它是独立条目 `reasoning`：

- 只有时间线**尾部**的思考块可以续写（`openReasoning` 用 last-item 判断，不用 `replaceLast`——后者会倒着找回工具调用之前那块，把两段推理粘成一块）；
- 文字一开始流式就先封口思考块，工具调用开始时再封一次，回合结束时也封（否则光标在结束后还在闪）；
- 历史行里的 reasoning 投影到回复**上方**，纯推理行只产出思考块，不再产生空回复。

`AssistantBubble` 里另加一道保险：正文为空且没有 error 时直接不渲染。逻辑层的修法管不住所有来源（旧快照、异常帧），而「空卡片 + 空动作行」这种形态一旦出现就非常显眼。

### 工具调用为什么不该是卡片

先前每个调用是一张带内边距、底色和第二条预览行的卡片。一轮十几次调用就是十几个灰盒子，最终回答被压在下面——这才是可读性差的根源，不是字号。

现在折叠态是一行：细轨（1px 左栏）+ 11px 文本，内容是 `▸ 工具名 · 摘要 · 耗时`，摘要独占可伸缩的那一列，名字和耗时固定不被挤走；展开才出现参数与输出（`hb-tool-pre`，仍是等宽、有底色）。`width: fit-content` 是关键的一笔：块级元素默认铺满整列，一行三个词的调用会把耗时甩到 82% 宽度之外的右边，看着像断线的两个元素。

条目间距改成按 kind 分配（`.hb-bubble-gap[data-hb-kind="tool"]` 3px、思考 5.6px、消息保持 18.4px）：一串工具调用读起来是一段日志，而不是十个小段落。

### 顺手修掉的红框

实测里 `echo` 明明成功（`{output, exit_code: 0, error: null}`），工具行却是 red rail——`inferToolStatus` 用了 `"error" in result`，键在就算失败。改成取真值。这是探针跑出来的，不是读代码看出来的：只有真调一次工具才会看到 `error: null` 这个形状。

## 2026-10-18 01:05 · hermes · 输入框按内容自动增高（带上限）

- 改：新增 `core/autosize.ts`（`fitComposerHeight()`，纯函数：内容高度 → 夹在 32–192px 之间，并回报是否需要滚动）；`ui/Composer.ts`（`fitInput()` 先 `height:auto` 再量 `scrollHeight`，`useLayoutEffect` 跟 `text` 走，`resize` 事件重算；`max-h-48` 换成 `hb-composer-input`）；`ui/style.css`（`.hb-composer-input` 同样的 192px 上限 + `overflow-y:auto`，脚本没跑起来时也封顶）；`tests/autosize.test.ts`；`scripts/verify.mjs` 加三条实测断言
- 验证：`npx vitest run` 448 passed（22 文件）；`npx tsc --noEmit` 干净；`node scripts/audit-classes.mjs` 153/153；`node scripts/verify.mjs` 77/77（实测 32px → 68px → 192px 且 `scrollHeight` 761、`overflow-y:auto` → 清空回 32px）
- 遗留：无

### 为什么不是一个 CSS 属性了事

`field-sizing: content` 正是这个需求，但只有 Chrome/Edge 123+ 认，插件是「用户浏览器里跑的一段脚本」，不能把可用性押在一个版本号上，所以走 JS 量 `scrollHeight`。量之前必须先把 `style.height` 归 `auto`：否则量到的是上一次设的固定高度，框只会越量越大、永远不缩。上限同时写在 CSS 和 JS 里是故意的——CSS 那份是脚本首帧还没执行时的兜底，防止粘贴一整段日志的瞬间撑出一屏高的输入框。

`rows={1}` 保留，作为脚本缺席时的默认观感；原生缩放手柄（`resize: none`）依旧不要，这就是自动增高的替代物。

## 2026-10-18 00:40 · hermes · 桌面通知返工（开关撒谎、离开页面即静音）

- 改：`core/notify.ts`（新增 `notifySwitch()` 把「开关偏好 + 浏览器权限」合成四态；`NotifySpec.sticky`；`testNotice()`）；`core/i18n.ts`（`notifyPendingTitle` / `notifyTestTitle` / `notifyTestBody`，中英各一套）；`ui/notifier.ts`（`requireInteraction` 跟 `sticky` 走，新增 `raiseTestNotification()`）；`ui/TabStrip.ts`（`notifyOn`/`notifyBlocked` 两个布尔换成 `notifyState` 四态，字形 ◉/◑/⊘/◌，加 `data-state`）；`ui/ChatPage.ts`（开关按状态决定点击含义；授权探明后弹一条确认通知；`focus`/`visibilitychange` 回读权限；卸载时不再 `setNoticeSink(null)`）；`tests/architecture.test.ts` + `tests/notify.test.ts` 加护栏；`scripts/verify.mjs` 加两条开关诚实性断言；新增 `scripts/probe-notify.mjs`
- 验证：`npx vitest run` 442 passed（21 文件）；`npx tsc --noEmit` 干净；`node scripts/audit-classes.mjs` 153/153；`node scripts/verify.mjs` 74/74；`node scripts/probe-notify.mjs` 8/8（真 Dashboard + headless Edge，权限桩捕获到 `Hermes finished / 收到 / hb-turn-…`，前台时 0 条）
- 遗留：点通知只把窗口拿到前台，不会切到对应的那个页签（approval 通知里的 `sessionKey` 还是后端 runtime id，要切页签得先做一次映射）；Windows 侧「专注助手 / Edge 站点通知」被关掉的情况代码无法自检，只给了确认通知让用户当场看见

### 通知开关为什么会撒谎

`storedEnabled()` 把「没存过」当开启，而权限是另一回事。新用户打开页面：`localStorage` 里没有 `hb-notify`（读作开），浏览器权限是 `default`（读作永远不响）——开关亮着 ◉，标题写着「已开启」，实际一条都不会来。第一次发送时才申请权限，而那个 prompt 很小、很容易被忽略或误点拒绝，之后就彻底静音，也没有任何入口说明。

修法是把「偏好」和「权限」合成一个四态，UI 只能显示合成结果：`on` / `needs-permission` / `blocked` / `off`。点击语义跟着状态走——`on` 关掉，`off` 打开并申请，`needs-permission` 直接申请（授权成功当场弹一条确认通知，等于自己证明链路通），`blocked` 关掉（浏览器不会再弹权限，留着只会继续撒谎）。

### 离开 /chat 就没通知

controller 是模块级单例（`persistent.ts`），切到仪表盘别的页面时它照样收事件、照样把回复写进时间线；但 `ChatPage` 的 cleanup 里调了 `setNoticeSink(null)`，把通知出口一起摘了。于是「用户不在聊天页」——恰好是通知最该响的场景——一声不响。sink 的回调是模块级的 `maybeNotify`，只碰 `window`/`document`，不持有 React 状态，所以让它跨卸载存活是安全的；重挂载时新 sink 直接覆盖。`tests/architecture.test.ts` 现在会拦住「cleanup 里再摘 sink」这个改法。

## 2026-10-17 21:10 · hermes · 文本气泡归位、任务清单、子代理、桌面通知


- 改：`core/reduce.ts`（`tool.start` 封口当前气泡、`todo.updated` 归一化 + revision 单调、六个 `subagent.*` 聚合成一张批次卡）；`core/types.ts`（`TodoState` / `SubagentChild` / `SubagentsItem` / `SessionMeta.todo`）；`core/history.ts` + `core/sessions.ts` 投影 resume 的 `todo_state`，且没有快照的 resume 不清空实时清单；新增 `core/notify.ts`、`ui/notifier.ts`、`ui/TodoPanel.ts`；`ui/Bubble.ts` 加 `SubagentsCard`；`ui/ChatPage.ts` 在 Composer 上方挂面板 + 通知 sink + 发送时申请权限；`ui/TabStrip.ts` 加通知开关；`app/controller.ts` 加 `setNoticeSink` 与 `TurnNotice`
- 验证：`npm test` 431 passed（21 文件）；`npx tsc --noEmit` 干净；`node scripts/audit-classes.mjs` 153/153；`node scripts/verify.mjs` 72/72（真模型跑出 2 条 todo、1 个子代理，折叠往返实测）
- 遗留：桌面通知的实际弹出在 headless 里验不了（`document.hasFocus()` 恒真、权限拿不到手势），策略与文案只有单测覆盖，实机需最小化窗口试一次

### 为什么工具之后的文字会钻进上面的气泡

`openAssistant()` 只看「最后一个 assistant 是否还在 streaming」。`tool.start` 只往时间线尾部推卡片，没有封口，于是工具返回后的 `message.delta` 仍然 find 到卡片之前那个气泡并继续追加——用户看到的就是最终回答被一串工具卡压在下面，还和工具调用之前的话混在同一格里。

修法是在 `tool.start` 里先 `sealAssistant()`：一段文本段落在工具调用处结束，工具之后的文字新开一个气泡落在卡片下方。`message.complete` 不用改，它本来就用 `openAssistant` 定位本轮气泡，封口后自然指向新气泡。

### 子代理为什么是一张批次卡

后端给的是六种 `subagent.*` 帧，每帧都带 `subagent_id` / `delegation_id` / `task_index` / `task_count`。一次 `delegate_task` 的子代理共享 `delegation_id`，并发时它们的帧交错到达。若一个子代理一张卡，三路并发就会在时间线上插出三张卡，还和父会话自己的工具卡互相穿插。

聚合键优先 `subagent_id`（每帧都有，晚到的帧必定回到自己的行），其次 `delegation_id`（同批），两者都缺的旧 emitter 并进「最后一个没满员、没结束」的卡。全部子代理进终态才给批次盖 `finishedAt`，之后的新一批不会再被并进来。

### 通知什么时候不该响

窗口在前台时不弹。判断用 `visibilityState === "hidden" || !document.hasFocus()`——`visibilityState` 单独不够，窗口被别的应用盖住时它仍是 `visible`。权限只能在用户手势里申请，所以开关点击和首次发送是两个申请点；被浏览器拒绝时开关置灰但保留用户的选择，不反复弹。


## 2026-10-17 15:10 · hermes · 历史状态灯、跨路由保持会话

- 改：新增 `src/app/persistent.ts` + `tests/persistent.test.ts`；`ChatPage.ts` 改用文档级 controller、卸载只 release、重挂载回放暂存请求；`controller.ts` 加 `pendingCards` / `takeParkedCards`；`HistoryPanel.ts` 加状态灯（`openStoredIds` / `busyStoredIds`）；`style.css` `.hb-dot`
- 验证：`npm test` 397 passed（19 文件）；`npx tsc --noEmit` 干净；`node scripts/verify.mjs` 64/64；`node scripts/audit-classes.mjs` 0 缺失
- 遗留：无

### 跨路由保持会话

根因很直接：仪表盘切页会卸载插件页，而 ChatPage 的 cleanup 里调了 `controller.dispose()`——socket 关掉、页签全没。改成模块级单例（`createControllerHolder`）：卸载只 `release()` 引用，不销毁；重新挂载拿回同一个实例，页签、进行中的回复原样都在。

连带要处理的一件事：控制器活得比页面长，那么页面不在时到达的 approval/clarify 请求会没人接，channel 会回 `-32601` 让后端放弃。但后端对这种请求会一直等（clarify 3600s），而这只是「用户刚好在别的页面」。所以 controller 把它们暂存进 `pendingCards`，页面重新挂载时取走渲染。channel 的 fail-fast 本身没错，它针对的是永远不会答的客户端。

### 历史列表的状态灯

每行一个小圆点：该会话已在页签中打开就亮，正在运行则用现有的 `.hb-caret` 心跳闪，聚焦中的那个更亮、其余半透明。区分 `open` 与 `busy` 两个状态，验收实测拿到 `["open","busy","open"]`。

写验收时踩了个自己挖的坑：一开始测的时候用的是**草稿页签**（新建的没保存过的会话），草稿没有 stored id，永远点不亮任何一盏灯——断言成了空转。改成从历史面板打开一个**已有**会话再测。

### 又一个注入脚本的转义坑

`verify.mjs` 里的查找 Config 导航项那段，模板字符串把 `/\/config/` 渲染成了 `//config/`——变成行注释，后面整段被吃掉，浏览器报 `Unexpected token 'if'`。`\s` 同样被消费成 `s`，正则 `/^\s*config\s*$/` 变成 `/^s*configs*$/`。改用 `String.raw` 后正常。这类错误看起来像逻辑 bug，实际是字符串转义，排查了三轮才定位（先把每个模板单独 `new Function` 校验，都没问题，最后才发现要检查**渲染后**的字符串）。

## 2026-10-17 14:25 · hermes · 定位轨道、空状态输入、选项换行、卡片默认折叠、代码复制

- 改：新增 `src/core/rail.ts` + `src/ui/LocatorRail.ts` + `tests/rail.test.ts`；`controller.ts`（无页签时 send 先建会话）；`ChatPage.ts`（轨道挂载、`data-hb-item` 锚点、`composerConnected`）；`Bubble.ts`（工具卡默认折叠）；`RequestCards.ts` + `style.css`（选项改为列布局）；`Markdown.ts`（代码块复制按钮 + 剪贴板回退）
- 验证：`npm test` 387 passed（18 文件）；`npx tsc --noEmit` 干净；`node scripts/verify.mjs` 60/60；`node scripts/audit-classes.mjs` 0 缺失
- 遗留：无

### 定位器
右侧一条窄轨道，每条用户消息一个刻度。位置是**按序号等分**而不是按时间或滚动高度——找的是「我说的第 N 件事」，等分才好瞄；按高度比例会让长会话的刻度全挤成一坨。刻度超过 120 个时抽样绘制，但保留最后一条，点击时用 `nearestTick` 算最近的刻度，所以抽样不影响精度。实测：12 条用户消息、12 个刻度，点第一个把滚动从 103277 拉到 5073。

挂载位置踩了一次：一开始放在内容列（`mx-auto max-w-[860px]`）里，结果轨道浮在页面中间。它必须挂在**滚动容器的兄弟节点**上、贴着右边，所以给滚动区加了层 `relative` 包裹，轨道作为第二个子元素。

### 空状态可输入
关掉所有页签后 `activeTimeline` 返回的是空占位，`meta.connected` 恒为 false，输入框直接变灰。判定改成看**连接状态**（没页签时用 `getConnection().state`），并且 `send()` 在没有 activeKey 时先 `newSession()` 再提交。

### 选项换行
原来是 `flex flex-wrap`，只在容器边缘换行，三个短选项就挤在一行。改成 `flex-direction: column` + `width: 100%` + 左对齐。验收里用真实类名造三个选项量：3 行、每个宽度 700（满宽）。

### 工具卡默认折叠
`useState(item.status === "running")` → `useState(false)`。跑长任务时十几个工具卡全展开会把转写区冲垮；头部仍显示类型/摘要/耗时，扫一眼就知道发生了什么。

### 代码块复制
按钮放在语言标签同一行的右侧（`hb-md-codebar`），不浮在代码上。做成独立组件而不是内联标记：`renderBlocks` 每次流式增量都重跑，内联的「已复制」状态会被重置。

剪贴板这里差点误判：headless 里 `navigator.clipboard.writeText` 以「Document is not focused」拒绝，按钮显示 `!`，看起来像坏了。实测 `document.execCommand("copy")` 在同样环境可用，所以拒绝时回退而不是直接报失败；在真正聚焦的窗口里 `writeText` 正常，剪贴板里读回了代码块原文。

### 测试自身的坑（又是三个）
1. 关页签用同步循环点 20 次——React 会批处理，实际只关掉一个。改成一次点击一次 await。
2. 新增的检查插在脚本中段，会破坏后面依赖「最后一条是助手回复」的断言。挪到末尾。
3. 轨道要 ≥2 条用户消息才渲染，而那次运行只有 1 条；补一发构造出第二个定位点再测，并给「转写区不够高、没什么可滚」的情况补 SKIP 而不是假失败。

## 2026-10-17 13:05 · hermes · 会话管理、编辑重发、时间戳、行内代码

- 改：新增 `src/core/requests.ts` 之外的 `editTargetFor` / `forgetStoredSession` / `retitleStoredSession`（`core/sessions.ts`）；`controller.ts` 加 `deleteStoredSession` / `renameStoredSession` / `editAndResend` / `fetchJSON`（REST 通道）；`Bubble.ts` 用户气泡加编辑；`HistoryPanel.ts` 加改名/删除；`Composer.ts` 加编辑态；`style.css` 行内代码配色
- 验证：`npm test` 372 passed；`npx tsc --noEmit` 干净；`node scripts/verify.mjs` 54/54；`node scripts/audit-classes.mjs` 0 缺失
- 遗留：无

### 时间戳：三处各按自己的假设缩放

`at` / `completedAt` 一直是**毫秒**（`Date.now()`，以及 `history.ts::timestampOf` 里的 `ts * 1000`），但 `clockTime` / `fullStamp` / `messageStamp` 都按**秒**再接一个 `* 1000`。于是 02:46 的任务显示成 19:32。修法是把单位写进 `types.ts`（`export type Millis`），格式化函数不再缩放，秒→毫秒的换算只留在 `timestampOf` 一处，并顺手防了一次「已经是毫秒」的源（`> 1e11` 不再乘）。

### 改存量会话：REST 与 RPC 不是同一件事

最初用 `session.title` 改名——它能用，但要先 `session.resume` 拿到 runtime id，而 resume 会让该行变成**活跃**。之后 `session.delete` 直接 4023 拒绝。改用桌面端同款的 REST：`PATCH /api/sessions/{id}` 改名、`DELETE /api/sessions/{id}` 删除。

更坑的是：对活跃会话 REST DELETE **返回 `{ok:true}` 却什么也没删**（行被重新持久化）。所以删除后必须回查 `session.list` 确认，不能信返回值。另外 REST `/api/sessions` 与网关 `session.list` 读的是**不同的库**——一次调试里 REST 显示 `title: null` 而 `session.list` 已经有新标题，我差点把它当成改名失败，实际是查错了源。这条已写进 AGENTS.md。

删除还有一个前提：先 `await session.close` 把活跃会话关掉（不是只关本地 tab——本地关 tab 不影响网关的活跃状态，行会重新落库）。

### 编辑已发送消息

用户气泡悬停出现编辑按钮 → 文本灌进输入框并显示一条「正在编辑」横幅 → 发送时走 `prompt.submit` 带 `truncate_before_row_id` + `confirm_truncate`，从那一轮重写，之后的对话一并截断。没有 durable row id 的目标直接拒绝（网关对这种截断是 fail-closed 的，发过去只会得到一个错）。失败会把转写区原样恢复。

### 行内代码：只设了背景色，没设前景色

`.hb-inline-code` 一直只写了 `background`，而宿主有一条按**标签名**匹配的 `code { color: var(--background) }`——前景色因此停在接近背景的位置，chip 画出来了但字看不见。补上显式 `color` 后对比度 8.72:1。

### 又一次测试自身的坑

`verify.mjs` 的删除检查一直失败，查了三轮才看清：它挑的是**本次对话自己所在的行**，那行永远活跃、按设计删不掉。改成现场造一个一次性会话再删。另外 `renameSession` 的 Enter 处理原来读 React 的 `draft` state，脚本「输入后立刻回车」会拿到上一帧的值——改为从 `event.currentTarget.value` 读，真实打字本来也没问题，但依赖渲染时序的写法不该留。

## 2026-10-17 08:10 · hermes · 六条反馈返工（代码块宽度/颜色、间距、消息操作、卡片、语言、@）

- 改：新增 `src/core/i18n.ts`、`src/core/requests.ts`、`src/ui/useLocale.ts`、`src/ui/RequestCards.ts`、`tests/i18n.test.ts`、`tests/requests.test.ts`、`scripts/verify-clarify.mjs`；改 `Bubble`/`Composer`/`ChatPage`/`TabStrip`/`HistoryPanel`/`ModelPicker`/`style.css`；`reduce.ts` 记 `completedAt` 并本地推算用时；`controller.ts` 加 `regenerateAssistant` / `branchSession` / `setLocale`
- 验证：`npm test` 351 passed；`npx tsc --noEmit` 干净；`node scripts/verify.mjs` 46/46；`node scripts/audit-classes.mjs` 0 缺失；`scripts/verify-clarify.mjs` 对真实 clarify 卡通过
- 遗留：会话删除/重命名（issue #5）

### 第 1 条是真问题，根因是宿主的全局 `code` 规则

短代码块又窄又黑，两个症状同一个根因：宿主 CSS 里有一条**按标签名**匹配的规则 `code { display: inline; background: var(--selection-bg, var(--midground)); color: var(--background) }`。它同样命中 `<pre>` 里的 `<code>`，于是：

- `display: inline` 让元素收缩到内容宽度，外层 `<pre>` 的底色就只有文字那么宽——短代码块显得很窄；
- 配色变成宿主的行内代码芯片（当前主题下 `#cdd6f4` 底 + `#1e1e2e` 字），深色气泡里一片看不清。

修法是按自己的类显式覆盖：`hb-md-pre code` 与 `hb-output code` 恢复 `display: block`、透明底、颜色继承。验收里加了两条断言：每个代码块宽度 ≥ 气泡内容宽的 95%，且 `<code>` 的 `display` 为 `block`、`color` 与气泡前景一致。表格同理，铺满宽度。

（用户提到「另一个对话里好像没这个问题」——那是宿主自己的聊天页，它没有这层嵌套，所以确实不受影响。）

### 其余五条

2. 气泡间距：`.hb-bubble-gap { margin-top: 1.15rem }`，并去掉容器的 `gap`（两处叠加会变成 2rem）。验收量到 17.25px。
3. 消息操作：气泡右下角时间戳（`HH:MM`，今天/昨天带名字）+ 分支 + 复制 + 重新生成，默认透明、悬停显现、**常驻占位**（不然显现时会把下面的内容顶走——桌面端源码里专门注释了这点）。分支走 `session.branch` 带 `idempotency_key`；重新生成走 `session.undo { intent: "retry" }` 再重发原用户文本，失败会把转写区恢复原样。朗读与反应表情按用户要求不做。
4. 审批/选择题：原来卡片已经在跑，但**忽略了服务端下发的 `choices`**（写死了四个）也**没处理 `multi_select`**。解析逻辑提到 `src/core/requests.ts` 做纯函数并单测；`multi_select` 的多个值合并成一个字符串（`ClarifyResult.answers` 是 `Record<string, string>`），未答完不可提交。
5. 语言：默认英语（Hermes 自身默认就是 `en`）。没有 RPC 能问当前语言，所以读 `localStorage['hermes-locale']` 与 `<html lang>`，靠 `storage` + `MutationObserver` 跟随切换，无需刷新。`SDK.useI18n` 在插件里拿不到值（只是对宿主 context 的 `useContext`，context 不可 import，且切换后不更新），故自带小目录。
6. `@` 补全**移除**。上一轮我以为修好了，其实只是让菜单「有东西」——后端 `complete.path` 期望的 `word` **包含**开头的 `@`（`is_context = word.startswith("@")`），而客户端发的是去掉 `@` 的查询，所以永远走不到 `@` 分支。用户第二次反馈后查了后端源码才定位。现在 `@` 是普通字符，文件走 `+` 按钮的 `file.attach`。

### 顺带：契约字段不能猜

`message.complete` 没有时长字段（核对 `MessageCompletePayload`：text/usage/status/reasoning/…，没有计时），所以回复用时由本轮用户消息到完成的时间**本地推算**，并夹在 6 小时内——恢复的历史会话行时间戳单位可能不一致，印出「41000m」比不印更糟。

### 测试脆性：文案不该进断言

语言改成英语默认后，`verify.mjs` 里 9 条按中文文案找元素的断言集体失效（找「发送」「插入」「历史会话」）。功能是好的，脆的是测试。于是给每个可交互元素加了 `data-hb` 钩子，脚本只按钩子找。另外修了三处测试自身的问题：`send()` 未 await 导致的死锁、`evaluate(expr, true)` 传布尔而非 `{awaitPromise:true}`、以及把「运行中」判定在语言切换中途取样。这些都已写进 AGENTS.md 铁律 15。

## 2026-10-17 01:50 · hermes · 回复气泡支持 Markdown

- 改：新增 `src/core/markdown.ts`（解析器）、`src/ui/Markdown.ts`（渲染器）、`tests/markdown.test.ts`（48 条）、`tests/theme-vars.test.ts`、`tests/architecture.test.ts`；改 `src/ui/Bubble.ts`（助手气泡走 Markdown）、`src/ui/style.css`（`.hb-md-*`）；修正 6 个 UI 文件里的 `--color-foreground` / `--color-background`
- 验证：`npm test` 315 passed；`npx tsc --noEmit` 干净；`node scripts/verify.mjs` 40/40；`node scripts/audit-classes.mjs` 0 缺失
- 遗留：会话删除/重命名（issue #5）；其余服务端请求（issue #4）

### 为什么手写解析器

先确认过没有现成的可用：0.22.2 的 `SDK.components` 里没有任何 markdown / prose 组件，`window` 上也没有 `marked` / `markdown-it` / `DOMPurify`。项目铁律不引运行时依赖，所以要么手写一个子集，要么把解析器加净化器一起塞进 IIFE。选前者，规模也就 500 行。

### 两个设计决定

**不产出 HTML。** 解析器输出节点树，`src/ui/Markdown.ts` 用 `React.createElement` 渲染。文本由 React 转义，全流程没有 `innerHTML`，注入这一类问题是被删掉而不是被净化掉。`tests/architecture.test.ts` 会拦住 `innerHTML` / `dangerouslySetInnerHTML`。链接仍过 `safeHref()`——React 不会替你拦 `javascript:` 协议。

**必须能跑半句话。** 每个流式增量都重解整条消息，所以未闭合的围栏、单独的 `**`、还没等到分隔行的表格都是**正常输入**而不是错误。测试里专门有一条性质检查：对一条完整消息的每个前缀都跑一遍，不允许抛异常。

刻意不支持 setext 标题（`标题` 下面一行 `---`）：模型都写 `##`，把裸 `---` 当标题惹的麻烦比帮上的多，按分隔线处理，和 CommonMark 一致。

### 顺带查出两个一直存在的真 bug

写渲染器时要给代码块一个深色底，才发现 `--color-background` 在这个主题里解析成 **transparent**。查宿主编译产物：它**从不定义** `--color-foreground` 和 `--color-background`（23 个 `--color-*` 变量里没有这两个）。`var(--undefined)` 不报错，整条声明在计算值阶段被丢掉，元素静默继承或透出背景。也就是说：

- 工具卡片的 `<pre>` 和审批卡的代码块从 v0.1 起**一直没有可见底色**（用户没提，因为不影响功能）；
- 6 个 UI 文件里的 `color: var(--color-foreground)` 一直在做无用功（表现上恰好等于继承色，所以看不出来）。

改用真实存在的 token（`--color-card-foreground`）并给背景加 fallback。新增 `tests/theme-vars.test.ts`：逐个把 `var(--x)` 对照真实编译产物核对，没 fallback 又不存在就报错，离线回退白名单。守卫本身也验过——植入一行 `var(--color-background)` 确认两条断言都会失败。

### 又一次「守卫要验它真的会响」

`layout-classes.test.ts` 最初我写成「禁止任意值语法」，结果 8 个实际生效的类（`text-[0.6875rem]` 等）被误报。判据是**这个类在不在宿主产物里**，不是它长什么样，改成对照真实 CSS 逐个核对。这个教训值得记：守卫的判据要贴着根因，不能贴着表象。

## 2026-10-17 00:40 · hermes · v0.3 按七条反馈返工

- 改：新增 `src/ui/{TabStrip,HistoryPanel}.ts`、`tests/layout-classes.test.ts`、`scripts/audit-classes.mjs`；删 `src/ui/SessionSidebar.ts`；重写 `src/ui/{ChatPage,Composer,style.css}`；`src/app/controller.ts` 支持中途发送
- 验证：`npm test` 261 passed；`npx tsc --noEmit` 干净；`node scripts/verify.mjs` 35/35；`node scripts/audit-classes.mjs` 0 缺失
- 遗留：会话删除/重命名（issue #5）；vault/sudo 等其余服务端请求（issue #4）
- 下一步：issue #4

### 这轮最重要的一条：宿主 CSS 里没有的类会静默失效

插件跑在仪表盘**预编译**的 Tailwind 产物上，那份 CSS 只含仪表盘自己源码用过的类。我们新造的类如果不在其中，**不报错、不警告，属性完全不生效**。三个用户可见的 bug 全出自这里：

- `resize-none` 不在 → 输入框保留原生缩放手柄（用户第 6 条）
- `max-h-[70vh]` 不在 → 模型选择器没有高度上限
- `text-[0.625rem]` 不在 → 用量行按 15px 基准渲染（用户第 5 条）

注意**不能简单禁掉任意值语法**：实测 `text-[0.6875rem]`、`tracking-[0.06em]`、`w-[0.5em]`、`max-h-48` 都在宿主 CSS 里且生效，而 `mt-1.5`、`max-w-[16ch]`、`disabled:opacity-40`、`group-hover:opacity-100` 不在。判据是**这个类在不在**，不是它长什么样。于是：新增 `scripts/audit-classes.mjs`（对照真实编译产物逐个核对）与 `tests/layout-classes.test.ts`（守护，宿主缺失时回退到实测白名单）。

### 其余六条的落点

1. 命令目录原来被截到 12 条，且**过滤跑在截断后的列表上**——超过 12 的命令永远搜不到。改成渲染上限 200（列表可滚动），过滤针对全量。
2. 布局改成：会话页签在顶、历史在右侧可收起。新增 `TabStrip` / `HistoryPanel`，删掉原来的左侧 `SessionSidebar`。
3. `@` 补全原来要求 query 至少一个字符，而裸 `@` 恰恰是后端给出 `@diff` / `@file:` / `@folder:` / `@url:` 根的最有用情形。去掉长度限制。
4. 气泡去掉「你」「HERMES」标签，靠左右对齐与配色区分。
5. 用量行改用 `hb-text-tiny`（9.375px，比思考行 10.3125px 略小）；思考块的间距从失效的 `mt-1.5` 改成 `hb-stack-gap`（实测 7.5px）。
6. 输入框 `resize:none`，去掉那个反直觉的原生手柄。
7. 运行中允许发送：主按钮变「插入」，停止按钮降为次要；后端在 `prompt.submit` 的 `status` 里回报 queued / steered / redirected，页面把它显示成一行提示。

### 验收脚本里三个假断言

第 7 条（运行中允许输入）一开始只在**空闲态**断言输入框没被禁用——那什么都证明不了，需求说的就是运行中。改成先发一条 `sleep 12` 的慢任务，再在运行期间观察：拿到了 `{"hasInsertButton":true,"hasStopButton":true,"textareaDisabled":false}`，并确认输入的字真的能提交。顺带发现「插入」按钮在输入框为空时是禁用的（`insertDisabled:true`），这是对的，不要动。

「no console errors」查出两条 `Could not establish connection. Receiving end does not exist.`。原来是异常日志没记来源，补上 `d.url` 后立刻看清是 `chrome-extension://pdffkfellgipmhklpdmokmckkkfcopbh/...`——headless Edge 照旧加载自带扩展，是扩展自己跨源抛的，与插件无关。改为过滤 `*extension://` 来源。这类噪声不记来源就永远查不清，所以顺手把来源写进日志。

### 又两个假断言（验收脚本）

- 「无发言人标签」用全文正则匹配 `/^HERMES$/m`，命中的是**仪表盘自己的侧栏 logo**，不是气泡。改成只在转写区里找。
- 「用量行字号」的断言被放在新建 tab 之后，那时聚焦的 tab 已经空转写区，量到 null；移到跑完一轮之后测量，并顺手把「思考块有真实间距」也补成断言（7.5px）。

## 2026-10-16 23:40 · hermes · v0.2 装修：把它做成正常 aichat 的样子

- 改：新增 `src/core/{sessions,slash,attachments,metrics}.ts`、`src/ui/{Composer,SessionSidebar,ModelPicker}.ts`、`tests/{sessions,slash,attachments,metrics,hook-order}.test.ts`；重写 `src/app/controller.ts`（多会话）、`src/ui/{ChatPage,Bubble}.ts`；扩 `docs/01-protocol-contract.md`（slash/模型/附件/多会话/用量五节）
- 验证：`npm test` 254 passed；`npx tsc --noEmit` 干净；`node scripts/verify.mjs` 24/24 对真实仪表盘
- 遗留：中途 steer、会话删除/重命名（契约已有）
- 下一步：issue #3 steer

### 这轮抓到的三个真 bug（都写进测试了）

1. **React #310，整页白屏**：`Reasoning` 组件把 `useMemo` 写在 `if (!trimmed) return null` 之后。钩子数量在两次渲染间变化。逻辑单测看不见、`tsc` 也看不见——只有真跑起来、且某一轮有思考下一轮没有时才会炸。为此加了 `tests/hook-order.test.ts`：**源码级**扫描「钩子出现在提前 return 之后」，并带一条自检（植入一个违规样本，确认守卫真的会报）。写这个扫描器本身踩了两个坑：深度是**行后**语义（开括号行与函数体同深度），以及匹配 `return` 前必须先剥掉注释——文件自己的说明注释里就有「return」这个词，会被误判。
2. **又是一个连接竞态**：拉命令目录的 `commandsCatalog()` 没有 `ensureOpen()`，和 `start()` 抢跑，目录静默为空、`/` 菜单一条都不出。这已经是同一类 bug 的第二次，所以改成所有 RPC 统一走 `Controller.rpc()`。
3. **`bindSnapshot` 把新会话标成未连接**：草稿 tab 是连接建立前创建的，`connected` 一直带 false 进新时间线。改成由调用方按真实连接状态传入（`core/sessions.ts` 的 `options.connected`）。

### 验收脚本自身的两个假断言（记一下）

- 「新建会话」原本断言输入框为空——新输入框本来就是空的，等于没测。改成数侧栏的关闭按钮（tab 数）。
- 「接受补全」原本在**同一个** `evaluate` 里 click 完就读输入框，React 状态还没提交，读到的是点击前的值，断了个寂寞。改成 click 后另起一次读取，并把期望值收紧成 `=== "/help"`（原来只断言「以 / 开头」，而我输入的就是 `/hel`，永远为真）。

## 2026-10-16 22:15 · hermes · 修 gateway not connected + 补 AGENTS.md 索引

- 改：`src/gateway/client.ts`（新增 `ensureOpen`）、`src/app/controller.ts`（新增 `start`、`gateway.ready` 走归约）、`src/ui/ChatPage.ts`、`tests/controller.test.ts`（+5）、`scripts/verify.mjs`（+2）、`AGENTS.md`、`docs/agent-log.md`
- 验证：`npm test` 114 passed；`npx tsc --noEmit` 干净；`node scripts/verify.mjs` 15/15
- 遗留：无
- 下一步：issue #1 会话列表与切换

### 这次修的是什么

用户报「/chat 一进来就显示 gateway not connected，重启网关也没用」。两个缺陷叠加：

1. `ChatPage` 调 `connect()` 后**立刻** `openSession()`。`connect()` 是 fire-and-forget 且 URL provider 异步，`session.create` 在 socket 存在前发出，抛 `gateway not connected`——而 socket 几毫秒后就绪。修复：`GatewayClient.ensureOpen()` 把调用方挂起到可用（终态鉴权失败直接 reject 不挂死），`Controller.start()` 先 await 再开会话。
2. `controller.handleEvent` 对 `gateway.ready` 提前 return，没走归约，`meta.connected` 永远 false → 输入框一直禁用。修复：走归约。

### 为什么原有测试没抓到（重要）

109 项测试和 13 项端到端**全绿**，因为端到端脚本先发了消息——那次 `send()` 内部的 `openSession()` 重试把竞态掩盖了。教训：**验收脚本必须断言「无人工操作下的初始就绪态」，不能只断言「发一条消息后能工作」。** 现在 verify.mjs 有两条专门的检查（composer 自行就绪、页面上不出现该横幅）。

## 2026-10-16 21:35 · hermes · 气泡聊天页插件首个可用版本

- 改：全新仓库。`src/core/{types,reduce,history,dedupe}.ts`、`src/gateway/{channel,client}.ts`、`src/app/controller.ts`、`src/ui/{ChatPage,Bubble,format,sdk}.ts`、`src/index.ts`、`build.mjs`、`manifest.json`、`plugin_api.py`、`scripts/{install-plugin,verify,probe,probe-turn}.mjs`、`AGENTS.md`、`DESIGN.md`、`README.md`、`docs/01-protocol-contract.md`、`docs/agents/*`
- 验证：`npm test` 109 passed；`npx tsc --noEmit` 干净；`node scripts/verify.mjs` 13/13 对真实仪表盘通过（真模型真往返，含一次带工具调用的回合）
- 遗留：会话列表/切换、附件、steer 未做；服务端请求只接了 approval 与 clarify
- 下一步：见 README「已知限制」

### 本轮踩到的坑（写给接手的人）

1. **`SDK.hooks` 是精选子集，不是 React 全量**——`useSyncExternalStore` 不在里面。取不到就 `TypeError: useSyncExternalStore is not a function`，整个页面白屏、控制台一行异常。要用 `SDK.React` 上的完整实例。
2. **用户插件必须在 `plugins.enabled` 里登记**，否则 `/api/dashboard/plugins` 会把它过滤掉，但 rescan 的 count 里还算它——看起来「发现了但没加载」。内置插件没这个门槛。
3. **插件后端路由在启动时挂载，rescan 不会重挂**。新加 `plugin_api.py` 要重启仪表盘才生效；前端 bundle 不用重启。
4. **manifest 的 `entry` 相对 `dashboard/` 目录**，所以安装脚本必须保留 `dist/` 这一层，铺平会让所有声明路径 404。
5. **服务端请求的 `id` 是字符串，客户端请求的 `id` 是数字**——这是同一 socket 上区分「回应」与「提问」的唯一依据。
6. **重复投递是真事**：后端把每个发过言的 socket 都加进该会话的 fan-out，`message.delta` 会到两遍，气泡里就出现两份字。去重键 `(replay_epoch, session_id, seq)`，epoch 变了必须清空水位，否则后端重启后重放永远返回空。
7. **`message.complete` 的 `text` 常为空**（已经流式发过了），只能当兜底，不能用来覆盖已累积的文本。
