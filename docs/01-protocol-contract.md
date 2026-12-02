# 01 · 协议契约（tui_gateway JSON-RPC over `/api/ws`）

本文件是插件与 Hermes 后端之间的唯一契约来源。改代码前先改这里。

**核对基线**：hermes-agent `0.22.5`（本机 `%LOCALAPPDATA%\hermes\hermes-agent`，commit `bf0203a794a0`）。
核对方式：读 `tui_gateway/contracts/*.py`（后端自己声明的契约表）+ `tui_gateway/ws.py`（传输）+ `tui_gateway/server_requests.py`（服务端请求的收发与撤回）+ `apps/shared/src/gateway-contract.generated.ts`（自动生成的 TS 镜像）。
服务端请求与撤回在 `0.22.5` 重新核对过（§6）；会话改名/删除的写栅栏是 `0.22.5` 新增的（§6A，自 `0.22.2` 起不兼容）。

> 这套协议**没有 OpenAPI 描述**，是内部实现。`hermes update` 之后可能漂移。核对基线版本号变了就要重跑一遍本文档的核对清单（见文末）。

## 1. 端点与鉴权

| 项 | 值 |
|---|---|
| URL | `GET /api/ws`（WebSocket 升级） |
| 鉴权（loopback 模式） | query `?token=<session token>`，token 由页面注入到 `window.__HERMES_SESSION_TOKEN__` |
| 鉴权（gated / OAuth 模式） | query `?ticket=<一次性票据>`，或子协议 `hermes-gateway-v1, hermes-gateway-ticket.<ticket>` |
| 取 URL 的方式 | **必须**用 `SDK.buildWsUrl("/api/ws")`，它按当前模式选 token / ticket |

服务端在 accept 前的门（`hermes_cli/web_routers/chat_ws.py::_close_unless_sidecar_allowed`）：

- `4403` — 嵌入式 chat 被禁用，或 Host/Origin/客户端 IP 不在仪表盘边界内
- `4401` — 凭据无效

连接建立后服务端**先**发 `gateway.ready`，客户端收到后应发一次 `client.capabilities`。

## 2. 帧格式

三条线路都是 JSON-RPC 2.0，一行一个 JSON 对象（`json.dumps(..., ensure_ascii=False)`，无尾随换行要求，服务端按行读）。

### 2.1 客户端 → 服务端：请求

```json
{"jsonrpc":"2.0","id":1,"method":"session.create","params":{"source":"desktop"}}
```

`id` 是数字。服务端回：

```json
{"jsonrpc":"2.0","id":1,"result":{...}}
{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"..."}}
```

### 2.2 服务端 → 客户端：事件

```json
{"jsonrpc":"2.0","method":"event","params":{
  "type":"message.delta","session_id":"<runtime id>","seq":42,
  "payload":{"text":"你好"}
}}
```

- `session_id` — **runtime id**，不是 stored id。会话级事件带；全局广播（`sessions.changed`、`pet.changed` 等）不带。
- `seq` — 每会话单调计数，由 `tui_gateway/event_replay.py::_stamp_event` 打。**同一条事件会投递给该会话的每一个已连接 socket**（`session_transports.py` 的 fan-out），所以一个客户端持两条 socket 时会收到两份。去重键是 `(replay_epoch, session_id, seq)`。
- `replay_epoch` — 后端进程启动时生成的 uuid4，在 `gateway.ready` 里给客户端。后端重启后 seq 从 1 重新计数，靠 epoch 变化识别。

### 2.3 服务端 → 客户端：请求（要你回答）

```json
{"jsonrpc":"2.0","id":"req-abc","method":"approval","params":{...}}
```

**注意 `id` 是字符串**——这是与客户端请求（数字 id）的判别依据。客户端必须回：

```json
{"jsonrpc":"2.0","id":"req-abc","result":{"choice":"once"}}
```

不回 = 后端当这个客户端是旧版本，直接 fail 掉该请求（审批会被拒、clarify 会被跳过），agent 卡住。

## 3. 握手

### 3.1 `gateway.ready`（服务端主动推，第一帧）

```json
{"type":"gateway.ready","payload":{
  "skin":{...}, "change_events":true, "heartbeat":true, "replay_epoch":"<uuid4>"
}}
```

- `heartbeat: true` → 客户端可以发 `gateway.ping`（服务端在 `tui_gateway/ws.py` 的读循环里直接回 `{"ok":true}`，不走 dispatch）。
- `replay_epoch` → 存下来，参与去重键。
- `skin` → 后端的 CLI skin（终端配色）。**仪表盘 Web UI 不用它**，Web UI 的配色来自 dashboard theme。

### 3.2 `client.capabilities`（客户端发）

```json
{"method":"client.capabilities","params":{"server_requests":true}}
```

回 `{"server_requests":[...],"declines_not_shown":bool}`。**必须发**，否则后端不认为你支持服务端请求。

### 3.3 `gateway.ping`

```json
{"jsonrpc":"2.0","id":"heartbeat-1","method":"gateway.ping","params":{}}
```

回 `{"jsonrpc":"2.0","result":{"ok":true},"id":"heartbeat-1"}`。心跳失效判定用「上一次 ping 发出后是否收到过任何入站帧」，不是单纯超时。

## 4. 本插件用到的 RPC

### `session.create`

```json
{"source":"desktop","cwd":"<可选>","cwd_explicit":"<可选>","model":"<可选>","provider":"<可选>"}
```

返回 `SessionCreateResult`：`session_id`（runtime）、`stored_session_id`、`message_count`、`messages`（`TranscriptMessage[]`）、`info`（`SessionLiveInfo`）。

`source` 只影响会话列表的来源标记。用 `"desktop"` 让它在 `/sessions` 里按正常人类会话显示（`_LISTING_DENY_SOURCES` 会隐藏 subagent / kanban 来源）。

**`cwd` 与 `cwd_explicit`（工作区，0.22.2 / `d923a5eb487` 核对）。** 后端在 `tui_gateway/session_workdir.py::_resolve_create_cwd` 决定新会话的工作目录：

- `cwd` 能 `isdir` 通过 → 直接采用，会话行写上这个路径；
- `cwd` 通不过本机探测（dashboard 连的是远程 / 容器化后端，路径在网关那台机器上不存在）→ 只有 `cwd_explicit: true` 且 `source == "desktop"` 才采用原样路径。客户端说「这是用户亲手选的」，比网关的 `isdir` 更权威；
- 两个都不给 → 落到 `terminal.cwd` / 网关启动目录，且**不写会话行的 cwd**（「没有工作区」是一个真实状态，不是空字符串）。

所以插件选了工作区时固定发 `{cwd, cwd_explicit: true}`；没选时两个字段都不发，而不是发空串。

`info.cwd` 在 create / resume 的返回里回显会话自己的工作目录（没有则为空），插件把它放进 `SessionMeta.cwd` 只用于展示——已存在的会话不能被改目录，改的只是「下一个新对话」。

客户端侧的取舍：工作区 chip 显示的是 `meta.cwd`（当前对话的实时目录），偏好只在没有实时目录时才显示；偏好是**一次性**的——`ensureSession()` 用它建完会话立刻清空（连带删 localStorage 的 key），所以没人指方向的新对话落默认目录。若选中时活动页签还没说过话（`items` 为空、没在跑），客户端会关掉它重开一个：页面加载时已经建过会话，而那行的 cwd 在后端钉死了，不重建就等于把用户选的目录吞掉。

### `GET /api/chat/workspaces`（REST，非 RPC）

```json
{"projects":[{"id","name","archived","primary_path","folders":[{"path","label","is_primary"}]}],
 "repos":[{"root","label","last_active"}],"default_cwd":"…","home":"…","scan_enabled":true}
```

`?scan=1` 先让宿主重扫 `desktop.repo_scan_roots` 再返回（`hermes_cli/web_routers/chat_workspaces.py`）。这就是仪表盘自带 `/chat` 工作区选择器用的同一个端点，所以两边列出的项目/仓库完全一致。需要 dashboard 的会话 token —— 走 `SDK.fetchJSON`，不能用裸 `fetch`。`projects.db` 是 per-profile 的，profile 由服务端按请求作用域解析。

### `GET /api/plugins/hermes-bubbles/git?path=<目录>`（插件自己的路由）

工作区按钮右边的 Git 徽标用它。**不用网关 RPC**：网关只有 `config.get{key:"project"}` 会给一个 `branch`（没有改动计数），而浏览器不能 spawn git。

```json
// 仓库
{"ok":true,"is_repo":true,"path":"…","root":"C:/repo","status":"# branch.oid …\n# branch.head main\n…","truncated":false}
// 不是仓库（目录存在）
{"ok":true,"is_repo":false,"path":"…"}
// 路径为空 / 不存在，或旧版插件没有这条路由
{"ok":false,"is_repo":false,"error":"path required" | "not a directory"}
```

`status` 是 `git status --porcelain=v2 --branch --untracked-files=normal` 的**原文**，解析在 `src/core/gitinfo.ts`（有单测，覆盖 staged / unstaged / untracked / 冲突 / detached / 无提交 / CRLF）。后端只做三件事：`isdir` 校验、`rev-parse --show-toplevel` 判仓库、跑 status 并按 2000 行截断（`truncated: true` 时前端计数显示成 `N+`，表示下限）。

实现要点：`GIT_OPTIONAL_LOCKS=0`（读状态不刷新 index，不写用户仓库）、`GIT_TERMINAL_PROMPT=0`（断网凭据直接失败而不是挂住）、4s 超时、`CREATE_NO_WINDOW`。`is_repo: false` 时前端**什么都不渲染**，普通目录跟加这个功能之前一样。

**路由改动要重启仪表盘**：插件 API 模块在 plugin host 进程里只 import 一次（`plugin_host_child.py::op_asgi`），`/api/dashboard/plugins/rescan` 只重扫 manifest，不会重载 `plugin_api.py`。

### `session.list`

参数 `{limit, include_hidden, title}` → `{sessions: SessionListRow[]}`。

`SessionListRow`: `id`（stored id）、`resolved_id`、`title`、`preview`、`started_at`（unix 秒）、`message_count`、`source`。

**`source` 必须看，而且必须在 SQL 里过滤。** 服务端只丢掉 `INTERNAL_LISTING_SOURCES`（`kanban` / `tool` / `oneshot`），`cron` 不在其中——定时任务的每轮执行都是一个普通的 `cron` 行，会原样出现在这个列表里，`title` 为空。仪表盘侧栏的做法是客户端再分一次段（`AUTOMATION_SESSION_SOURCES`：上面的三个加 `cron` / `api_server` / `acp` / `hermes_flow` / `vulcan_delegate` / `webhook`），对话段显示它们之外的，自动化单独一段。

**本插件的 Recent 列表走 REST，不走这个 RPC。** 曾经的写法是 RPC 超量取 `limit * 3`（上限 200）再客户端过滤，这有个静默截断：`limit` 40 只取到 120 行网关页，一个六分钟一次的轮询任务半天就把 120 行填满，于是「最近」只剩三条比闸门新的对话，而库里实际有 549 条。`GET /api/sessions?exclude_sources=<逗号分隔>&order=recent&archived=exclude&limit=100` 把排除放进 WHERE，分页之前生效，与仪表盘侧栏同一条路由（见下节）。RPC 那条只留作兜底（没有 REST 传输、或宿主拒绝该参数时）。

`GET /api/sessions` 的 `limit` 上限是 **100**（`le=100`，超出回 422），`order` 只认 `created` / `recent`，`archived` 只认 `exclude` / `only` / `include`。行里 `started_at` 同样是秒，`preview` / `message_count` / `source` 都在。

`started_at` 是**秒**。这里有一个已经踩过的坑：`SDK.utils.timeAgo` 收的也是秒（`Date.now() / 1000 - ts`），早期代码把它乘了 1000 再传进去，delta 变成 -1.79e12，于是历史列表里每一行都显示 "just now"。格式化统一走 `core/reltime.ts`（纯函数、有单测），不要再用宿主那个。

### `projects.tree`

参数 `{preview_limit, session_limit}`（`ProfileParams` 另加 `profile`）→ `{projects: ProjectTreeNode[], active_id, scoped_session_ids}`。

这是桌面端侧栏那棵树：`projects` 里每个节点是显式项目、自动发现的 git 仓库，或 `__no_project__`（`isNoProject: true`，label 由后端写成 `"Home"`——**界面上的「未归类」由客户端按 locale 覆盖**）。节点字段：

- `{id, label, path, color, icon, isAuto, isNoProject, sessionCount, lastActive, totalTokens, totalCostUsd}`
- `repos: [{id, label, path, sessionCount, groups: [{id, label, path, isMain, isKanban, isGit, sessions}]}]` —— `hydrate=false` 时 `sessions` 为空数组
- `previewSessions: ProjectTreeSession[]` —— 就是 `_project_tree_row` 的字段（`id` / `title` / `preview` / `started_at` / `last_active` / `message_count` / `cwd` / `git_branch` / `git_repo_root` / `model` / 用量）+ `profile`
- `sessionIds: string[]`

`preview_limit` 默认 3、`session_limit` 默认 2000。这个调用在后端要**对每个不同的会话 cwd 做一次 git probe**（Windows 上首次可能是秒级），所以插件只在打开「项目」页签时拉一次，且 `preview_limit: 2`；`hydrate` 在 `projects.tree` 里恒为 `false`。

### `projects.project_sessions`

参数 `{project_id, session_limit}` → `{project: ProjectTreeNode | null}`，同上的树但**只含一个项目且 hydration 打开**（该项目的每条 lane 都带 `sessions`）。`session_limit` 默认 5000，插件用 300。`project_id` 为空回 `5063`；找不到该 id 时 `project` 是 `null`。

分组的客户端口径（`core/projects.ts`）：只做两层，把 lane 拍平后按 `id` 去重、按 `last_active` 倒序；Home 桶永远排最后；「在此新建对话」用的路径是 `project.path` → 第一个 `repos[].path` → 空（Home 桶没有路径，按钮不出）。

### `projects.update` / `projects.delete`（重命名 / 删除）

```json
// projects.update {id, name?, description?, icon?, color?, board_slug?} → {project: ProjectInfo}
// projects.delete {id} → {projects: ProjectInfo[], active_id}      ← 整个列表，不是树
```

契约来源 `tui_gateway/contracts/projects_pets.py`（0.22.2 / `d923a5eb487`），实现在 `tui_gateway/methods_projects.py::_register_project_mutator` + `projects_db.update_project / delete_project`。

**只有显式项目（用户在桌面端建的那种、`isAuto: false`）在 `projects.db` 里有行。** 自动发现的 git 仓库（`isAuto: true`）的 id 就是仓库路径，`projects.update`/`projects.delete` 对它回 `5062 no such project` —— 桌面端对这类不写库，只在本地把 id 记进 `localStorage['hermes.desktop.dismissedAutoProjects']` 把行藏起来（`store/layout.ts::dismissAutoProject`，连 8s 撤销都在客户端）。Home 桶（`__no_project__`）是后端合成的，两者都不适用。

所以客户端的动作按节点分三类（`core/projects.ts::projectRemoval`）：显式项目 → 真删除（`projects.delete`）+ 可改名（`projects.update{name}`）；自动项目 → 本地隐藏（同名机制，插件用自己的 key）；Home 桶 → 无动作。

两条实测注意：

- `projects.delete` 删除的是 `projects` 行与 `project_folders`（`ON DELETE CASCADE`），**不删会话**。该项目的会话会掉进「最近」或按 cwd 落回自动仓库桶。
- 改名只写 `name`，`slug` 与文件夹路径不动；返回的是刷新后的 `ProjectInfo`，**不是树**，列表要重新拉 `projects.tree` 才能看到新的 `label`（树节点的 `label` 在 `isAuto: false` 时取的是项目名）。

### `session.history`

参数 `{session_id}`（stored id 或 runtime id）→ `{count, messages: TranscriptMessage[]}`。

**实测（0.22.2 / `d923a5eb487`）：这条 RPC 只认活着的 runtime 会话。** 它走 `_with_session`，拿一个只有在库里、没被 resume 的 stored id 调会回 `4001 session not found`——契约文档早期写的「两者都收」是错的。要在不 resume 的前提下读存量会话，用 REST `GET /api/sessions/{id}/messages?limit=200&order=latest`（返回 `{messages: [...]}`，字段是 `role` / `content` / `display_content` / `display_kind`，不是 `text`）。

### 「会话当上下文」的客户端做法（v0.3）

协议里**没有**「把另一个会话作为本次对话的背景」这个动词：`session.branch_stored` 是把父会话整条记录复制成一个**新会话**，`prompt.submit` 只收文本。插件的做法是读 REST `/api/sessions/{id}/messages`，在本地压成一段有上限的纯文本（`core/context.ts`：只留 user / assistant 的非隐藏行，从最新往前取到 8000 字符、单条 1500 字符封顶，附中/英框题与省略计数），塞进输入框草稿，由用户决定什么时候连着自己的问题一起发。

两条取舍：

- **不 resume、也不用 `session.history`。** 前者会把那一行变成后端上的活跃会话（还会撞上铁律 19 的删除限制），后者根本读不到存量会话。REST `/messages` 是只读的，和桌面端预取历史走同一条。
- **框题按界面语言本地化，记录原文不动。** 这是写给模型的普通文本，不依赖任何后端特性，网关升级也不会失效。

### `session.resume`

参数 `{session_id, omit_messages?, inline_images?}` → `LiveSessionSnapshot`（含 `messages`、`info`、`running`、`pending_approval`、`open_requests`、`todo_state`）。

`todo_state` = `{todos:[…], revision}`，与 `todo.updated` 同形，只在后端有持久化快照时出现
（`tool_progress._attach_todo_state`）。没这个键**不代表**清单为空，插件不能拿它清空面板。

### `prompt.submit`

参数 `{session_id, text, display_kind?, queued?}` → `PromptSubmitResult`：`{status: "streaming"|"queued"|"steered"|"redirected", user_row_id?}`。

**这是 fire-and-forget**：`status` 只表示后端已受理，回答内容靠事件流。超时不要设短（桌面端用 1800s）。

### `session.interrupt`

参数 `{session_id}` → `{status:"interrupted"|"not_interrupted"}`。停止按钮用。

### `approval.respond`（服务端请求的 RPC 版，备用）

参数 `{session_id, choice:"once"|"session"|"always"|"deny", request_id?, all?}` → `{resolved:int}`。

正常路径是回答服务端请求帧（§2.3），这条 RPC 只在丢帧后的补救路径上用。

### 斜杠命令

#### `complete.slash` — 补全

参数 `{text, session_id?, profile?}` → `{items: CompletionItem[], replace_from?: number}`。

`CompletionItem`: `{text, display, meta, kind?}`。`kind` 只在斜杠补全上出现，取值 `command` / `skill`。`replace_from` 是接受该项后从第几列开始替换。

`text` 传光标前的整段文本（含 `/`）。带 `session_id` 时技能补全绑定该会话的 profile 与工作区（项目级技能）。

#### `commands.catalog` — 全量目录

参数 `{}` → `CommandsCatalogResult`：

| 字段 | 说明 |
|---|---|
| `pairs` | `[name, description]` 列表 |
| `sub` | 子命令表 `{父命令: [子命令...]}` |
| `canon` | 别名 → 规范名 |
| `commands` | `{name: {argument_mode, desktop, desktop_subcommands}}` |
| `categories` | `[{name, pairs}]`，带分类的展示用 |
| `skills` | `{name: {usage, origin}}` |
| `skill_count` | 技能数量 |
| `warning` | 目录不可用时的说明 |

首屏渲染命令菜单用 `catalog`（一次拿全，本地过滤，输入 `/` 零延迟）；敲字后的精细排序用 `complete.slash`。

#### `command.dispatch` — 执行

参数 `{name, arg?, session_id?, profile?}` → `CommandDispatchResult`，`type` 决定客户端怎么处理：

| `type` | 带什么 | 客户端行为 |
|---|---|---|
| `exec` / `plugin` | `output` | 把 `output` 当系统提示显示 |
| `alias` | `target` | 用 `target` 当新命令再 dispatch 一次 |
| `send` | `message` / `display` / `notice` | 把 `message` 作为普通用户消息提交（渲染 `display`，不要渲染 `message`） |
| `prefill` | `message` / `notice` | 只填进输入框，不提交 |
| `skill` | `name` / `message` / `display` | 技能调用，同 `send` 但带技能名 |

### 模型与推理强度

#### `model.options` — 可选模型清单

参数 `{session_id?, explicit_only?, include_unconfigured?, refresh?}` → `{providers: ModelOptionProvider[], model, provider}`。

`ModelOptionProvider`: `{slug, name, models: string[], is_current, authenticated, key_env, warning, capabilities, pricing, ...}`。

#### `config.set` — 切换

**模型**：

```json
{"session_id":"<runtime id>","key":"model","value":"<model> --provider <provider>"}
```

- 加 ` --session` 后缀只影响本会话；不加则同时写 profile 默认。
- 返回 `confirm_required: true` + `confirm_message` 表示**这次切换没有发生**：`config.set` 什么都没写，客户端必须让用户确认后再带 `confirm_expensive_model: true` 原样重发同一个 `value`。`warning` 里通常是同一段文字（兼容旧客户端），不要再当独立提示显示一遍。
  - 这个标志名说的是「贵」，但网关把它当成通用的「用户已经同意」，触发的守卫有三类（`hermes_cli/model_selection_guards.py`，按顺序求值）：贵模型（`cost`）、会拿你的数据训练的供应商（`data_policy`）、**大上下文切换**（`context_cache`，会话已测上下文 ≥ `model.switch_context_confirm_tokens`，默认 100000，0 关闭——换模型会让下一次回复整段重读未命中的 prompt 缓存）。第三类就是「长对话中途换模型」弹确认的来源，与模型价格无关。
  - 确认后的重发可能再回 `deferred: true`（有 turn 在跑，切换排队到下一轮），两者可以同时出现。
  - 客户端契约：`confirm_message` 要进一个带「接受 / 取消」的阻塞对话框，不能只当提示打印——否则用户没有任何办法同意，切换永远落不下去。接受 = 带标志重发；取消 = 丢弃这次选择，会话仍用原模型。
- 返回 `deferred: true` 表示切换被排队到下一轮开始；**不要**立刻重查模型名（会读回旧值盖掉用户的选择），等 `session.info` 事件来同步。

**推理强度**：

```json
{"session_id":"<runtime id>","key":"reasoning","value":"<level>","scope":"session"}
```

`level` 取值（`hermes_constants.py::VALID_REASONING_EFFORTS`）：
`minimal` `low` `medium` `high` `xhigh` `max` `ultra`。`none` 不是档位而是「关闭」的哨兵值。

### 附件

| RPC | 参数 | 用途 |
|---|---|---|
| `file.attach` | `{session_id, path?}` 或 `{session_id, data_url?, name?}` | 把非图片文件放进会话工作区，返回 `@file:` 引用 |
| `image.attach` | `{session_id, path}` | 主机上可见的图片路径 |
| `image.attach_bytes` | `{session_id, content_base64?/data?, filename?, ext?}` | base64 上传（浏览器只能走这条，拿不到主机路径） |
| `pdf.attach` | `{session_id, path?/content_base64?, first_page?, last_page?}` | PDF 逐页渲染成 PNG 排队 |
| `clipboard.paste` | `{session_id}` | 取主机剪贴板里的图片 |
| `image.detach` | `{session_id, path}` | 撤销一张排队中的图片 |
| `complete.path` | `{word?, cwd?, session_id?}` | 路径 / `@` 引用补全 |

`FileAttachResult`: `{attached, name, path, ref_path, ref_text, uploaded}` —— `ref_text` 是插进输入框的那段 `@file:` 文本。

**附件如何进到模型，以及如何回到气泡**（0.22.5 实测）：

- **图片**（`image.attach_bytes`）由网关自己排队（`session["attached_images"]`），下一轮自动折进 prompt，客户端**不需要**把引用写进文本。`image.detach` 按主机路径撤销排队。
- **其它文件**（`file.attach`）只是把字节落进 `<session home>/attachments/` 并回一个 `@file:<workspace 相对路径>`。**模型看不到它，除非这段 `@file:` 出现在 `prompt.submit` 的 `text` 里**——所以插件把它追加在正文之后发送（`controller.send` 的 `modelText`），气泡上仍只显示用户写的句子。
- 发送后 `messages.content` 里会留下三段东西：`正文` + `@file:…` + `--- Attached Context ---` 页脚（`agent/context_references.py` 展开引用时写入，含整份文件内容与 token 计数）。页脚是给模型看的，桌面端 `title_generator` 也把它切掉。重开会话时 `core/attachments.ts::splitAttachmentRefs` 把前两段还原成「附件行 + 正文」，页脚丢弃——**不要**把它当聊天内容渲染。
- **图片的 ref 落在页脚之后**（0.22.5 实测，`tui_gateway/session_history.py::_build_persist_message_with_image_refs`）：持久化的 user 行形如 `正文` + `@file:…` + `--- Attached Context ---` 页脚 + `@image:<绝对主机路径>` + `[screenshot]`。所以「先按页脚切掉再找 ref」会把图片全删掉——`splitAttachmentRefs` 现在从页脚里**只**捞 `@image:` 行，正文里才捞 `@file:`。`[screenshot]` 是会话库对内联图片占位符的投影，既然图片已经作为附件行存在，它也一并丢弃。**「图片的 ref 是否被持久化」是后端的决定**（取决于当轮走的视觉路径），插件不能假设它一定在。
- **重新取回图片像素**：`GET /api/media?path=<主机绝对路径>` → `{data_url}`。要求路径落在 `<HERMES_HOME>/images`、`/screenshots`、`/cache` 之内，后缀在图片白名单内，且有大小上限；路由本身**在鉴权门后面**，所以 `<img src>` 直连会得到 401，必须走 `SDK.fetchJSON`（它带凭据）。气泡用它把重开会话里的图片还原成缩略图。
- **视频没有专门的 RPC**：`video/*` 与普通文件一样走 `file.attach`，因此重开会话只能拿回文件名，没有缩略图（本地刚发的那一版有 object URL）。
- **上传进度**：attach 走 JSON-RPC，单帧、**没有进度通道**。能测的只有「把 File 读成 base64」这一段（插件按 512 KiB 分片读并上报百分比），之后的 RPC 阶段只能说「正在上传」。远端仪表盘上耗时的正是后者，所以两段要分开显示，不要给一个假百分比。
- **还在 staging 的附件不能发**：它没有 `ref_text`，此时 `prompt.submit` 会送达文字、丢掉文件，而且界面上没有任何痕迹。`hasStaging()` 为此存在：Composer 拒发并提示，发送按钮同时显示忙碌态；`controller.send()` 返回 `false` 告诉页面**不要**清空托盘。
- **历史投影里没有附件，收据必须自己存**（0.22.5 实测，这是最坑的一条）：`session.resume` 的 `messages` 和 REST `GET /api/sessions/{id}/messages` **都是显示投影**，`tui_gateway/session_history.py` 会把 user 行的正文重写成用户打的字，`@file:` / `@image:` 行一条不留。带这些 token 的原始行（`messages.content`，`active = 0`，是给模型的信封）不在任何客户端可见的投影里。所以**重开的会话无法从后端恢复附件**。插件的做法是发送成功后按 `user_row_id` 写一条本地「收据」（`core/receipts.ts`，`localStorage`，键为 `hermes-bubbles-attachments:<profile>:<storedId>`），重开会话时用 `projectHistory(..., receipts)` 按 `row_id` 补回附件行。已知边界：收据只存在于写它的那个浏览器 + profile，换浏览器/清缓存就没了；收据修复之前发出的消息没有收据，不会凭空恢复。
- **气泡要显示路径**：`MessageAttachment.path` 是后端给的落盘位置（`file.attach` 的 `path`、`image.attach_bytes` 的 `path`；从 `@file:` 引用回来的行用引用值，那是工作区相对路径）。非图片附件在名字下面把它画出来（`data-hb="attachment-path"`，可选中复制）——只看文件名无法确认「我到底传上去没有」。

### 多会话

- `session.list` → `{sessions: SessionListRow[]}`，`SessionListRow` 见 §4。
- `session.resume {session_id}` / `session.activate {session_id}` → `LiveSessionSnapshot`。

`resume` 是「切过去」（重建或复用），`activate` 是「挂上但别关掉之前聚焦的那个」——多开会话用后者。

**一条 socket 上开多个会话是安全的**：后端把发过言的每个 socket 都加进对应会话的 fan-out（§2.2），事件带 `session_id`，按它分流即可。这也是去重闸门必须按会话分桶的原因。

### 用量与实时指标

`session.usage` → `Usage`（§7 同名字段）。桌面端状态栏读的就是这几个：

| 字段 | 展示 | 说明 |
|---|---|---|
| `context_used` / `context_max` | `12.3k/200k` | 上下文占用；`context_estimated` 为真时前面加 `~` |
| `context_percent` | `[▓▓░░] 6%` | 后端已 clamp 并取整 |
| `cache_hit_pct` | `87%` | 缓存命中率；没有缓存读取时后端不给这个字段 |
| `avg_tps` | `42 t/s` | 滚动输出速度；第一次调用完成前没有 |
| `total` / `input` / `output` | token 计数 | |
| `cost_usd` | 花费 | |

两个来源：`session.usage` 事件（`{usage}`，回合中途也会推）与 `message.complete` 的 `usage` 字段（权威终值）。另外 `session.info` 的 `info.usage` 在 resume 时带回。

**注意**：`session.usage` 是 `Usage` 的扩展（多一个 `credits_lines`），字段与事件里的一致。

## 5. 本插件用到的事件

事件名与 payload 见 `tui_gateway/contracts/events.py`。下表是插件实际消费的子集。

### 会话流

| 事件 | payload | 插件行为 |
|---|---|---|
| `message.start` | 无 | 开一个新助手气泡（streaming）。若上一轮还在 streaming，先封口 |
| `message.delta` | `{text, rendered?, verbose?}` | `text` 追加到当前 streaming 气泡；没有则惰性创建 |
| `message.interim` | `{text, already_streamed}` | 封口当前气泡（它已经通过 delta 可见了）。之后的新 delta 开新气泡 |
| `message.complete` | `{text, usage?, status?, error?, partial?, reasoning?, billing?, failure_reason?}` | 收尾：`status:"error"` 时标错误；`text` 只在**本轮**气泡没有正文时兜底（本轮气泡被尾部思考块封口了也算本轮，界碑是最后一条 user 行；不许越过它去并进上一轮的回答）；`streaming=false`；记 usage |
| `reasoning.delta` | `{text, verbose?}` | 追加到当前**思考块**（`ReasoningItem`，时间线尾部独立的 reasoning 条目；回复已开始时先封口那条回复） |
| `reasoning.available` | `{text, verbose?}` | 整块推理（非流式 provider），落在同一个思考块上。**0.22.2 实测有例外**：一轮结束时后端也把**最终回复原文**塞进这一帧（`_relay_thinking` 走的是 `reasoning.available`），紧跟其后的 `message.complete` 带同样的 `text`。所以文本与已上屏的回复相同时整帧忽略——否则回答会先变成一块「思考」，再被 `message.complete` 追加成第二个气泡 |
| `thinking.delta` | `{text}` | **不进时间线**。绝大多数是 spinner 重绘 |
| `session.usage` | `{usage}` | 更新上下文占用条 |
| `session.title` | `{session_id, title}` | 自动标题，更新会话列表 |
| `error` | `{message}` | 一条系统提示 |

### 工具

| 事件 | payload | 插件行为 |
|---|---|---|
| `tool.start` | `{tool_id, name, context?, args?, args_text?, preview?, labels?}` | 封口当前气泡与思考块，推一条 running 工具行 |
| `tool.complete` | `{tool_id, name, args?, duration_s?, result?, summary?, result_text?, inline_diff?, todos?, labels?}` | 按 `tool_id` 找到工具行，填结果，标 ok/error（`result.error` 只在其值为真时算失败） |
| `tool.generating` | `{name}` | 忽略（只是模型在吐参数） |
| `tool.output_risk` | `{tool_id, name, risk, findings, redacted}` | 在工具行下加一条风险提示 |
| `todo.updated` | `{todos:[{id, content, status, parent?}], revision}` | **整体替换**任务清单（`meta.todo`）。`revision` 单调，旧值丢弃 |

### 子代理（`delegate_task` 的每个子任务）

六个事件共用一套 payload（`tui_gateway/contracts/events.py:SubagentEventPayload`，生产者在
`tools/delegate_tool_progress.py::_ChildProgressRelay`）。**同一次 `delegate_task` 的所有子代理是一张卡**，
并发子代理只是这张卡上的多行。

| 事件 | 何时来 | 插件行为 |
|---|---|---|
| `subagent.spawn_requested` | `delegate_task` 接受了子目标，子代理还没启动 | 建卡片行，状态 `queued` |
| `subagent.start` | 子代理开始跑 | 该行 → `running` |
| `subagent.progress` | 子代理的工具名批处理（每 5 个一批） | 追加一行进度（保留最近 6 行） |
| `subagent.thinking` | 子代理的推理片段（隐藏推理时后端不给 `text`） | 只留尾部 240 字，一行预览 |
| `subagent.tool` | 子代理调了一个工具 | 更新 `lastTool`、`tool_count`，追加预览 |
| `subagent.complete` | 子代理结束（终态含 `completed/failed/error/timeout/interrupted`） | 该行 → 终态，填 `summary`、`duration_seconds`、`input/output_tokens`、`output_tail` |

公共字段：`goal` `task_count` `task_index`，以及可选的身份字段 `subagent_id` `parent_id`
`child_session_id` `delegation_id` `depth` `model` `toolsets`。

**聚合规则**（`src/core/reduce.ts::upsertSubagent`）：先按 `subagent_id` 找已有的行（每一帧都带它，
所以晚到的帧一定回到自己的行），再按 `delegation_id` 找同批次的卡，两者都没有的旧 emitter
则并进「最后一个还没收满、还没结束」的卡。全部子代理进入终态时把卡标为 `finishedAt`，
之后的新一批不会再并进去。

### 生命周期

| 事件 | payload | 插件行为 |
|---|---|---|
| `status.update` | `{kind, text}` | 底部状态行。`kind` 取值含 `status` / `lifecycle` / `compacting` / `goal` / `loop` / `heartbeat` / `process` |
| `notice` | `{...}` | 系统提示 |
| `session.info` | `SessionLiveInfo` | 刷新模型/运行状态 |
| `approval.cancelled` | `{session_id, stored_session_id, reason, cancelled_count, request_ids[]}` | 关掉这些 id 的审批卡（**全局广播**：外层 `session_id` 为空，会话 id 与 id 列表都在 payload 里） |
| `sessions.changed` | 无 session_id | 刷新会话列表（防抖） |

### 客户端本地（非后端）

这些是客户端自己造的，用来统一走同一条 handler 流：`gateway.reconnecting`、`gateway.protocol_error`、`gateway.closed`。

桌面通知不是协议的一部分：controller 把「回合结束」与「有审批/提问待回答」包成 `TurnNotice`
交给页面（`setNoticeSink`），页面按 `document.visibilityState` / `hasFocus` 与浏览器通知权限决定
是否调 `new Notification(...)`（`src/core/notify.ts` 定策略，`src/ui/notifier.ts` 碰 DOM）。
窗口在前台时不弹，这是唯一的行为约定。

## 6. 服务端请求（要插件回答）

| 方法 | params | 插件回答 |
|---|---|---|
| `approval` | `{session_id, request_id, command, description, choices:["once","session","always","deny"], allow_permanent?, allow_session?, smart_denied?, tool_name?}` | `{"choice":"once"}`，拒绝 `{"choice":"deny"}` |
| `clarify` | `{session_id, questions:[{qid,question,choices?,multi_select?}]}` | `{"answers":{"<qid>":"<choice>"}}`；取消 `{}` |
| 其他 | — | 回 `-32601`，让后端 fail fast 而不是等满超时 |

### 6.1 一条 socket 承载**所有会话**的请求

服务端请求的 `params.session_id` 是投递该请求的会话 runtime id（`tui_gateway/server_requests.py::ServerRequest.frame` 无条件带它）。
一个插件 socket 会收到所有已打开会话的请求，所以 `session_id` 是卡片归属的唯一依据：卡片只画在**它自己那个页签**的转写区里
（`src/core/cards.ts::cardsForTab`）。没有它时页面把卡片画在当前聚焦的会话里，于是在 A 会话问的问题出现在 B 会话，
两边都能看到、也都能点。

`session_id` 落到一个**没有打开页签**的会话时（页签被关掉、或另一个窗口开着它），卡片仍然要在唯一可用的那个转写区里可答——
后端还阻塞着，按铁律 7 不能回 `-32601`。

### 6.2 撤回

| 事件 | 作用域 | payload | 插件行为 |
|---|---|---|---|
| `request.cancel` | 会话内（外层 `session_id` 有值） | `{id, method, reason}` | 按 `id` 撤掉那张卡 |
| `approval.cancelled` | **全局广播**（外层 `session_id` 为空） | `{session_id, stored_session_id, reason, cancelled_count, request_ids[]}` | 按 `request_ids` 撤掉那批卡 |

`reason` 取值含 `timeout` / `interrupted` / `shutdown` / `resolved` / `session_closed`（`RequestCancelReason`）。
两者都必须在页面未挂载时暂存、重新挂载后补投，否则从 `pendingCards` 重放出来的卡片会活得比它对应的请求还久。

**重连恢复不靠这两条。** `session.resume` / `session.events.since` 会把仍未回答的请求放在 `open_requests` 里
（`tui_gateway/server_requests.py::open_requests`），后端按「刚到达」重新投递；插件目前不消费这个字段——
请求在断线期间撤回时靠 `request.cancel` 兜底，但断线期间**新发起**的请求要等 `session.resume` 回来才看得到。

## 6A. 会话改名 / 删除的写栅栏（0.22.5 起）

`PATCH` / `DELETE /api/sessions/{id}` 自 0.22.5 起要求乐观并发栅栏
（`hermes_cli/web_server_sessions.py::_mutate_session_request`）：

| 参数 | 位置 | 说明 |
|---|---|---|
| `request_id` | PATCH → body；DELETE → query | 每次用户动作一个新的幂等键。**复用会重放第一次的回执**，真正的第二次删除会变成 no-op |
| `expected_revision` | 同上 | 该行的 `runtime_revision`，乐观锁 |
| `expected_generation` | 同上 | 存储代次，snapshot 报 `null` 时不发 |

三个都不带 = `409 client_upgrade_required`（措辞故意像「升级 App」，实际是栅栏缺失）。
两个值从 `GET /api/sessions/{id}/mutation-snapshot` 读；**删会话必须在 `session.close` 之后读**，因为 close 本身会推进 revision。
`session.close` 返回后网关还没退休完，紧接着的写会被 `409 session_busy`（`MUTATION_GUARD_REFUSALS`）拒掉，需要带着新栅栏重试几次。
纯逻辑在 `src/core/mutation.ts`，重试在 `ChatController::mutateStoredSession`。


## 7. `TranscriptMessage` 投影

`session.history` / `session.create` / `session.resume` 返回的 `messages` 是后端 `_history_to_messages` 的显示投影：

| 字段 | 说明 |
|---|---|
| `role` | `user` / `assistant` / `tool` / `system` |
| `text` | 显示文本（tool 行没有） |
| `content` | tool 行的原始结果，**只有 `write_file` / `patch` / `skill_manage` 三个工具带** |
| `tool_call_id` | tool 行对应哪次调用 |
| `name` | tool 行的工具名 |
| `context` | tool 行的一行摘要（80 字符预览） |
| `args` | tool 行的完整参数 |
| `labels` | 桥接调用的结构化标签 |
| `row_id` | 持久化行号，rewind / 表情回应按它寻址 |
| `timestamp` | unix 秒 |
| `display_kind` | `hidden` 的要跳过；`skill_invocation` / `steer` 等有专门渲染 |
| `reasoning` | 助手行的推理侧车（`_HISTORY_ASSISTANT_DETAIL_KEYS`） |

`display_kind === "hidden"` 的行是面向模型的脚手架，**必须跳过**。

## 8. 已知陷阱

1. **重复投递**：见 §2.2。`message.delta` 重复会让气泡里出现两份字。
2. **`id` 类型判别**：数字 = 我们的请求的回应；字符串 = 服务端在问我们。
3. **runtime id ≠ stored id**。`session.create` 返回两个；`session.history` 两者都收；事件里带的是 runtime id。
4. **事件流是全局的**。一条 socket 收所有会话的事件，必须按 `session_id` 过滤。
5. **`message.complete` 的 `text` 可能为空**（已经流式发过了），不要用它覆盖已累积的文本，只做兜底。
6. **`message.interim` 之后还会有 delta**（模型在工具调用之间说话）。封口，不是结束。
7. **`status:"error"` 的 `message.complete`** 里 `partial:true` 表示 `text` 是要保留的已流式输出，错误在 `error` 字段。
8. **断线重连**：`gateway.ready` 的 `replay_epoch` 变了说明后端重启，本地缓存的 seq 水位必须清空，否则 `session.events.since` 会永远返回空。

## 核对清单（升级 hermes 后重跑）

```bash
cd "$LOCALAPPDATA/hermes/hermes-agent"
git log --oneline -1
# 1. 事件名还在不在
grep -oE '^event\("[a-z_.]+"' tui_gateway/contracts/events.py | sed 's/event("//;s/"//' | sort > /tmp/events-now.txt
# 2. 方法名还在不在
grep -oE 'method\("[a-z_.]+"' tui_gateway/contracts/*.py | sed 's/.*method("//;s/"//' | sort > /tmp/methods-now.txt
# 3. 服务端请求名
grep -oE 'server_request\("[a-z_.]+"' tui_gateway/contracts/*.py
# 4. 关键 payload 字段
grep -n "class StreamDeltaPayload" -A 8 tui_gateway/contracts/events.py
grep -n "class MessageCompletePayload" -A 22 tui_gateway/contracts/events.py
grep -n "class ToolStartPayload" -A 12 tui_gateway/contracts/events.py
grep -n "class ToolCompletePayload" -A 14 tui_gateway/contracts/events.py
grep -n "class TodoUpdatedPayload" -A 6 tui_gateway/contracts/events.py
grep -n "class SubagentEventPayload" -A 30 tui_gateway/contracts/events.py
grep -n "todo_state" tui_gateway/contracts/sessions.py
```

把结果与本文档 §4–§7 对照；有出入就改文档，再改代码。
