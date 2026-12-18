# ADR 0001：首版架构边界（ACP v1）

- 状态：Proposed（经 Issue #1 的 PR review 通过并合入 `main` 后生效）
- 日期：2026-12-19
- 对应 Issue：[#1 调研结论与架构边界（ADR）](https://github.com/klarkxy/bunny-acp-conductor/issues/1)
- 适用范围：Issue #2–#11 的实现与验收以本文为单一依据；协议事实以第 2 节列出的已核验来源为准。

## 0. 结论摘要

- **插件形态**：本地 MiniMax Code 插件，ID `bunny-acp-conductor`，显示名 `Bunny ACP Conductor`。首版由 **stdio MCP 工具面 + 通用 Skill** 组成；不包含 Mini App、Hook、Extension、子 Agent 或远程 MCP。
- **协议基线**：插件是 **ACP Client**，通过 JSON-RPC 2.0 over stdio 驱动外部 Agent 子进程。首版只支持 **ACP v1（`protocolVersion: 1`，稳定基线）**。`initialize` 发送 1；Agent 返回 2 或其他版本时关闭连接并返回 `protocol_version_unsupported`。首版不实现 ACP v2 Preview，不静默降级或升级，协议适配层为未来 v2 预留端口。
- **职责边界**：Bunny 是事项、任务、验收和总进度的唯一事实源；插件只保存 `Bunny item_id/task_id ↔ conductor_task ↔（agent profile，external session ID，turn）` 映射与外部运行状态。插件不读写 Bunny 的 `context.md`、`meta.json`，也不读取外部 Agent 的原生任务、记忆、会话文件或内部状态。
- **领域模型**：一个 conductor task 绑定一个外部 ACP 会话，可包含多个 turn；不同 conductor task 对应不同外部会话。任务状态固定为 `created / starting / running / cancelling / completed / cancelled / failed / interrupted / unknown`；`interrupted` 与 `unknown` 是不确定终态，prompt 不自动重放。
- **权限与安全**：`clientCapabilities` 发送空对象 `{}`，不声明 fs、terminal、elicitation 等能力；权限请求默认拒绝（fail-closed），只按 profile 的保守 allowlist 命中且只自动选择 `allow_once`；凭据由各外部 Agent CLI 自行管理；日志脱敏、stderr 限长。
- **持久化与并发**：插件自有数据目录（默认 `~/.bunny-acp-conductor/`，可用 `BUNNY_ACP_DATA_DIR` 覆盖）保存 `config.json`、原子写的状态快照、每任务 JSONL 事件日志、发送前固化的 turn 请求记录与终态结果。单数据目录由单活实例锁保证单写者；同一会话同一时刻最多一个 in-flight turn；幂等键持久化，重复调用不重发 prompt。
- **MCP 工具面**：`acp_list_agents`、`acp_create_task`、`acp_follow_up`、`acp_get_status`、`acp_wait`、`acp_list_events`、`acp_get_result`、`acp_get_transcript`、`acp_cancel_task`、`acp_health`，契约与幂等语义见第 10 节。

## 1. 背景与目标

Bunny 需要在自身会话之外，把具体实施任务派给本机已安装并已登录的外部编码 Agent，并可靠维护外部任务 ID 与 Bunny 事项、任务的映射。首版要覆盖创建与续派、状态回传、结果回收、取消，以及配套的权限边界、持久化、诊断与安全约束。

本 ADR 固化调研结论与架构边界，使后续每个实现 Issue 可以直接引用本文，不重复调研，也不把任务计划当成已验证的协议事实。

## 2. 调研来源与核验记录

**统一核验日期：2026-12-19。** 下列来源均在当日实际打开核对；仓库来源记录默认分支提交与提交日期，文档来源记录页面标注的修改日期（如有）。

| # | 来源 | 版本 / 提交 / 日期 | 核验要点 |
| - | - | - | - |
| 1 | ACP 官方文档 v1：overview、initialization、session-setup、prompt-turn、tool-calls、cancellation、error、security、transports、schema | 在线文档，2026-12-19 访问 | 稳定基线方法、能力协商、会话、prompt turn、取消、权限、错误码、stdio 成帧 |
| 2 | ACP 官方文档 v2：overview、migration、initialization、session-setup、prompt-lifecycle、cancellation、schema | 在线文档，2026-12-19 访问 | v2 为 Preview；prompt 响应语义、`state_update`、`session/load` 移除、`idempotencyKey`、能力重组 |
| 3 | ACP 仓库 README 与 releases | `agentclientprotocol/agent-client-protocol`；最新 release `schema-v1.39.0`（2026-12-16）；README 声明当前稳定协议版本为 `1` | 区分协议 `protocolVersion` 与 schema 制品版本 |
| 4 | Fei-Craft/Agent-Bridge | 提交 `50f154f21fb7df37aaf65dfa0883a8b771e91911`（2026-11-24），MIT，Python 3.11+ | 任务/会话/工具模型、ACP 适配、权限策略、持久化、失败诊断 |
| 5 | klarkxy/Agent-Bridge（旧快照） | 提交 `214cc6f781be0dd737fda3ef90ba7bac8cbb571e`（2026-10-06），Fei-Craft/Agent-Bridge 的 fork，MIT | 旧版 Task/Session 模型、任务归属元数据、内存态幂等绑定 |
| 6 | xiaohuzai/agent-bridge | 提交 `27139ec381aca62604add4c79afcd9f4e3030b42`（2026-11-12），MIT，Node ≥ 18 | ACP 双向适配、版本协商、权限串行化、resume/load 策略、v1 事件映射 |
| 7 | MiniMax Code 官方插件文档：Plugin Development and Submission Guide | 页面 `dateModified` 2026-12-18，2026-12-19 访问 | 能力类型、目录结构、Manifest、MCP 传输、包体与安全限制 |
| 8 | MiniMax Code 官方文档：Plugin Marketplace、MCP Servers、Bunny Overview、CLI Configuration | 2026-12-19 访问 | 插件能力说明、MCP 传输差异、Bunny 核心对象、数据目录约定 |
| 9 | 本机 MiniMax Code 内置 `plugin-creator` 参考 `references/local-plugin-v1.md` 与 `mcode plugin --help` | 本机安装版本，2026-12-19 核对 | 本地插件包规则、Manifest 必填字段、本机 CLI 子命令现状 |

### 2.1 ACP v1（稳定基线）已核对事实

来源：<https://agentclientprotocol.com/protocol/v1/overview.md>、<https://agentclientprotocol.com/protocol/v1/initialization.md>、<https://agentclientprotocol.com/protocol/v1/session-setup.md>、<https://agentclientprotocol.com/protocol/v1/prompt-turn.md>、<https://agentclientprotocol.com/protocol/v1/tool-calls.md>、<https://agentclientprotocol.com/protocol/v1/cancellation.md>、<https://agentclientprotocol.com/protocol/v1/error.md>、<https://agentclientprotocol.com/protocol/v1/security.md>、<https://agentclientprotocol.com/protocol/v1/transports.md>、<https://agentclientprotocol.com/protocol/v1/schema.md>；仓库 README：<https://github.com/agentclientprotocol/agent-client-protocol>。

- **稳定性**：ACP 仓库 README 声明 “The current stable ACP protocol version is `1`.”；schema 制品版本与线上 `protocolVersion` 分开，线上兼容性由 `initialize` 交换的 `protocolVersion` 决定。
- **通信模型**：JSON-RPC 2.0；方法为请求-响应，通知为单向。stdio 传输下，每条消息是一行 JSON，以换行符（`\n`）分隔且消息内部不得含换行；stdout 只允许合法 ACP 消息；stderr 可写 UTF-8 日志，客户端可捕获、转发或忽略。
- **`initialize`**：Client 必须发送其支持的最新协议版本与能力；Agent 必须返回选定的协议版本与自身能力，可返回 `agentInfo`、`authMethods`。若 Agent 返回的版本不是 Client 支持的版本，Client 应关闭连接并告知用户。未声明的能力一律视为不支持。协议版本是单一整数，只在破坏性变更时递增。
- **v1 客户端能力（可选）**：`fs.readTextFile`、`fs.writeTextFile`、`terminal`、`auth.terminal`、`elicitation`、`plan`、`session.configOptions.boolean`、`session.compaction`、`session.notices`、`subagents` 等；未声明即可不实现对应方法。
- **v1 Agent 能力**：`loadSession`（布尔）、`promptCapabilities`（`image`、`audio`、`embeddedContext`）、`mcpCapabilities`（`http`、`sse`）、`sessionCapabilities`（含 `resume`、`list`、`close`、`delete`、`options`、`title` 等）、`auth`（`logout`、`status`）。所有 Agent 必须支持基线会话方法 `session/new`、`session/prompt`、`session/cancel`、`session/update`；所有 Agent 必须支持 `text` 与 `resource_link` 内容块，其他内容块类型由 `promptCapabilities` 决定。
- **`session/new`**：参数 `cwd`、`mcpServers`；响应返回唯一 `sessionId`。
- **`session/load`**：仅在 `loadSession: true` 时可调用；参数 `sessionId`、`cwd`、`mcpServers`；Agent 必须通过 `session/update` 重放全部会话历史，重放完成后才响应 `{}`。未声明 `loadSession` 时不得调用。
- **`session/resume`**：仅在 `sessionCapabilities.resume` 存在时可调用；参数 `sessionId`、`cwd`、`mcpServers`；恢复会话上下文但不重放历史，就绪后响应 `{}`。
- **`session/prompt`**：参数 `sessionId`、`prompt: ContentBlock[]`；v1 中该请求的响应标志一次 prompt turn 结束，响应携带 `stopReason`：`end_turn`、`max_tokens`、`max_turn_requests`、`refusal`、`cancelled`。Client 必须按已协商的 `promptCapabilities` 限制内容块类型。
- **`session/update`**：Agent 发送的通知，`params.update.sessionUpdate` 标识变体；v1 列出的变体包括 `user_message_chunk`、`agent_message_chunk`、`agent_thought_chunk`、`subagent_update`、`session_message`、`session_message_chunk`、`tool_call`、`tool_call_update`、`plan`、`plan_update`、`plan_removed`、`available_commands_update`、`current_mode_update`、`config_option_update`、`session_info_update`、`usage_update`、`notice`、`compaction_update`、`compaction_summary_chunk`。更新不限于活跃 turn 期间（例如会话创建后、`session/load` 重放时）。
- **`session/cancel`**：Client 可随时发送的通知，参数 `sessionId`。Client 应在发送时把当前 turn 未完成的 tool call 预标记为 `cancelled`，并且**必须**对所有待处理的 `session/request_permission` 返回 `cancelled` outcome。Agent 应尽快停止模型请求与工具调用，在停止操作并发出待发更新后，必须对原 `session/prompt` 请求返回 stopReason `cancelled`。
- **`session/request_permission`**：Agent 可在执行 tool call 前向 Client 发起；参数含 `sessionId`、`toolCall`（`ToolCallUpdate`）与 `options`（`optionId`、`name`、`kind`）。响应 `outcome` 只能是 `selected` + `optionId`，或 `cancelled`。选项 `kind` 取值：`allow_once`、`allow_always`、`reject_once`、`reject_always`。文档允许 Client 按用户设置自动允许或拒绝；自动批准不应只依赖 `title` 或选项 `name`；`allow_always` / `reject_always` 的记忆由 Agent 持有。示例中的 `toolCall` 只带 `toolCallId`，完整信息可能在先前的 `tool_call` 更新中。
- **通用取消**：`$/cancel_request` 通知可按 `requestId` 取消某个请求；收到方必须对原请求给出合法的取消结果（如 prompt 的 `cancelled` stopReason 或权限的 `cancelled` outcome）或错误 `-32800`。
- **错误码**：`-32700` Parse error、`-32600` Invalid request（含初始化前的其他请求）、`-32601` Method not found（含收到未声明能力的方法）、`-32602` Invalid params、`-32603` Internal error、`-32800` Request cancelled、`-32000` Authentication required、`-32002` Resource not found。未知会话（包括对不存在会话调用 `session/prompt`、`session/load`、`session/resume`）应返回 `-32002` 并在 `data.sessionId` 带上请求的 ID。
- **安全**：Agent 以其进程权限运行，ACP 本身不做沙箱；权限请求是建议性的，由 Agent 负责遵守决定；`clientInfo` 与 `agentInfo` 为自报信息，不应用于安全决策；Agent 产出的所有字符串、URI、路径视为不可信，包括重放内容；凭据不应放进 `_meta`。

### 2.2 ACP v2（Preview）已核对事实与处理结论

来源：<https://agentclientprotocol.com/protocol/v2/overview.md>、<https://agentclientprotocol.com/protocol/v2/migration.md>、<https://agentclientprotocol.com/protocol/v2/initialization.md>、<https://agentclientprotocol.com/protocol/v2/session-setup.md>、<https://agentclientprotocol.com/protocol/v2/prompt-lifecycle.md>、<https://agentclientprotocol.com/protocol/v2/cancellation.md>、<https://agentclientprotocol.com/protocol/v2/schema.md>。

- **状态**：v2 migration 文档明确写道 “v2 as a whole is in Preview: it is ready to build on, and it is not frozen.” 文档建议实现方按连接协商版本并同时保留 v1 支持；这是对实现方的建议，本 ADR 决定**首版只实现 v1**，并保留适配层边界。
- **与首版边界直接相关的差异**：
  - `session/prompt` 响应在 v2 只表示用户消息已插入（返回 `messageId`），前景工作的进度与完成改由 `session/update` 的 `state_update` 通知报告，stopReason 也移到 `state_update`。
  - `session/load` 被移除，改用 `session/resume` 加可选 `replayFrom`；`session/resume` 成为基线必需；`session/list`、`session/close` 成为必需。
  - Client 的 `fs/*`、`terminal/*` 与 `session/set_mode` 被移除；能力结构重组为 `capabilities` + `info`，支持标记改为对象。
  - `session/prompt` 新增可选 `idempotencyKey`（1–255 字符）；v2 定义请求重试分类（Idempotent / Keyed / Duplicating / Not retried）。
  - 版本协商失败使用 `-32022`（Unsupported protocol version）并带 `requested` / `supported` 数据。
- **处理结论**：首版向 Agent 只声明 `protocolVersion: 1`；不发送 v2 参数（例如 `idempotencyKey`、`replayFrom`、`capabilities`/`info`）；收到 v2 版本响应按第 7.3 节拒绝。持久化字段不依赖 v2 语义，未来 v2 适配器只需把 v2 事件归一化进同一领域模型。

### 2.3 agent-bridge 调研结论

| 仓库 | 模型与工具 | 权限与恢复 | 对本项目的影响 |
| - | - | - | - |
| Fei-Craft/Agent-Bridge | Coordinator 通过 MCP 调 worker。核心实体：`Session`（`session_id`、`agent`、`cwd`、`native_session_id` 即 ACP sessionId、`proc_state`、`turns`）与 `Task`（`task_id`、`session_id`、状态 `queued/running/completed/failed/cancelled`、`stop_reason`、结果文本、变更文件、`failure`）。工具：`list_agents`、`set_preferences`、`dispatch_task`、`invoke_agent`、`wait_task`、`check_task`、`get_result`、`get_transcript`、`cancel_task`、`list_sessions`、`end_session`。ACP 适配器基于 Python `acp` SDK。 | `_BridgeClient.request_permission` 由 Bridge 作为唯一审批者，策略 `allow_once`（默认）/ `allow_always` / `deny`；`fs/*` 与 `terminal/*` 客户端方法直接报错禁用，elicitation 返回 decline。`ensure_session` 在旧进程失效后用 `native_session_id` 调 `session/load` 或 `session/resume`，失败时回退 `session/new` 并发警告（上下文丢失）。`run_turn` 失败带 `prompt_may_have_been_sent` 与限长 stderr 摘要；文档声明从不自动重放失败 prompt。`cancel` 发送 `session/cancel`，等待宽限后回收子进程。状态持久化到 `~/.agent-bridge/state.json`（文件锁 + 原子写）。最新代码把 `request_id` 绑定写入 `state.json` 并在启动时读回，但其 MCP 工具说明仍写 “Bindings are lost on restart”，存在文档与实现不一致。 | **沿用**：Session/Task/Turn 分层、`native_session_id` 作为 ACP 会话绑定、结果/transcript 分页、有界 `wait_task`、取消后宽限回收、`prompt_may_have_been_sent` 思想、禁用 fs/terminal。**不沿用**：默认 `allow_once` 权限策略（改为默认拒绝）、`session/load` 失败静默 `session/new` 回退（改为明确 `session_unresumable`）、仅实例内/文档不一致的幂等绑定（改为持久化幂等键）、Hub/云 worker/配额/模型切换等扩展面。 |
| klarkxy/Agent-Bridge（旧快照） | 与 Fei-Craft 同期结构一致；`dispatch_task` 描述为 “Start an external TaskNode turn”，Task 增加 `request_id`、`task_key`、`task_mode`、`write_paths`、`workspace_mode`、`base_revision`、`error_details`、`cancel_reason`、`files_changed_provenance` 等归属与诊断字段；工具说明写明这些是归属元数据而非 OS 沙箱。 | `request_id` 仅保存在实例内存 `_requests`，重启后丢失；工具说明要求重试时使用相同 UUID 与原参数，不同参数拒绝。权限由适配器统一选择，快照中未提供 fail-closed 策略。 | 说明“任务归属/诊断字段”在旧实现里是可选扩展；本项目首版只保留映射与运行必需字段，把幂等绑定改为持久化，把诊断固化为统一错误结构。 |
| xiaohuzai/agent-bridge | 同一个 bridge 有三扇门：HTTP+SSE（v1）、WebSocket `/acp`、stdio `agent-bridge acp`。在 ACP 门前它扮演 **ACP Agent** 面向编辑器客户端；内部 `adapters/acp-stdio.mjs` 又作为 **ACP Client** 拉起任意 ACP CLI（claude-agent-acp、codex-acp、gemini、opencode 等）。设计文档记录：ACP front 只声明 protocolVersion 1，v2 仍是 tracking RFD、不承诺；内部事件映射到 v1 `session/update`、`session/request_permission`、`session/prompt` 的 stopReason；悬空权限在取消/子进程死亡时回 `cancelled`。`acp-stdio.mjs` 注释记录 2026-09-07 起对 codex-acp 1.10.0、claude-agent-acp 0.75.1、pi-acp、gemini、qoder 的实机观察：这些 Agent 均返回 protocolVersion 1；适配器备注称其请求 2 并接受 1 或 2；部分 Agent 会并行发多个权限请求，因此适配器串行化；`session/resume` 被拒（`-32601`）时回退 `session/load`。 | 权限请求由编辑器侧客户端决定，适配器转发并在取消时回 `cancelled`；`clientCapabilities: {}`；进程重启后优先 `session/resume`，被拒则 `session/load`；`session/new` 响应返回真实 sessionId。 | **沿用**：通用 ACP 适配器作为独立层、版本协商显式拒绝未知版本、能力未声明不调用、取消时对 pending 权限回 `cancelled`、`resume` 失败后可尝试 `load` 的思路。**不沿用**：请求 2 并接受 1–2 的协商（本项目只请求 1 且只接受 1）、把权限转交人工 UI（首版无 UI，改为 fail-closed）、HTTP/WS 多入口与内置 agent 壳分发。其注释中的 Agent 行为仅作第三方实机观察，不当作协议规范。 |

### 2.4 MiniMax Code 官方插件文档核对

来源：<https://agent.minimax.io/docs/code/agents/plugin-submission.md>（页面 `dateModified` 2026-12-18）、<https://agent.minimax.io/docs/code/agents/plugins.md>、<https://agent.minimax.io/docs/code/agents/mcp.md>、<https://agent.minimax.io/docs/bunny/overview.md>、<https://agent.minimax.io/docs/cli/configuration.md>；本机 `plugin-creator` 参考 `references/local-plugin-v1.md` 与 `mcode plugin --help`。

- **能力类型**：官方提交指南列出 Skill、MCP、App 三类能力。Skill 位于 `skills/<skill-name>/SKILL.md`；MCP 通过插件内 `*.mcp.json` 声明；App 通过 `*.app.json` 声明 MiniMax Connector provider，用于需要 OAuth、用户 API key 或平台托管凭据的远程 MCP。插件可只含一种或组合多种能力，至少一种。当前第三方提交不接受 `hooks` 字段、Hook JSON 或 Extension（`hooks.json` 里的 `modules`）；本地桌面版另有 subagent、Hook、Extension、外观等能力。**首版只用 Skill + MCP**；`apps` 为空数组，因为本插件不接远程 Connector，也不需要在插件里保存任何凭据。
- **Manifest**：入口为 `.minimax-plugin/plugin.json`。字段要求：`schemaVersion: 1`；`name` 为小写机器名，最长 80 字符、以字母开头，可用数字及 `._-` 作分隔符；`version` 为 SemVer；`description`；`author`；`icon` 为包内相对路径（小写 `.png/.jpg/.jpeg/.webp`）；`category` 取固定列表（含 `Code`）；`exampleQueries` 0–3 条；`apps`、`mcpServers`、`skills` 用包内相对路径，未使用的能力保留空数组；不要添加 `deliveryTargets`、`installationPolicy`、`listed` 或排序字段。本机 `local-plugin-v1.md` 还要求 `author`、`icon`、`category`、`exampleQueries`、`apps`、`mcpServers`、`skills` 为必填顶层字段（`displayName`、`darkIcon`、`agents`、`hooks`、`$schema` 可选）。`name` 与 MCP server 名须匹配 `^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$`。
- **目录与路径**：ZIP 根或 GitHub 选定子目录直接包含 `.minimax-plugin/plugin.json`，不套额外顶层目录。文件名与路径仅允许 ASCII 字母、数字、点、下划线、连字符，统一用 `/`；文本 UTF-8 无 BOM；JSON 必须为对象且不得有重复键。拒绝符号链接、硬链接、Git LFS 指针、Git 子模块、`preinstall/install/postinstall` 安装脚本、平台专属原生二进制以及依赖可执行位的文件；可移植脚本需通过显式解释器运行。
- **MCP 传输**：插件包内 `*.mcp.json` 支持 `stdio`、`streamable-http`、`sse`，不支持 `http` 别名；本地 MCP 配置界面则支持 `stdio`、`http`、`streamable-http`、`sse`。`stdio.command` 必须是 PATH 中可解析的解释器或可执行文件名，不能包含路径分隔符；包内脚本用相对路径写在 `args` 里。`timeout` 为单次工具调用超时，单位毫秒；省略时使用运行时默认值。远程 MCP 必须使用真实稳定的 HTTP(S) 地址；不要在任何文件、`headers`、`env` 中放入密钥或用户凭据。文档建议插件 MCP 优先 `streamable-http`（用于需要远程分发的场景）。
- **包体与安全限制**：原始 ZIP ≤ 64 MiB；ZIP 条目（含目录）≤ 2,048；普通文件 ≤ 1,024；单文件解压后 ≤ 16 MiB；全部普通文件解压总和 ≤ 64 MiB；完整路径 ≤ 512 字节、单段 ≤ 128 字节、路径深度 ≤ 16 段。拒绝路径穿越、绝对路径、反斜杠、Unicode 文件名、大小写冲突、Windows 保留名、特殊文件、加密 ZIP。包内不得含 OAuth 凭据、访问令牌、刷新令牌、client secret、API key 等任何密钥。
- **Skill**：位于 `skills/<skill-name>/SKILL.md`，YAML frontmatter 的 `name` 必须等于目录名，`description` 非空；运行时以 `<plugin-name>:<skill-name>` 暴露。Skill 正文写可执行的通用方法。
- **本机加载与校验现状**：本地插件放在 `<data-dir>/plugins/<plugin-directory>/`，桌面端自动扫描并校验包声明；`mcode plugin` CLI 现有子命令为 `list / add / remove / enable / disable / marketplace`。官方文档未给出独立的离线 “validate” 子命令，因此实现 Issue #2/#11 需在 PR 中记录实际使用的校验方式（本地加载扫描 + 包结构/Manifest 自检 + `mcode plugin list` 输出）。
- **Bunny 对象模型**（<https://agent.minimax.io/docs/bunny/overview.md>）：Bunny 在 MiniMax Code 桌面端运行，以 Item（工作主题）、Task（一次具体派发，结束后自动归档）、Materials（产物）组织工作；Bunny 负责分派、检查结果与关键操作确认。这与本 ADR 的职责划分一致：事项/任务/验收归 Bunny，插件只做外部会话映射与执行代理。
- **数据目录**：MiniMax Code 默认数据根为 `~/.minimax`（可用 `MINIMAX_DATA_DIR` 覆盖），存放配置、会话、日志、插件、技能等；本插件自有运行数据必须放在自己的数据目录，不写 MiniMax Code 内部状态文件。

### 2.5 有歧义或未验证的事实

1. **v1 文档未标注页面级协议修订号**：站点只区分 `/protocol/v1/` 与 `/protocol/v2/`；协议兼容性以 `protocolVersion` 整数为准，schema 制品版本（如 `schema-v1.39.0`）只表示制品版本。
2. **v2 处于 Preview**：文档明确“未冻结”。本 ADR 只记录影响边界的关键差异，不把 v2 细节当作首版契约。
3. **部分第三方 Agent 的能力行为与文档不一致**（来自 xiaohuzai 注释的实机观察）：例如声明或文档层面的 `session/resume` 可能返回 `-32601`，部分 Agent 会并行发多个 `session/request_permission`。首版按能力位决定是否调用，并对 `resume`/`load` 的方法错误做有边界的兼容处理（第 7.4 节），真实兼容矩阵由 Issue #10 实测记录。
4. **`session/request_permission` 的 `toolCall` 可能只带 `toolCallId`**：示例只含 ID，完整 `kind`、`locations` 可能出现在先前 `tool_call` 更新中。allowlist 匹配必须使用会话内已缓存的 tool call 信息；缓存缺失时按未命中处理。
5. **fail-closed 拒绝时的 outcome 选择**：v1 schema 的响应只有 `selected` 或 `cancelled`。当 Agent 只提供允许类选项、没有拒绝类选项时，插件选择返回 `cancelled` outcome；文档没有完整规定 Agent 收到非取消场景的 `cancelled` 权限响应后是否继续 turn，因此插件只记录事件并继续观察到 `session/prompt` 终态。
6. **Agent-Bridge 最新版的幂等说明与其实现不一致**：最新 Fei-Craft 代码将 `request_id` 绑定持久化到 `state.json`，而 MCP 工具说明仍称重启丢失；旧快照 klarkxy/Agent-Bridge 的绑定确实只在内存。本项目以自身持久化幂等键契约为准，不以 Agent-Bridge 文档或实现作为幂等保证。
7. **本地插件 MCP server 的运行环境细节**：官方文档说明 stdio `command` 取 PATH、`args` 相对包内脚本、`timeout` 毫秒；未明确说明 MCP 子进程的默认 cwd、是否注入插件数据目录环境变量、Node 最低版本。首版按“相对 `args` 以包根解析、数据目录由 `BUNNY_ACP_DATA_DIR` 或默认目录确定”设计，并要求实现 Issue #2 在本机实测并记录。
8. **官方离线校验命令**：官方提交指南描述服务端脚本校验，本机 `mcode plugin` 只提供安装/启停/列表/市场子命令；本地自动扫描的诊断信息与自检脚本需在实现阶段补充记录。
9. **MiniMax Code 官方文档的 `skills.md` 页面为空**（<https://agent.minimax.io/docs/code/agents/skills.md> 仅标题、无正文）：Skill 规范以插件提交指南第 4 节与本机 `local-plugin-v1.md` 为准。

## 3. 首版范围与非目标

### 3.1 首版范围（In scope）

- ACP v1 连接层：按 profile 启动/复用外部 Agent 子进程，JSON-RPC 2.0 over stdio 成帧，`initialize`、能力协商、`session/new`、`session/load`、`session/resume`、`session/prompt`、`session/update`、`session/cancel`、`session/request_permission`、错误与超时映射。
- Agent profile 配置模型与启动前校验：命令、参数、环境变量白名单、允许的 cwd 根、权限 allowlist、取消宽限期、准备阶段总时限、并发上限。
- 领域模型、持久化映射、幂等键、单任务单 in-flight turn、崩溃恢复、事件流与终态结果固化。
- MCP stdio 工具面（10 个工具）、统一响应/错误结构、通用 Skill。
- fail-closed 权限策略与 allowlist、最小 `clientCapabilities`、未支持方法的明确协议错误。
- 取消、宽限期强制终止本插件拥有的子进程树、结果/transcript 分页、诊断信息、日志脱敏与 stderr 限长。
- 自动化测试（fake ACP agent）与真实 ACP Agent 联调（Issue #10 记录兼容矩阵）。

### 3.2 首版非目标（Out of scope）

- **ACP v2 Preview 实现**：只在连接层预留版本适配器接口；不发送 v2 参数，不解析 v2 结果结构，不自动尝试 v2。
- **外部 Agent 支持矩阵定稿**：由 Issue #10 实测并记录到兼容矩阵；本 ADR 只定行为边界。
- **Mini App、审批 UI、状态条/面板 Extension、Hook、子 Agent**：首版没有人工交互界面，也不通过 Hook 改宿主行为。
- **远程 MCP、HTTP/SSE 服务端、常驻 Hub/Daemon、云端 Agent、跨机器同步**：首版是单机本地 stdio 插件。
- **Client 侧 fs/terminal/elicitation 能力与 `auth.terminal`**：不声明、不实现；凭据与登录由外部 Agent CLI 自行管理。
- **向外部 Agent 注入 MCP servers**：`session/new`、`load`、`resume` 的 `mcpServers` 固定传空数组 `[]`。
- **外部 Agent 原生任务、记忆、内部状态的同步或读取**：不解析其配置、数据库、会话文件、日志或私有协议。
- **自动路由、自动切换 Agent、自动重试/自动重放 prompt、自动验收/质量评分**：均归 Bunny 决策或后续版本。
- **turn 级停滞/墙钟超时自动取消**：首版不启用（Issue #9 的可选项按本 ADR 裁定为首版不做）；只保留准备阶段总时限 `setup_timeout_ms`、取消宽限期 `cancel_grace_ms` 与固定强制终止时限。
- **凭据存储与认证流程**：插件不保存、不注入凭据，不调用 `authenticate`；需要认证时返回可读错误。
- **安装/启用插件、修改 MiniMax Code 配置、发布 Release 或上架**：属于后续人工/发布步骤，Issue #1 不执行。

## 4. 职责边界

| 角色 | 负责 | 不负责 |
| - | - | - |
| **Bunny / 主 Agent** | 事项简报（`context.md`）、元数据（`meta.json`）、任务拆解、验收标准、总进度；决定派给哪个 agent profile、使用哪个 cwd 与提示词；调用 MCP 工具；根据插件返回的状态、事件、结果、诊断写回简报并做验收；发起人工确认与合入。 | 不直接用私有协议/内部文件驱动外部 Agent；不依赖插件判断任务是否通过；不要求插件写入或解释 `context.md`、`meta.json`。 |
| **Bunny ACP Conductor 插件** | 作为 ACP Client 维护外部 Agent 子进程与连接；按 profile 校验命令、环境、cwd、权限策略；维护 `conductor_task`、外部会话绑定、turn、事件、结果与幂等映射；归一化 ACP 事件；执行 fail-closed 权限；取消与子进程收尾；提供 MCP 工具与 Skill；保存插件自有运行数据。 | 不生成业务任务内容，不做质量验收或结论判断；不自动选择 Agent；不读写 Bunny 事项文件或 MiniMax Code 内部状态；不保存第三方凭据；不解析外部 Agent 原生状态。 |
| **外部 ACP Agent** | 提供 ACP v1 端点；执行 prompt、工具调用、模型请求；管理自身登录态与凭据；管理自身原生会话、任务、记忆和文件修改；通过 `session/update`、权限请求、`session/prompt` 响应与错误报告结果。 | 不负责向 Bunny 同步原生任务或记忆；不保证在 ACP 之外暴露内部状态。 |

**映射与基数**：

- 1 个 Bunny item 包含 N 个 Bunny task；1 个 Bunny task 可关联多个 conductor task（不同 Agent profile 或不同尝试）。
- 1 个 conductor task **恰好绑定 1 个外部 ACP 会话**（`external_session_id`），可依次包含多个 turn。
- **不同 conductor task 必须对应不同外部会话**；插件永不复用其他 conductor task 的会话，也不在同一 conductor task 下静默新建第二个外部会话。
- 插件只使用 ACP 协议暴露的信息（`initialize` 的版本、能力、`agentInfo`、`authMethods`；`session/update`；权限请求；`session/prompt` 响应与错误）以及本插件自己采集的进程诊断（退出码、限长 stderr）。不假设 ACP 会自动同步外部 Agent 的原生任务、记忆或内部状态；能力缺失时返回明确错误或降级记录。

## 5. 领域模型

所有时间为 ISO-8601 UTC（毫秒精度）。插件生成的 ID 使用带前缀的 UUIDv4（或同熵随机 ID）：`ct_`（conductor task）、`trn_`（turn）、序号（事件）、`req_`（请求关联）；外部 `sessionId` 与 Bunny 标识保持不透明、按原字符串精确比较。

| 实体 | 主键与关系 | 关键字段 | 说明 |
| - | - | - | - |
| **BunnyRef** | 逻辑引用；`bunny_item_id` + `bunny_task_id` | 两个不透明非空字符串（各 ≤ 128 字符，禁止控制字符） | 由 Bunny 提供；插件不解析、不生成、不映射到文件路径。 |
| **AgentProfile** | `profile_id`（配置内唯一） | `display_name`、`command`、`args[]`、`env_passthrough[]`、`env{}`、`allowed_cwd_roots[]`、`permission`、`cancel_grace_ms`、`setup_timeout_ms`、`max_concurrent_turns` | 用户维护在 `config.json`，随插件包提供示例；启动前整体校验。凭据不写入 profile。 |
| **ConductorTask** | `task_id` 主键；`(bunny_item_id, bunny_task_id, idempotency_key)` 不是 task 行上的唯一约束（唯一性由 `CreateIdempotencyIndex` 承担） | `bunny_item_id`、`bunny_task_id`、`agent_profile_id`、`cwd`、`idempotency_key`（创建时的原始键，保留作历史记录）、`request_fingerprint`、`status`、`current_turn_id`、`prompt_delivered`、`last_event_seq`、`cancel_requested_at`、`created_at`、`updated_at`、`last_error`、`superseded_by_task_id` | 一个 conductor task 绑定一个外部会话，可顺序执行多个 turn。`prompt_delivered` 是 task 级投递事实投影（`false`/`true`/`unknown`），唯一来源是 `current_turn_id` 对应 Turn 的 `prompt_delivered`，随 turn 状态转换同步写入；未终态取值：当前 turn 为 `prepared` 时 `false`，为 `dispatching`/`dispatched` 时 `unknown`；无 turn 的防御性残留为 `null`，恢复置 `failed` 时同步写为 `false`。`superseded_by_task_id` 方向为**旧 task → 新 task**，仅安全替代产生的历史 task 设置；被替代旧 task 保留原终态与原 `idempotency_key` 仅作历史字段，不参与当前幂等索引，不占并发槽位。 |
| **CreateIdempotencyIndex** | 唯一键 `(bunny_item_id, bunny_task_id, idempotency_key)` → 当前 `task_id` | `bunny_item_id`、`bunny_task_id`、`idempotency_key`、`task_id`、`request_fingerprint`、`updated_at` | 独立的“当前创建幂等索引”，是创建幂等唯一性的唯一承载。新建时与 task、首 turn 同事务写入；安全替代时原子把同键映射从旧 task 改指向新 task，旧 task 不再被索引；按 Bunny 标识查询/清理以索引当前指向为准。 |
| **ExternalBinding** | `task_id` 主键且外键 1:1 | `external_session_id`、`agent_profile_id`、`cwd`、`protocol_version`（恒为 1）、`agent_info`、`capabilities_snapshot`（`load_session`、`session_resume`、`prompt_capabilities`）、`last_turn_seq`、`created_at` | 外部会话 ID 只来自 `session/new` 响应；恢复能力来自最近一次 `initialize` 能力位。 |
| **Turn** | `turn_id` 主键；`(task_id, seq)` 唯一 | `task_id`、`seq`（从 1 递增）、`external_session_id`、`idempotency_key`（同 task 内唯一）、`jsonrpc_request_id`（仅当前连接有效）、`prompt_sha256`、`prompt_bytes`、`prompt_summary`（脱敏限长）、`phase`（`prepared` / `dispatching` / `dispatched` / 终态）、`outcome`、`stop_reason`、`prompt_delivered`（`false` / `true` / `unknown`）、`error`、`started_at`、`dispatching_at`、`dispatched_at`、`finished_at`、`forced_cancel` | prompt 在发送前先持久化 `prepared`；写入任何字节前先持久化 `dispatching`（不可逆提交点）；写入 stdin 完成后持久化 `dispatched`。`forced_cancel` 仅在终态 `cancelled` 时有效：`true` 表示 Agent 未以 stopReason `cancelled` 确认、由插件终止自有子进程（含 `created`/`starting` 预派发取消、重启恢复的 `cancelling`+`prepared` 与 `running` 宽限期超时），`false` 表示 Agent 明确确认取消；其他终态为 `null`。未终态阶段 `prompt_delivered` 取值与 task 投影一致：`prepared` 为 `false`，`dispatching`/`dispatched` 为 `unknown`；终态按结果更新。 |
| **Event** | `(task_id, seq)` 单调递增 | `seq`、`ts`、`turn_id`（可为空）、`type`、`payload`、`replay`（是否为 `session/load` 重放）、`late`（是否 turn 终态后到达）、`truncated`、`unknown` | 游标即 `seq`；未知 `sessionUpdate` 以 `unknown_update` 原样存档（限长）；迟到事件 `turn_id=null`、`late=true`。 |
| **TurnResult** | `(task_id, turn_id)` 1:1 | `outcome`、`stop_reason`、`output_text`、`tool_calls[]`（ID、名称/类型、状态、涉及路径摘要）、`usage`、`duration_ms`、`diagnostics`、`finalized_at` | 仅在 turn 终态固化、此后不可变；重复读取结果一致。 |
| **PermissionAudit** | 记录为事件 | 请求摘要（`toolCallId`、`kind`、限长 `title`、`locations` 前缀）、命中规则 ID 或 `default_deny`、决策（选中 `optionId`/`kind` 或 `cancelled`）、task/turn、时间 | 不记录完整命令与敏感内容；用于审计与结果诊断。 |

### 5.1 Agent Profile 配置字段

`config.json`（用户数据目录）保存 `schemaVersion`、`settings` 与 `profiles`。每个 profile 字段：

| 字段 | 类型与约束 | 默认 / 说明 |
| - | - | - |
| `profile_id` | 小写标识，匹配 `^[a-z][a-z0-9._-]{0,63}$` | 配置内唯一，MCP 工具用 `agent_profile_id` 引用。 |
| `display_name` | 非空字符串 ≤ 128 字符 | 展示用。 |
| `command` | 非空字符串；可执行文件名或绝对路径 | 以 `shell: false` 直接启动，不经过 shell 解释。 |
| `args` | 字符串数组 | 例如 `["acp"]`；原样传给进程。 |
| `env_passthrough` | 字符串数组（环境变量名） | 从插件进程环境按名复制给子进程；值为敏感数据，不落盘、不写日志。 |
| `env` | 对象（字符串→字符串），可选 | 仅放非敏感常量（如代理地址）；所有值注册进脱敏表；禁止放密钥。 |
| `allowed_cwd_roots` | 非空绝对路径数组 | 会话 `cwd` 经规范化（解析符号链接）后必须位于其中任一目录内。 |
| `permission` | `{ "default": "deny", "allow": [rule...] }` | `default` 首版只接受 `"deny"`；每条 rule 见第 8 节。 |
| `cancel_grace_ms` | 整数，1,000–300,000 | 默认 10,000；取消被接受后后台等待 Agent 以 `cancelled` stopReason 确认的上限；不阻塞 `acp_cancel_task` 返回。 |
| `setup_timeout_ms` | 整数，1,000–90,000 | 默认 30,000；单次 `acp_create_task`/`acp_follow_up` 从开始准备到 turn 持久化 `dispatched` 或提前终态的**准备与派发总墙钟预算**（进程启动 + `initialize` + `session/new`/`session/load`/`session/resume` + 写入 stdin 并 flush + 持久化 `dispatched`）。预算耗尽时：turn 仍为 `prepared` → `failed`（`prompt_delivered=false`）；turn 已为 `dispatching`（含期间已接受取消）→ `unknown`（`prompt_delivered=unknown`、`retry_safe=false`，终止并回收自有子进程，固定 5,000ms 确认预算）；turn 已持久化 `dispatched` 后不再受该预算约束，也不限制 `session/prompt` 运行时长。上限 90,000ms 加上超时回收 5,000ms 共 95,000ms，保证同步工具调用严格落在 MCP 120,000ms 超时内。 |
| `max_concurrent_turns` | 整数，1–64 | 默认 4；同一 profile 下并行 in-flight turn 上限。 |

全局 `settings` 可覆盖：`stderr_tail_bytes`（默认 16,384）、`max_event_bytes`（默认 65,536，单事件载荷上限）、`max_events_per_task`（默认 20,000；超出后裁剪最早的连续前缀并推进 `earliest_available_seq`，保留后缀连续无空洞，被裁前缀通过 gap 元数据显式报告，见第 9.5 节）、`result_page_default_chars`（默认 30,000）、`result_page_max_chars`（上限 60,000）、`transcript_page_default`（默认 100）、`transcript_page_max`（上限 500）、`log_max_bytes`（默认 5 MiB，滚动保留 3 个文件）。

## 6. 状态机与不确定终态

### 6.1 状态集合

首版状态集合固定为以下 9 个；**不设 `needs_input` 阻塞态**：首版无人值守，权限请求一律立即决策（allowlist 命中则允许，否则拒绝/cancelled），不存在等待人工输入的中间状态。需要人工处理的情况（如认证过期）以明确错误码 `auth_required` 进入 `failed`，由 Bunny 提示用户完成外部 CLI 登录后再决定是否新建任务。

| 状态 | 类别 | 含义 | 允许 `acp_follow_up` |
| - | - | - | - |
| `created` | 进行前 | conductor task 已持久化，尚未开始会话准备/派发。 | 否 |
| `starting` | 进行中 | 正在拉起 Agent 进程、握手与准备会话（`session/new` 或恢复 `load/resume`）；当前 turn 处于 `prepared`（确定未写入）或 `dispatching`（写入中，投递不确定）。 | 否 |
| `running` | 进行中 | 当前 turn 已持久化 `dispatched`，`session/prompt` 请求帧写入完成并等待终态响应；流式 `session/update` 持续写入事件流。 | 否 |
| `cancelling` | 进行中 | 已接受取消请求，后台按阶段收尾：`created`/`starting` 且 turn 为 `prepared` 时不发送 `session/cancel`，直接终止自有子进程；turn 为 `dispatching` 时先等待派发写入结果/截止时间，失败或超时按 `unknown` 收敛，写成功后再发送 `session/cancel`；turn 已 `dispatched`（`running` 中或 `dispatching` 写成功后）发送 `session/cancel` 并等待 Agent 响应——宽限期/强制终止开始前收到的合法响应按 stopReason/错误码收敛为 `cancelled`/`completed`/`failed`，否则宽限期届满后强制收尾。 | 否 |
| `completed` | 明确终态 | 当前 turn 收到合法 `session/prompt` 结果，stopReason 为 `end_turn`、`max_tokens`、`max_turn_requests` 或 `refusal`。 | **是** |
| `cancelled` | 明确终态 | 取消完成：`forced_cancel=false`（Agent 返回 stopReason `cancelled` 确认，`prompt_delivered=true`）；或 `forced_cancel=true`（Agent 未确认、由插件终止自有子进程：`created`/`starting` 预派发取消与重启恢复的 `cancelling`+`prepared` 均记 `prompt_delivered=false`；`running` 宽限期后强制终止记 `prompt_delivered=unknown`）。 | 存在 ExternalBinding 且（`forced_cancel=false` 或预派发取消 `prompt_delivered=false`）时允许；其余不允许 |
| `failed` | 明确终态 | 有确定结论的失败：准备阶段/派发前失败（`prompt_delivered=false`），包括续派 `session_unresumable` 与恢复检出的无 turn 不完整状态；或派发后收到明确 JSON-RPC 错误响应（`prompt_delivered=true`）。 | 否 |
| `interrupted` | 不确定终态 | 插件进程退出/重启恢复时，发现 turn 已处于 `dispatching` 或 `dispatched` 但没有终态（`prompt_delivered=unknown`）。 | 否 |
| `unknown` | 不确定终态 | 进程存活期间在 `dispatching` 之后无法确认投递或失去可观测结果：写 stdin 失败/部分写入、`dispatching` 超时、子进程异常退出、连接中断、响应不可解析、取消强制终止无法确认退出等。 | 否 |

### 6.2 状态转换

| 从 | 到 | 触发条件 | 说明 |
| - | - | - | - |
| （新建） | `created` | `acp_create_task` 校验通过并按幂等键新建 | 单次原子状态提交同时落盘 task 与首个 turn（`prepared`，`seq=1`）；不存在已持久化但无 turn 的 `created`/`starting` task。 |
| `created` | `starting` | 开始准备进程/连接/会话，或 `acp_follow_up` 从允许终态进入下一 turn | 开始准备前 turn 已为 `prepared`；`acp_follow_up` 在同一原子提交中创建新 turn（`prepared`）并将 task 置 `starting`。 |
| `created` / `starting` | `failed` | 进程启动、`initialize`、版本协商、会话 setup/恢复失败（含 `session_unresumable`），或 prompt 在进入 `dispatching` 前被拒绝/校验失败，或 turn 仍为 `prepared` 时超过 `setup_timeout_ms` | `prompt_delivered=false`；turn 终态 `failed`，task `failed`，释放 in-flight 槽位与自有进程；不新建会话、不改绑定。 |
| `starting`（turn `dispatching`）或 `cancelling`（turn 仍为 `dispatching`） | `unknown` | turn 已持久化 `dispatching` 后：写 stdin 失败/部分写入、持久化 `dispatched` 失败，或到达 `setup_timeout_ms` 截止时间仍未完成 `dispatched` 落盘 | `prompt_delivered=unknown`、`retry_safe=false`；即使期间已接受取消也以本行为准，先收敛为 `unknown`，不等待宽限期、不发送 `session/cancel`；终止并回收本插件拥有的子进程（固定 5,000ms 退出确认预算）；按不确定终态收尾，不重发。 |
| `starting` | `running` | `session/prompt` 请求帧完整写入 stdin 并 flush 后，turn 持久化 `dispatched` | 写入前必须先持久化 `dispatching`；写 stdin+flush 与持久化 `dispatched` 必须在 `setup_timeout_ms` 截止前完成，未完成按上一行收敛为 `unknown`；从 `dispatching` 起任何无终态响应的失败都进入不确定终态。 |
| `running` | `completed` | 收到 `session/prompt` 合法结果，stopReason ∈ {`end_turn`, `max_tokens`, `max_turn_requests`, `refusal`} | `prompt_delivered=true`；保留原始 stopReason。 |
| `running` | `cancelled` | 收到 `session/prompt` 结果 stopReason=`cancelled`（或取消后对应 `-32800`） | `forced_cancel=false`、`prompt_delivered=true`。 |
| `running` | `failed` | 收到 `session/prompt` 的 JSON-RPC 错误响应 | `prompt_delivered=true`；记录 ACP 错误码与失败阶段。 |
| `running` | `unknown` | 派发后子进程退出、连接断开、stdout 非法/不可解析等 | `prompt_delivered=unknown`；不重放。 |
| `created` / `running` / `starting`（含 `prepared`、`dispatching`） | `cancelling` | `acp_cancel_task` 首次被调用并被接受 | 工具立即返回 `cancelling`；后台按本节“取消执行细节”处理。turn 为 `dispatching` 时取消只记录接受事实，不并发写 stdin，等待当前派发写入结果后再决定终态或进入已派发取消流程。 |
| `cancelling`（预派发，turn `prepared`） | `cancelled` | `starting`/`created` 且 turn 为 `prepared`：无进程或终止本插件拥有的子进程并确认退出；或插件重启恢复该组合（见第 9.1 节③） | 不发送 `session/cancel`；`forced_cancel=true`、`prompt_delivered=false`、`stop_reason=null`；仅当已有 ExternalBinding 时允许后续 follow-up（恢复路径保留 ExternalBinding 与同一资格）。 |
| `cancelling`（turn 已 `dispatched`） | `cancelled` | 宽限期/强制终止开始前：收到 prompt 响应 stopReason=`cancelled`（或 JSON-RPC 错误 `-32800`，`forced_cancel=false`）；或宽限期届满后强制终止自有子进程树并确认退出（`forced_cancel=true`） | 进入本行前 turn 必须已持久化 `dispatched`（含 `dispatching` 写成功后继续取消）；Agent 确认时 `prompt_delivered=true`、固化 TurnResult 且允许后续 follow-up；宽限强制终止时 `prompt_delivered=unknown`、`stop_reason=null`、`retry_safe=false`、固化 TurnResult，不允许后续 follow-up。 |
| `cancelling`（turn 已 `dispatched`） | `completed` | 宽限期/强制终止开始前收到合法非 `cancelled` stopReason ∈ {`end_turn`, `max_tokens`, `max_turn_requests`, `refusal`} | `forced_cancel=null`、`prompt_delivered=true`、保留原始 stopReason、固化 TurnResult；取消请求被结果取代，按第 6.1 节 `completed` 规则允许续派。 |
| `cancelling`（turn 已 `dispatched`） | `failed` | 宽限期/强制终止开始前收到非 `-32800` 的 JSON-RPC 错误响应 | `forced_cancel=null`、`prompt_delivered=true`、保留错误码与失败阶段、固化 TurnResult；不可续派。 |
| `cancelling` | `unknown` | 强制终止无法确认退出，或等待取消期间进程/连接丢失且无终态响应 | 记录诊断；不重放。 |
| 任意进行中（`created`/`starting`/`running`/`cancelling`） | `interrupted` | 插件重启恢复时发现 turn 处于 `dispatching` 或 `dispatched` 且没有终态 | 若已有固化结果文件则按结果恢复为对应终态；否则 `interrupted`、`prompt_delivered=unknown`、`retry_safe=false`，原因 `conductor_restarted_during_dispatch` 或 `conductor_restarted_while_running`。 |
| `cancelling`（turn `prepared`） | `cancelled` | 插件重启恢复时发现 task 为 `cancelling` 且 turn 为 `prepared`（取消已接受，尚未进入 `dispatching`，终止确认前崩溃） | 按已接受取消恢复：`forced_cancel=true`、`prompt_delivered=false`、`stop_reason=null`、原因 `conductor_restarted_during_cancel`；保留 ExternalBinding，按第 6.1 节与补充规则满足“有 ExternalBinding 且 `prompt_delivered=false`”时允许后续 follow-up；释放槽位。 |
| `created` / `starting`（turn `prepared`，未接受取消） | `failed` | 插件重启恢复时发现 turn 处于 `prepared`（从未进入 `dispatching`）且 task 不处于 `cancelling` | 确定未写入，`prompt_delivered=false`，原因 `conductor_restarted_before_dispatch`；释放槽位。 |
| `created` / `starting` / `cancelling`（无 turn 残留） | `failed` | 插件重启恢复时发现 task 没有可对应的 turn（防御性处理不完整状态） | `error.code=conductor_state_incomplete`、`prompt_delivered=false`、`retry_safe=true`；不生成外部会话，释放槽位；task 级 `prompt_delivered` 同步置 `false`，同幂等键同指纹的创建重试按第 9.3 节安全重试。 |
| `completed` / 符合续派资格的 `cancelled` | `starting` | 合法的 `acp_follow_up`（同 task 下一个 turn） | 同原子提交创建新 turn（`prepared`）并置 `starting`；失败/不确定终态与不满足资格的取消不允许续派。 |

补充规则：

- **终态不可改写**：turn 一旦到达明确或不确定终态，状态与 `TurnResult` 固化，后续迟到的 `session/update` 不再进入该 turn 的结果或状态，只作为 task 级迟到事件记录（`turn_id=null`、`late=true`，Event 实体与 `acp_list_events` 均返回该字段）。
- **投递确定性**：仅当 turn 停留在 `prepared`（`dispatching` 尚未落盘）时失败，才记 `prompt_delivered=false`（`failed`）。`dispatching` 一旦持久化即为不可逆提交点：此后无论实际是否写入 stdin、写入多少，只要没有收到明确的 `session/prompt` 结果或 JSON-RPC 错误响应，一律记 `prompt_delivered=unknown`（运行期为 `unknown`，重启恢复为 `interrupted`），不推断为未投递。只有收到明确结果或错误响应才记 `prompt_delivered=true`。
- **不自动重放**：任何失败、超时、崩溃、重启路径都不自动重发 `session/prompt`，也不自动换 Agent、自动新建会话、自动重新投递。
- **续派资格**：只有 `completed`（含 `cancelling` 期间先收到合法非 `cancelled` stopReason 转入的 `completed`）与满足以下条件的 `cancelled` 可以 `acp_follow_up`：存在 ExternalBinding，且（Agent 明确确认取消 `forced_cancel=false` 或预派发取消 `prompt_delivered=false`）。`running` 宽限期强制终止（`forced_cancel=true`、`prompt_delivered=unknown`）、`failed`、`interrupted`、`unknown` 与无 ExternalBinding 的任务返回 `task_not_followable`；预派发失败的创建重试走第 9.3 节创建幂等路径，不走 follow-up。
- **取消执行细节（异步）**：`acp_cancel_task` 接受后立即返回 `status="cancelling"`，由插件后台取消协调器完成收尾；同一连接的 stdin 写入由单一串行写入队列独占，所有 JSON-RPC 帧/通知（含 `session/cancel`）严格按序写出，禁止与正在写的 `session/prompt` 帧交错。按 turn 阶段分派：
  - `created`/`starting` 且 turn 为 `prepared`（从未进入 `dispatching`）：不发送 `session/cancel`，直接终止本插件拥有的子进程（如有）并等待退出确认（固定预算 5,000ms）；确认退出或无进程可终止 → `cancelled`（`forced_cancel=true`、`prompt_delivered=false`、`stop_reason=null`，原因 `cancelled_before_dispatch`）；终止无法确认 → `unknown`。若在确认窗口内插件崩溃，重启按第 9.1 节③恢复为同样的 `cancelled` 并保留续派资格判定。
  - `starting` 且 turn 为 `dispatching`：取消只记录接受事实并等待当前派发写入结果或同一 `setup_timeout_ms` 截止时间（不重置预算），不向 stdin 写入 `session/cancel`，也不启动宽限期计时。① 写 stdin 失败/部分写入、持久化 `dispatched` 失败，或到达 `setup_timeout_ms` 截止仍未完成 `dispatched` 落盘 → 按第 6.2 节 `dispatching` 失败规则收敛为 `unknown`（`prompt_delivered=unknown`、`retry_safe=false`，终止并回收自有子进程），取消不改变该终态；② 在截止前写入并持久化 `dispatched` 成功 → turn 进入已派发状态，继续走下一项的已派发取消路径（task 保持 `cancelling`，等价于经过不可观察的 `running` 后立即取消）。
  - turn 已 `dispatched`（`running` 中，或上一项写成功）：通过同一串行写入队列发送 `session/cancel`，把当前 turn 未完成 tool call 预标记为 `cancelled`，对所有待处理 `session/request_permission` 回 `cancelled`，在后台等待 `session/prompt` 响应至多 `cancel_grace_ms`。终态优先级：宽限期届满开始强制终止前收到的合法响应决定终态——① stopReason `cancelled`（或 JSON-RPC 错误 `-32800`）→ `cancelled`（`forced_cancel=false`、`prompt_delivered=true`、`stop_reason=cancelled`，固化 TurnResult，可续派）；② 合法非 `cancelled` stopReason（`end_turn`/`max_tokens`/`max_turn_requests`/`refusal`）→ `completed`（`forced_cancel=null`、`prompt_delivered=true`、保留原始 stopReason、固化 TurnResult，按第 6.1 节允许续派，取消请求被结果取代）；③ 非 `-32800` 的 JSON-RPC 错误响应 → `failed`（`forced_cancel=null`、`prompt_delivered=true`、保留错误码/阶段、固化 TurnResult，不可续派）。宽限期届满仍无上述响应 → 开始强制终止，期间/之后到达的响应不再改变取消终态，仅记迟到事件（`late=true`）：终止自有子进程树并等待 5,000ms 退出确认，确认退出 → `cancelled`（`forced_cancel=true`、`prompt_delivered=unknown`、`stop_reason=null`、`retry_safe=false`，不可续派），无法确认 → `unknown`；等待期间进程/连接丢失且无终态响应 → `unknown`。
- **turn 超时**：首版不设墙钟/停滞超时自动取消；只有三类计时：① `setup_timeout_ms`（覆盖从开始准备到 turn 持久化 `dispatched` 或提前失败/unknown，含写 stdin+flush+持久化 `dispatched`）；② `cancel_grace_ms`（已派发 turn 等待 Agent 响应）；③ 固定 5,000ms 自有进程终止/回收确认（用于取消强制终止与 `dispatching` 超时回收）。

## 7. ACP v1 协议边界与外部 Agent 适配

### 7.1 连接建立与 `initialize`

- 传输：子进程 stdio；UTF-8；每行一条 JSON-RPC 消息，消息内部不含换行；stdout 仅处理合法 ACP 消息，非 JSON 行按协议错误记录并限长脱敏；stderr 单独限长采集（第 11 节）。
- `initialize` 请求参数：

```json
{
  "protocolVersion": 1,
  "clientCapabilities": {},
  "clientInfo": { "name": "bunny-acp-conductor", "title": "Bunny ACP Conductor", "version": "<package-version>" }
}
```

- 响应解析：`protocolVersion` 必须严格等于 `1`；解析并保存 `agentCapabilities`（`loadSession`、`promptCapabilities`、`mcpCapabilities`、`sessionCapabilities` 等）、`agentInfo`、`authMethods`。`clientInfo`/`agentInfo` 仅作展示与记录，不用于安全决策；Agent 身份以本插件自己的 profile 启动配置为准。
- 认证：插件不调用 `authenticate`，不保存或注入凭据；当 `session/new`、`session/load`、`session/resume` 或 `session/prompt` 返回 `-32000`（Authentication required）时，返回 `auth_required` 错误并提示用户通过外部 Agent CLI 自身登录流程完成认证。`authMethods` 非空不直接视为失败。
- 每个连接独立协商；同一 profile 的不同 task 使用各自独立的子进程/连接（首版不做跨 task 共享进程；同一 task 的多个 turn 复用同一连接）。

### 7.2 方法处理矩阵

| 方法 / 通知 | 方向 | v1 要求 | 插件行为 |
| - | - | - | - |
| `initialize` | C→A | 必需 | 发送 `protocolVersion: 1` 与最小能力；校验返回版本与结构。 |
| `session/new` | C→A | 基线必需 | 参数 `{ cwd, mcpServers: [] }`；持久化返回的 `sessionId` 到 ExternalBinding。 |
| `session/load` | C→A | 仅 `loadSession: true` | 进程失效后的续派恢复路径之一；重放更新标记 `replay=true`，不计入新 turn 结果。 |
| `session/resume` | C→A | 仅 `sessionCapabilities.resume` 存在 | 进程失效后的优先恢复路径；无历史重放。 |
| `session/prompt` | C→A | 基线必需 | 只发送 `type: "text"` 内容块；发送前持久化 turn；响应决定终态。 |
| `session/cancel` | C→A 通知 | 基线必需 | 取消时发送；无响应。 |
| `session/update` | A→C 通知 | 基线必需 | 按 `sessionId` 路由到对应绑定，归一化并持久化事件。 |
| `session/request_permission` | A→C 请求 | 基线必需 | 按第 8 节即时决策并响应；绝不挂起。 |
| `fs/read_text_file`、`fs/write_text_file` | A→C 请求 | 可选（需 Client 能力） | 未声明能力；返回 JSON-RPC `-32601`，记录一次性事件。 |
| `terminal/*`、`elicitation/create` | A→C 请求 | 可选（需 Client 能力） | 未声明能力；返回 `-32601`，记录一次性事件。 |
| `authenticate` | C→A | 可选认证流程 | 插件不调用。 |
| `$/cancel_request` | 双向通知 | 通用取消 | 入站若指向待处理的 `session/request_permission`，立即回 `{outcome:{outcome:"cancelled"}}` 并记录；其他请求 ID 忽略。插件取消 prompt 用 `session/cancel`。 |
| 其他未知请求 | A→C | — | 返回 `-32601`（参数明显非法可用 `-32602`），不崩溃、不挂起。 |
| 其他未知通知 | A→C | — | 忽略并记录一次性诊断事件。 |

### 7.3 版本协商与拒绝规则

1. 插件只发送 `protocolVersion: 1`。
2. 响应为成功且 `protocolVersion === 1`：继续握手。
3. 响应为成功但 `protocolVersion !== 1`（包括 2 或其他整数）：立即关闭连接、终止本插件启动的子进程、返回 `protocol_version_unsupported`，details 记录 `requested: 1`、`returned: <值>`；不尝试 v2 参数，不重试。
4. `initialize` 返回 JSON-RPC 错误：若错误码为 `-32022`（v2 文档定义的不支持版本错误）或错误数据表明版本不匹配，归类 `protocol_version_unsupported`；其他错误归类 `handshake_failed`。
5. 未在响应中声明的能力一律视为不支持；插件不调用未声明能力对应的方法（尤其 `session/load`、`session/resume`）。

### 7.4 会话建立、复用与恢复

- **首个 turn**：`session/new`，参数 `{ "cwd": <profile 允许的绝对路径>, "mcpServers": [] }`；响应必须含非空 `sessionId`，立即写入 ExternalBinding 后才派发首个 prompt。
- **同一 task 的后续 turn（进程存活）**：复用同一子进程、连接与 `external_session_id`，不再调用 `session/new/load/resume`，直接派发 `session/prompt`。
- **同一 task 的后续 turn（进程已不在）**：重新拉起子进程并完成 `initialize` 后按能力恢复：
  1. 若 `sessionCapabilities.resume` 存在，优先 `session/resume { sessionId, cwd, mcpServers: [] }`；
  2. 若 `session/resume` 不存在，或返回 `-32601`（Method not found）且 `loadSession === true`，调用 `session/load { sessionId, cwd, mcpServers: [] }`；
  3. 否则本次 follow-up 在准备阶段失败：返回 `session_unresumable`，本次 turn 终态 `failed`（`prompt_delivered=false`，诊断 `phase=session_resume/session_load`），task 转为 `failed`，释放 in-flight 槽位与自有进程；**不新建会话**、不修改 `external_session_id` 与 ExternalBinding；同一幂等键重试返回该失败 turn（`reused:true`），新幂等键的 follow-up 返回 `task_not_followable`，需由 Bunny 新建 conductor task。
- **恢复失败**（`-32002` 会话不存在、能力缺失、恢复调用错误）：按第 3 项同样处理——本次 turn 与 task 进入 `failed`、释放槽位、保留原绑定；返回 `session_unresumable`，details 记录原因、已探测能力、错误码、`task_id`、`turn_id` 与 `status:"failed"`；不静默 `session/new`。准备阶段（turn 进入 `dispatching` 前）受 `setup_timeout_ms` 约束，超时转 `failed`（`prompt_delivered=false`，错误码 `request_timeout`）；若超时发生在 `dispatching` 写 stdin/持久化 `dispatched` 期间，按第 6.2 节转 `unknown`。
- **`session/load` 重放**：重放期间的 `session/update` 标记 `replay=true` 并写入事件流，但不计入新 turn 的用户/助手输出与结果；`session/load` 响应成功后才派发新的 `session/prompt`。
- **并发**：同一 conductor task 同时只允许一个 in-flight turn；同 profile 并行 in-flight turn 不超过 `max_concurrent_turns`；不同 task 各自启动独立子进程，互不共享会话。

### 7.5 prompt 内容规则

- 请求参数 `prompt` 为 ACP 内容块数组。首版**只接受 `type: "text"`** 且至少一个非空文本块；合并文本超过 256 KiB 拒绝（`prompt_too_large`）。
- 其他内容块（`image`、`audio`、`resource`、`resource_link`）即使 Agent 在 `promptCapabilities` 中声明支持，首版也明确拒绝并返回 `unsupported_content_block`，不静默丢弃或降级为文本；后续版本再按能力开放。
- 校验在创建 task 前完成；校验失败不创建 task、不启动进程。

### 7.6 `session/update` 归一化与结果归属

| v1 `sessionUpdate` | 归一化事件类型 | 进入最终输出 | 说明 |
| - | - | - | - |
| `agent_message_chunk` | `agent_message_chunk` | 是（按到达顺序拼接文本） | `replay=true` 的重放块不计入当前 turn。 |
| `agent_thought_chunk` | `agent_thought_chunk` | 否 | 默认保留文本（单事件截断与脱敏），不计入结果；`replay` 同上。 |
| `user_message_chunk` | `user_message_chunk` | 否 | 重放时常见。 |
| `tool_call` | `tool_call` | 摘要 | 记录 `toolCallId`、`kind`、`status`、`title`、`locations` 摘要，并缓存该 tool call 的 `kind`/`locations` 供权限 allowlist 使用。 |
| `tool_call_update` | `tool_call_update` | 摘要 | 按 `toolCallId` 更新缓存与状态；`status=failed` 时保留限长输出摘要。 |
| `plan` / `plan_update` / `plan_removed` | 同名类型 | 否（事件保留） | 原样归一化保存。 |
| `available_commands_update`、`current_mode_update`、`config_option_update`、`session_info_update`、`usage_update`、`notice`、`compaction_update`、`compaction_summary_chunk` | 同名类型 | 否（`usage_update` 可作 usage 摘要） | 事件流保留。 |
| 未知 `sessionUpdate` 或非法结构 | `unknown_update` | 否 | 原样存档（限长），`unknown=true`，不丢弃、不崩溃。 |

- 事件顺序按到达顺序分配每任务单调 `seq`；未知会话 ID 的更新忽略并记录一次性诊断事件；turn 终态后的更新作为 task 级迟到事件记录，不进入该 turn 结果。

### 7.7 为未来 ACP v2 预留的适配层边界

- 连接层内部定义与线上协议无关的适配器接口：`initialize()`、`newSession(cwd)`、`resumeSession(sessionId, cwd)`、`prompt(sessionId, blocks, turnCtx)`、`cancel(sessionId)`、`respondPermission(requestId, outcome)`、`shutdown()`，以及归一化输出 `NormalizedEvent`、`TurnOutcome`（`stop_reason`、`error`）、`PermissionRequest`。
- 实现按连接协商出的 `protocolVersion` 选择 handler；首版只注册 `v1` handler。v2 未来以新增 handler 的方式接入，把 `state_update`、`replay_complete`、`idempotencyKey`、新的能力结构与 `session/resume` 语义映射进同一领域模型；领域层与持久化不直接依赖任何 v1/v2 线格式字段。
- 首版代码与持久化 schema 不写入 v2 专属字段；`stop_reason` 按字符串保留未知值，便于未来扩展。

## 8. 权限与安全模型

### 8.1 最小客户端能力与未支持方法

- `clientCapabilities` 固定发送 `{}`：不声明 `fs`、`terminal`、`auth.terminal`、`elicitation`、`plan`、`session.*`、`subagents` 等可选能力。
- 对未声明的 Agent→Client 请求（`fs/*`、`terminal/*`、`elicitation/create`、未知方法）立即返回 JSON-RPC `-32601`（方法未知或未声明），记录一次性事件；不挂起、不崩溃。JSON-RPC 错误响应使用 `id` 与 `method` 对应，不把协议请求混入工具错误结构。

### 8.2 权限请求处理（fail-closed）

- 默认策略：`permission.default = "deny"`。没有命中 profile allowlist 规则的请求一律拒绝。
- **allowlist 规则维度**（每条规则指定以下至少一个维度；多个维度之间为 AND；字段来自已缓存的该 `toolCallId` 的 `tool_call`/`tool_call_update` 信息与权限请求本身）：

| 维度 | 字段 | 匹配规则 |
| - | - | - |
| `tool_kinds` | `toolCall.kind`（v1 取值：`read`、`edit`、`delete`、`move`、`search`、`think`、`execute`、`fetch`、`switch_mode`、`other`） | 精确集合匹配；`kind` 缺失不命中。 |
| `path_prefixes` | `toolCall.locations[].path` 经规范化后的绝对路径 | 要求 `locations` 非空，且**每个** location 都位于规则列出的某个前缀目录内；解析符号链接后比较，Windows/macOS 默认大小写不敏感、Linux 敏感；缺失 `locations` 不命中。 |

- 禁止只按 `title`、选项 `name` 或通配符匹配；工具名称（`name`）首版不作为匹配维度，因为 Agent 自报且易变。`toolCall` 信息未在缓存中出现的请求按未命中处理，保证 fail-closed。
- **允许时**：只在 `options` 中选择 `kind === "allow_once"` 的选项；存在多个时选第一个。**绝不自动选择 `allow_always`**，即使它是唯一允许类选项。没有 `allow_once` 则按拒绝处理。
- **拒绝时**：优先选择 `kind === "reject_once"` 的选项；没有则选择 `kind === "reject_always"`；都没有则返回 `{ "outcome": { "outcome": "cancelled" } }`。记录 `permission_decision` 审计事件（命中规则或 `default_deny`、请求摘要、决策、task/turn、时间）。
- **并发**：每个权限请求立即独立处理并响应，不排队等待人工；同一 tool call 重复请求按每次请求重新评估。
- **与取消协同**：调用 `acp_cancel_task` 或发送 `session/cancel` 时，立即对所有仍待处理的 `session/request_permission` 返回 `{ "outcome": { "outcome": "cancelled" } }`，把当前 turn 未完成的 tool call 预标记为 `cancelled`，并记录审计事件。
- 权限拒绝不产生 `needs_input` 状态；Agent 收到拒绝/cancelled 后继续或结束 turn，插件按 `session/prompt` 终态响应更新状态。

### 8.3 凭据、环境与工作目录

- 凭据由各外部 Agent CLI 自行管理（其自身登录态/钥匙串/配置目录）；插件、配置示例与仓库不保存任何密钥、token、Cookie 或私钥，也不把凭据写入 args、环境变量配置、日志或状态文件。
- 子进程环境采用白名单：最小系统必需变量（`PATH`、`PATHEXT`、`HOME`、`USERPROFILE`、`HOMEDRIVE`、`HOMEPATH`、`APPDATA`、`LOCALAPPDATA`、`SystemRoot`、`ComSpec`、`TEMP`、`TMP`、`LANG`、`LC_ALL`、`SHELL`、`TERM` 等）加上 profile 的 `env_passthrough` 列出的变量名与 `env` 常量；`env_passthrough` 的值只在内存中使用，不落盘、不写日志，并注册到脱敏集合。
- 子进程以 `shell: false` 启动；`command` 与 `args` 不做 shell 展开。`cwd` 必须是已存在的目录且经真实路径解析后位于 `allowed_cwd_roots` 内；拒绝越界路径。
- 进程归属：只跟踪、终止本插件启动的子进程；记录 PID 与进程创建时间用于校验身份。启动恢复与强制取消只处理自有记录且 PID+创建时间匹配的进程，不接管或终止其他进程。

### 8.4 不可信内容与输出

- 外部 Agent 产出的文本、路径、URL、命令、工具调用、权限选项都按不可信数据处理：只写入事件/结果并原样返回给 Bunny；首版不渲染 HTML、不执行其中任何代码、不自动打开链接、不根据其中指令改变策略。
- 权限请求的 `title`、选项 `name` 只写入审计摘要，不作为自动批准依据。

## 9. 持久化、并发与幂等

### 9.1 存储选型与目录

首版采用**零第三方依赖的原子 JSON 快照 + 每任务 JSONL 事件日志 + 终态结果文件**，运行在 Node.js（PATH 中的 `node`，LTS ≥ 20，无第三方运行时依赖、无安装脚本），避免平台相关原生二进制与不可控的运行时依赖。数据目录默认 `~/.bunny-acp-conductor/`，可用环境变量 `BUNNY_ACP_DATA_DIR` 覆盖；插件不写 MiniMax Code 内部状态目录，不读写 Bunny 文件。

```text
<data-dir>/
  config.json                  # schemaVersion、settings、profiles（用户维护）
  store/
    state.json                 # schemaVersion、tasks、bindings、turns、幂等索引
    events/<task_id>.jsonl     # 追加写的归一化事件，每行含 seq
    turns/<turn_id>.request.json  # 派发前固化的 prompt 请求记录（脱敏/限长）
    results/<turn_id>.json     # 终态固化结果，写入后只读
  logs/conductor.log           # 滚动结构化日志（脱敏）
  .owner.lock                  # 单活实例锁：pid、进程创建时间、启动时间
```

- **写入协议**：状态更新采用“写临时文件 → fsync → 原子重命名”；状态文件读写与幂等检查在文件锁 + 进程内互斥锁内完成。事件日志每条追加写入并在 turn 终态时 flush/fsync；启动时丢弃文件末尾不完整的一行。turn 的 `prepared`、`dispatching` 两次持久化都先于对应的外部动作（`dispatching` 落盘后才允许向 stdin 写任何字节）；写入 stdin 并 flush 后再持久化 `dispatched`。同一连接对 stdin 的写入由单一串行写入队列独占，所有帧与通知（含 `session/cancel`）按序写出，禁止与 `session/prompt` 帧交错；`dispatching` 期间接受的取消必须等待本次派发写入结果。结果文件在对外暴露终态前写入并 fsync；恢复时若发现某 turn 已有固化结果但状态尚未更新，则以结果文件为准补齐终态。
- **schema 版本与迁移**：`config.json` 与 `state.json` 均带 `schemaVersion: 1`；启动时按版本顺序执行迁移并备份旧文件，遇到更高版本拒绝写入并返回可读错误。事件与结果文件按 turn/task 独立，新增字段通过 `state.json` 迁移扩展。
- **单活实例锁与启动恢复**：MCP server 启动时尝试获取数据目录独占锁；若锁被另一存活实例持有，本实例保持运行但除 `acp_health`/`acp_list_agents` 外的业务工具返回 `conductor_instance_locked`（details 含持有者 pid 与启动时间）。原持有者退出后留存的锁视为陈旧锁，校验 PID 与创建时间后接管；接管时执行启动恢复（全部在开始响应业务工具前完成）：① 若 turn 已有固化结果文件，按结果补齐对应终态；② turn 为 `dispatching` 或 `dispatched` 且无终态 → `interrupted`（`prompt_delivered=unknown`、`retry_safe=false`，原因 `conductor_restarted_during_dispatch` / `conductor_restarted_while_running`）；③ task 为 `cancelling` 且 turn 仅为 `prepared`（取消已接受、尚未进入 `dispatching`，终止确认前崩溃）→ `cancelled`（`forced_cancel=true`、`prompt_delivered=false`、`stop_reason=null`，原因 `conductor_restarted_during_cancel`），保留 ExternalBinding 与按第 6.1 节的续派资格；④ task 为 `created`/`starting` 且 turn 仅为 `prepared`（未接受取消、从未进入 `dispatching`）→ `failed`（`prompt_delivered=false`，原因 `conductor_restarted_before_dispatch`）；⑤ 检出 task 为 `created`/`starting`/`cancelling` 却无对应 turn 的防御性残留 → `failed`（`error.code=conductor_state_incomplete`、`prompt_delivered=false`、`retry_safe=true`），释放其幂等/并发占用；⑥ 清理本插件自有记录中仍存活的遗留子进程树（PID+创建时间校验）。所有恢复路径都不重放 prompt；`dispatching`/`dispatched` 的恢复结果绝不记为 `failed`/`prompt_delivered=false`；`prepared` 的 `failed` 恢复仅适用于未接受取消的 `created`/`starting`。

### 9.2 并发规则

- 同一 conductor task：同一时刻最多一个 in-flight turn（`starting`/`running`/`cancelling`）；并发的 `acp_follow_up` 被拒绝并返回 `turn_in_progress` 与当前状态。
- 同一 profile：并行 in-flight turn 数不超过 `max_concurrent_turns`；达到上限时 `acp_create_task`/`acp_follow_up` 返回 `profile_concurrency_limit`（`retryable: true`，按当前状态稍后重试；不排队、不自动重试）。
- 同一 Bunny task：允许关联多个 conductor task（不同 profile 或尝试）；创建幂等唯一约束由 `CreateIdempotencyIndex` 按 `(bunny_item_id, bunny_task_id, idempotency_key)` 承担（task 行本身不设该唯一约束），不会把不同 profile 的创建误判为重复。
- 不同 task：各自独立子进程与会话，可并行；进程内与跨请求状态更新都由状态存储锁串行化。
- **槽位释放**：task 进入任意终态（`completed`/`cancelled`/`failed`/`interrupted`/`unknown`）即释放该 task 的 in-flight 占用与 profile 并发槽位；`starting` 准备失败、`session_unresumable`、预派发取消与强制取消终态同样立即释放，不残留 `starting` 占用。

### 9.3 幂等键与投递语义

- `idempotency_key`：调用方生成的不透明字符串（建议 UUID，1–128 字符，不含敏感信息），随请求持久化。
- `acp_create_task`：创建幂等唯一键 `(bunny_item_id, bunny_task_id, idempotency_key)` 只存在于独立的 `CreateIdempotencyIndex` 行（见第 5 节），不约束 ConductorTask 行；新建时在单次原子状态提交中一起写入 task、首个 turn（`prepared`）与索引行，不存在“task 已落盘但 turn 缺失”或“旧 task 仍占用唯一键”的状态。同键 + 不同规范化请求指纹（profile、cwd、prompt 哈希等）→ `idempotency_conflict`。同键 + 相同指纹：① 索引当前指向的 task 处于进行中、已有 ExternalBinding、或其任意 turn 曾进入 `dispatching`/`dispatched` → 返回既有 task 与当前状态（`reused: true`），不新建会话、不重发 prompt；② 索引当前指向的 task 为终态 `failed` 或预派发 `cancelled`，task.prompt_delivered=false（取自 `current_turn_id` 的 Turn；无 turn 残留由恢复置为 `false`）、无 ExternalBinding，且所有 turn 从未进入 `dispatching`/`dispatched`（确定无外部副作用的预派发终止，含恢复检出的无 turn 残留与无绑定的预派发取消）→ 视为安全重试：在同一原子事务中以新 `task_id` 创建新 task 与首 turn，并把 `CreateIdempotencyIndex` 的同一键映射从旧 task 改指向新 task；旧 task 保留（原终态与原 `idempotency_key` 字段不变）并写 `superseded_by_task_id=新 task_id`（方向旧→新），旧 task 从此不再参与唯一索引、不占并发槽位并可由保留策略清理；返回新 task（`reused:false`、`reattempt:true`、`previous_task_id=旧 task_id`）；③ 上述 ①、② 均不命中时拒绝重试并返回 `create_retry_not_allowed`（details 含 `existing_task_id`、`status`、`prompt_delivered`、`has_binding`），不修改任何状态；④ 并发同键创建由锁与索引唯一键保证只有一个成功建出新 task。
- **替代后查询与清理规则**：创建幂等解析只查 `CreateIdempotencyIndex` 的当前指向（新 task）；按 Bunny 标识列出关联 task 时同时返回旧 task 与新 task，旧 task 带 `superseded_by_task_id` 指向新 task；按旧 `task_id` 仍可只读查询状态/事件/结果与执行终态 no-op 取消，但旧 task 为历史终态（`failed`/`cancelled`），不支持续派（返回 `task_not_followable`）；删除已替代旧 task 及其产物不影响索引与当前 task，保留策略可按保留窗口清理。
- `acp_follow_up`：唯一键 `(task_id, idempotency_key)`。同键 + 相同 prompt 哈希 → 返回既有 turn 与当前状态（`reused: true`，无论既有 turn 进行中、已完成或 `failed`），不重发；同键 + 不同 prompt → `idempotency_conflict`；新键要求当前无 in-flight turn 且 task 处于第 6 节允许续派的终态，校验通过后在单次原子提交中创建新 turn（`prepared`）并置 task 为 `starting`。准备阶段失败（含 `session_unresumable`）时该新 turn 终态 `failed`、task `failed`、释放槽位并保留幂等记录（同键返回失败 turn；新键返回 `task_not_followable`）。
- `acp_cancel_task`：对 `task_id` 幂等；首次调用接受取消后立即返回当前状态（通常为 `cancelling`），后台按第 6 节补充规则完成等待/强制终止与终态固化；重复调用返回当前状态；对终态任务是无副作用 no-op（`already_terminal: true`）；未知 task 或 bunny 映射不匹配返回错误。
- **投递边界**：状态顺序固定为 `prepared` →（持久化并 fsync `dispatching`）→ 写 stdin 并 flush →（持久化 `dispatched`）→ 等待响应。`dispatching` 落盘前失败可确定未投递（`failed`、`prompt_delivered=false`）；`dispatching` 一旦落盘即为不可逆提交点，此后即使写 stdin 抛错或在崩溃窗口内来不及落盘 `dispatched`，一律按不确定处理（运行期 `unknown`，重启恢复 `interrupted`，`prompt_delivered=unknown`），绝不记 `failed`/`prompt_delivered=false`，也不自动重发。`dispatching` 阶段的写入 stdin+flush+持久化 `dispatched` 受同一 `setup_timeout_ms` 截止时间约束，截止仍未落盘则收敛为 `unknown` 并终止回收自有子进程。幂等重试只返回已记录状态（或第 9.3 节的预派发安全重试），不重新投递。

### 9.4 存储接口（Issue #4 直接实现）

- 创建/读取/更新 task；按 `task_id` 查询；按 `(bunny_item_id, bunny_task_id)` 列出关联 conductor task（含被替代旧 task 与 `superseded_by_task_id`）；按 `external_session_id` 查询绑定；按 `(task_id, idempotency_key)` 查询 turn。
- `CreateIdempotencyIndex` 的原子查重/写入/改指向接口：唯一键 `(bunny_item_id, bunny_task_id, idempotency_key)` 映射到当前 task_id；安全替代时与“新建 task + 首 turn、旧 task 写 `superseded_by_task_id`”同一事务完成；支持按当前索引清理/修复。
- 幂等创建/续派的事务接口（锁内完成查重、冲突判定、写入，task 与 turn 原子落盘）；单 session 单 in-flight turn 冲突检测；状态转换校验（非法转换拒绝并记录错误）；启动恢复接口；迁移接口；保留与清理接口（事件按第 9.5 节裁剪；终态结果按需保留）。

### 9.5 事件保留与游标契约

- 每个 task 的事件 `seq` 从 1 单调递增且永不复用；`last_event_seq` 保存已分配的最大序号，`earliest_available_seq` 保存保留窗口的起始序号并随状态持久化。
- `max_event_bytes` 只截断单个事件的 `payload` 并置 `truncated=true`，事件本身保留原 `seq`；迟到事件保留原事件并以 `turn_id=null`、`late=true` 记录。
- `max_events_per_task` 超限时，保留策略删除**最早的连续前缀**，使保留集合始终是 `[earliest_available_seq, last_event_seq]` 的连续后缀；不删除中间事件、不制造中间空洞。
- 游标契约（`acp_list_events` 与 `acp_get_transcript` 共用事件 `seq` 坐标）：给定 `after_cursor`，返回保留窗口内所有 `seq > after_cursor` 的事件/条目，按 `seq` 升序、单页有界（`limit`）、不重不漏；`next_cursor` 为已返回的最后 `seq`（无返回则保持 `after_cursor`），`has_more` 表示保留窗口内仍有更大 `seq`。若 `after_cursor < earliest_available_seq - 1`，说明调用方游标落在已裁剪前缀：响应置 `gap=true`、`trimmed_before=true`，返回 `earliest_cursor=earliest_available_seq`，并从 `earliest_available_seq` 开始返回（被裁事件无法恢复，但绝不静默跳过）。
- 事件裁剪通过原子重写该任务事件文件完成，并在对外可读前持久化新的 `earliest_available_seq`。同一任务快照下，相同游标与 `limit` 在裁剪发生前返回相同页；裁剪使 `earliest_available_seq` 前移后，落入已裁剪前缀的旧游标按上述 gap 规则确定性返回。终态 `TurnResult` 独立固化，`turns/<turn_id>.request.json` 独立保留，不受事件裁剪影响，保证每个 turn 的 prompt 与终态边界仍可读取。

## 10. MCP 工具面契约

### 10.1 插件形态与通用响应

- 本地 MiniMax Code 插件包：`.minimax-plugin/plugin.json`、`bunny-acp-conductor.mcp.json`（`type: "stdio"`、`command: "node"`、`args: ["./server.mjs"]`、`timeout: 120000`）、`skills/acp-conductor/SKILL.md`、图标与示例 `config.example.json`。Skill 只写通用方法（工具选择、创建/续派/查询/等待/取消流程），不写项目专属内容；运行时名称为 `bunny-acp-conductor:acp-conductor`。
- 所有工具返回 JSON 对象：成功为 `{ "ok": true, ... }`；失败为 `{ "ok": false, "error": { "code": "<机器可读错误码>", "message": "<可读说明>", "retryable": <bool>, "details": { ... } } }`。`retryable=true` 仅表示“以相同参数/幂等键重试不会造成重复副作用”（如并发上限、状态读取类）；投递结果不确定一律 `retryable=false` 且在诊断中标注不可安全重放。

**统一错误码（草案）**：

| 错误码 | 含义 | 典型 retryable |
| - | - | - |
| `invalid_params` | 入参结构、范围或 profile 配置非法 | false |
| `profile_not_found` | `agent_profile_id` 不存在 | false |
| `cwd_not_allowed` | `cwd` 不存在或不在允许根内 | false |
| `unsupported_content_block` / `prompt_too_large` | prompt 内容不符合首版规则 | false |
| `idempotency_conflict` | 同幂等键配不同请求参数 | false |
| `turn_in_progress` | 同 task 已有 in-flight turn | true（稍后查询） |
| `profile_concurrency_limit` | profile 并发上限已满 | true |
| `task_not_found` / `task_mapping_mismatch` | 未知 task，或提供的 bunny 标识与映射不符 | false |
| `task_not_followable` / `task_uncertain` | 当前终态不允许续派（含不确定终态与强制取消） | false |
| `session_unresumable` | 进程已失且无法通过 `session/load`/`session/resume` 恢复 | false |
| `agent_unavailable` / `spawn_failed` | 命令不可启动/进程启动失败 | 投递前可修正配置后新建 task；false |
| `protocol_version_unsupported` | Agent 返回非 v1 版本或版本协商失败 | false |
| `auth_required` | Agent 要求认证（`-32000`） | false（需用户在外部 CLI 完成登录） |
| `handshake_failed` / `session_setup_failed` | 握手/会话建立失败 | false |
| `agent_error` | Agent 返回 JSON-RPC 错误响应 | false |
| `protocol_error` / `process_exited` | 非法协议消息、连接中断或子进程退出 | false |
| `request_timeout` | 准备/派发阶段超过 `setup_timeout_ms`（`prepared` 超时 → `failed`；`dispatching` 超时 → `unknown`）或控制面请求超时 | 投递前可按诊断决定新建 task；false |
| `conductor_state_incomplete` | 恢复时发现 task 缺少对应 turn（不完整状态，确定未投递） | false（同键创建重试按第 9.3 节安全替代） |
| `create_retry_not_allowed` | 创建幂等命中既有 task，但既不可严格复用也不满足安全替代条件（仅异常/损坏状态可达） | false |
| `conductor_instance_locked` | 另一实例持有数据目录锁 | true（稍后） |
| `result_not_ready` | 结果尚未固化（如非终态） | true |

### 10.2 工具清单与幂等语义

| 工具 | 用途 | 关键入参 | 关键返回 | 幂等语义 |
| - | - | - | - | - |
| `acp_list_agents` | 列出可用 agent profile | 无（可选 `include_capabilities` 默认 true） | `profiles[]`：`profile_id`、`display_name`、`permission_policy`（摘要）、`allowed_cwd_roots` 数量、`max_concurrent_turns`、缓存的能力快照（若曾握手）；不返回环境变量值或密钥 | 只读、幂等；默认不启动子进程。 |
| `acp_create_task` | 创建 conductor task，完成握手、`session/new` 并派发首个 prompt | `bunny_item_id`、`bunny_task_id`、`agent_profile_id`、`cwd`、`prompt`（text 块数组）、`idempotency_key`（必需） | `task_id`、`external_session_id`、`turn_id`、`status`、`reused`、`reattempt`（可选）、`previous_task_id`（可选） | 通过独立 `CreateIdempotencyIndex` 按 `(bunny_item_id,bunny_task_id,idempotency_key)` 幂等；同键同指纹返回索引当前指向的既有 task 且不重复创建会话/发送 prompt；确定无外部副作用的预派发终止（索引指向 task 为终态 `failed` 或预派发 `cancelled`、task.prompt_delivered=false、无 ExternalBinding、无 turn 进入过 `dispatching`/`dispatched`）按第 9.3 节同键安全替代重试新 task（`reused:false`、`reattempt:true`、`previous_task_id`）；①②均不命中返回 `create_retry_not_allowed`；同键不同指纹 `idempotency_conflict`。同步阻塞到 turn 持久化 `dispatched` 或提前进入终态（失败/unknown），全程受 `setup_timeout_ms` 约束（含 `dispatching` 写 stdin 与持久化 `dispatched`），不等待 turn 完成。 |
| `acp_follow_up` | 在同一外部会话续派新 turn | `task_id`、`prompt`、`idempotency_key`（必需）；可选 `bunny_item_id`/`bunny_task_id` 用于映射校验 | `task_id`、`external_session_id`、`turn_id`、`status`、`reused` | 按 `(task_id,idempotency_key)` 幂等；同键同 prompt 返回既有 turn/状态且不重发；同键不同 prompt 冲突；有 in-flight turn 返回 `turn_in_progress`；不在允许终态返回 `task_not_followable`；准备阶段失败（含 `session_unresumable`）将本次 turn 与 task 置 `failed`、释放槽位并保留原绑定与幂等记录（错误 details 含 `task_id`/`turn_id`/`status`），不新建会话。同步阻塞到 turn 持久化 `dispatched` 或提前进入终态（失败/unknown），全程受 `setup_timeout_ms` 约束（含 `dispatching` 写 stdin 与持久化 `dispatched`）。 |
| `acp_get_status` | 查询任务摘要 | `task_id`；可选 `bunny_item_id`/`bunny_task_id` 校验 | `task_id`、Bunny 标识、`agent_profile_id`、`cwd`、`status`、`prompt_delivered`（task 级投影，唯一来源为 `current_turn_id` 对应 Turn 的 `prompt_delivered`，随 turn 同步；未终态取值 `prepared=false`、`dispatching`/`dispatched=unknown`，无 turn 残留恢复后为 `false`）、`current_turn`（`turn_id`/`seq`/`phase`/`stop_reason`/`prompt_delivered`）、`external_session_id`、`last_event_seq`、`earliest_cursor`、`last_event_at`、`last_error`（`code`/`message`/`retryable`）、`cancel_requested_at`、时间戳 | 只读、幂等、无副作用。 |
| `acp_wait` | 有界等待状态变化或新事件 | `task_id`、`after_cursor`（可选，默认取调用时 `last_event_seq`）、`timeout_ms`（默认 15,000，范围 0–30,000）；可选 bunny 校验 | `timed_out`、`changed`、`cursor`、`status` 与任务摘要 | 只读、幂等；不消费游标，超时不是失败；重复调用安全。 |
| `acp_list_events` | 按游标增量读取归一化事件 | `task_id`、`after_cursor`（默认 0）、`limit`（默认 100，最大 500）；可选 bunny 校验 | `events[]`（含 `seq`、`ts`、`turn_id`、`type`、`payload`、`replay`、`late`、`truncated`、`unknown`）、`next_cursor`、`has_more`、`earliest_cursor`、`trimmed_before`、`gap` | 只读、幂等；保留窗口内按 `seq` 单调分页、不重不漏；已裁剪前缀通过 `gap`/`trimmed_before`/`earliest_cursor` 显式报告（第 9.5 节），不静默丢失。 |
| `acp_get_result` | 读取终态固化结果与诊断 | `task_id`、可选 `turn_id`（默认最新终态 turn）、`cursor`（默认 `"0"`）、`max_chars`（默认 30,000，最大 60,000）；可选 bunny 校验 | `final`（bool）、`status`、`turn_id`、`outcome`、`stop_reason`、`output_text` 分页、`tool_calls` 摘要、`usage`、`duration_ms`、`diagnostics`（`phase`、`error_class`、`prompt_delivered`、`retry_safe`、退出码、限长 stderr 摘要）、`cursor`、`next_cursor`、`has_more` | 只读、幂等；非终态返回 `final=false` 与当前状态；终态后结果不可变，重复/分页读取一致，不被迟到事件改写。 |
| `acp_get_transcript` | 分页读取归一化消息/事件记录 | `task_id`、可选 `turn_id`、`cursor`（默认 `"0"`，事件 `seq` 坐标）、`limit`（默认 100，最大 500）；可选 bunny 校验 | `items[]`（归一化后的 prompt/消息/工具/事件摘要，含截断、脱敏、`late` 标记）、`cursor`、`next_cursor`、`has_more`、`earliest_cursor`、`trimmed_before`、`gap` | 只读、幂等；保留窗口内同游标同页；裁剪使游标落入已裁剪前缀时按第 9.5 节返回 gap 元数据并定位到 `earliest_cursor`。 |
| `acp_cancel_task` | 取消任务当前 turn 或准备阶段（异步入口） | `task_id`、可选 `reason`（简短描述，不记录敏感内容）、可选 bunny 校验 | `task_id`、`accepted`、`status`（`cancelling` 或既有终态）、`already_terminal`、`cancel_requested_at`、`cancel_grace_ms`；终态与 `forced_cancel` 通过 `acp_get_status`/`acp_wait`/`acp_get_result` 读取 | 按 `task_id` 幂等；首次调用接受取消后立即返回（不阻塞等待宽限期），后台按第 6 节补充规则完成 Agent 取消确认、正常完成/错误收敛或强制终止并固化终态；重复调用返回当前状态；终态调用为 no-op 返回 `already_terminal=true`；未知/映射不符返回错误；不自动重试或换 Agent。`dispatching` 阶段的取消先等待本次派发写入结果或同一 `setup_timeout_ms` 截止时间：写失败/超时按 `unknown` 收敛并回收自有进程，写成功后再发送 `session/cancel` 进入宽限期/强制终止路径。 |
| `acp_health` | 健康检查 | 无 | 插件版本、协议基线（1）、数据目录可写性、锁持有者状态、`schemaVersion`、profile 数量、活跃子进程数、无密钥 | 只读、幂等；锁被其他实例持有时仍可调用。 |

说明：

- **task 级工具与 Bunny 标识**：`task_id` 是更新/读取/取消的定位键；`bunny_item_id`/`bunny_task_id` 在创建时必填，在其他 task 级工具中作为可选的映射校验字段（同时提供时必须与持久化映射完全一致，否则返回 `task_mapping_mismatch`）。原因：一个 Bunny task 可对应多个 conductor task，仅凭 Bunny 标识无法无歧义定位单个 conductor task。
- **MCP 时长与内部超时预算**：插件 `bunny-acp-conductor.mcp.json` 设 `timeout: 120000`（毫秒，单次工具调用）。`acp_create_task`/`acp_follow_up` 从开始准备到 turn 持久化 `dispatched`（或提前失败/unknown）最多阻塞 `setup_timeout_ms`（上限 90,000ms，覆盖 `dispatching` 的写 stdin+flush+持久化 `dispatched`）；若 `dispatching` 超时转 `unknown`，同步工具最多再等待固定 5,000ms 回收自有子进程，最坏阻塞 ≤95,000ms，严格小于 MCP 120,000ms。`acp_wait` 最多等待 30,000ms；`acp_cancel_task` 只做异步接受并立即返回，后台宽限期 `cancel_grace_ms` 上限 300,000ms、强制终止/超时回收确认固定 5,000ms，均不占用工具调用时长。所有同步工具阻塞上限严格小于 MCP 120,000ms；`acp_wait` 超时只返回当前状态与游标，不等于失败。
- **只读工具有界输出**：所有分页接口的 `payload`/`items`/`output_text` 受单页字符与单事件字节上限约束，超出用 `truncated: true` 标记。

## 11. 日志、诊断与脱敏

- **日志**：插件写入 `<data-dir>/logs/conductor.log` 的结构化 JSON 行，滚动上限可配；字段仅包含时间、级别、事件名、`task_id`、`turn_id`、`profile_id`、错误码与必要计数。默认不写完整 prompt、Agent 正文、环境变量值、凭据、HTTP 头或文件内容；prompt 只记录 `prompt_sha256` 与长度，调试摘要限长并脱敏。
- **脱敏**：统一脱敏器在任何日志、诊断、stderr 摘要与对外错误 details 输出前生效：匹配常见凭据形态（`Authorization`、`Bearer`、`sk-` 前缀、`token`/`secret`/`passwd`/`api[_-]?key` 赋值、URL 内嵌凭据等），并把 profile 的 `env_passthrough` 值与 `env` 值登记为精确替换项（替换为 `[REDACTED]`）。脱敏失败时宁可少输出，不原样输出疑似敏感内容。
- **stderr 限长**：每个子进程只保留固定大小环形尾部（默认 16 KiB，UTF-8 安全截断），仅在失败诊断中输出脱敏后的摘要；不把 stderr 当协议消息解析，不无限累积。
- **诊断信息**：终态结果与错误 details 提供：`phase`（`spawn`、`initialize`、`session_new`、`session_resume`、`session_load`、`prompt_validate`、`prompt_dispatch`、`turn_running`、`cancel`、`restart_recovery`）、`error_class`、`prompt_delivered`（`false`/`true`/`unknown`）、`retry_safe`（仅当确定未投递或只读操作时为 true；不确定投递恒为 false）、ACP 错误码/消息（脱敏）、进程退出码、stderr 摘要。对 `unknown` / `interrupted` 明确返回不确定终态与诊断，不伪造成功或失败结论。
- **结果与 transcript**：Agent 文本输出按协议数据保留并用同一脱敏器处理，按分页上限截断；`agent_thought_chunk` 不进结果；重放块不进当前 turn 结果。

## 12. 插件包形态与 MiniMax Code 约束落地

- **Manifest 草案**（Issue #2 实施并校验）：

```json
{
  "schemaVersion": 1,
  "name": "bunny-acp-conductor",
  "displayName": "Bunny ACP Conductor",
  "version": "0.1.0",
  "description": "Connect Bunny to external ACP agents while maintaining task and session mappings.",
  "author": "klarkxy",
  "icon": "icon.png",
  "category": "Code",
  "exampleQueries": [
    "List the configured ACP agent profiles",
    "Dispatch this implementation task to an external ACP agent"
  ],
  "apps": [],
  "mcpServers": ["bunny-acp-conductor.mcp.json"],
  "skills": ["skills/acp-conductor/SKILL.md"]
}
```

- **MCP 声明草案**：

```json
{
  "schemaVersion": 1,
  "mcpServers": {
    "bunny-acp-conductor": {
      "type": "stdio",
      "command": "node",
      "args": ["./server.mjs"],
      "description": "Local ACP client tools for Bunny",
      "timeout": 120000
    }
  }
}
```

- `command` 只用 PATH 可解析的 `node`，脚本用相对 `args`；不写绝对路径、不写 `env` 密钥、不使用 `http` 别名或远程 MCP。
- 包内仅含 ASCII 路径、UTF-8 无 BOM 文本；不含符号链接、硬链接、安装脚本、原生二进制、平台专属文件、真实密钥或用户路径；体积遵守 2.4 节限制（64 MiB / 2,048 项 / 1,024 文件 / 16 MiB 单文件 / 路径 512 字节）。
- 数据与配置放插件自有数据目录；包本身只读运行，运行期不在包目录写状态。
- Skill 放在 `skills/acp-conductor/SKILL.md`，只描述通用方法：先 `acp_list_agents`，再按任务调用 `acp_create_task`/`acp_follow_up`，用 `acp_get_status`/`acp_wait`/`acp_list_events` 跟踪，`acp_get_result`/`acp_get_transcript` 取结果，必要时 `acp_cancel_task`；不写项目专属内容，项目有权威设定文档时以文档为准。

## 13. 对后续实现 Issue 的约束

| Issue | 直接引用的 ADR 决定 |
| - | - |
| #2 插件包骨架、配置模型与 MCP 工具契约 | 第 5.1 节 profile 字段与默认值；第 10 节工具名、入参、返回与统一错误结构；第 12 节 Manifest/MCP 声明与包体限制；只写通用 Skill。 |
| #3 ACP 连接、能力协商与外部 Agent 适配 | 第 7.1–7.3 节初始化参数、版本拒绝、能力解析；第 7.7 节适配器接口；第 8.1 节最小能力与未支持方法错误；第 11 节 stderr/日志限长脱敏。 |
| #4 任务映射与持久化存储 | 第 5 节实体字段；第 9 节存储选型、目录、锁、schema 版本、幂等唯一约束、单 in-flight turn、启动恢复规则。 |
| #5 创建任务与续派 | 第 6 节状态转换与投递边界；第 7.4 节会话建立与恢复规则；第 9.3 节幂等；第 10 节 `acp_create_task`/`acp_follow_up` 契约。 |
| #6 权限请求与未支持 Client 能力处理 | 第 8 节 fail-closed、allowlist 维度、仅 `allow_once`、拒绝顺序、取消时回 `cancelled`、审计事件、未支持方法 `-32601`。 |
| #7 状态回传与事件流查询 | 第 6.1 节 9 个状态（无 `needs_input`）；第 7.6 节事件归一化；第 10 节 `acp_get_status`/`acp_list_events`/`acp_wait` 语义与游标。 |
| #8 结果回收与诊断信息 | 第 6.1–6.2 节终态映射；第 10 节 `acp_get_result`/`acp_get_transcript`；第 11 节诊断字段、`retry_safe`、不确定终态不伪造结论。 |
| #9 取消、超时与进程收尾 | 第 6.2 节取消转换、`forced_cancel` 与预派发取消规则；第 8.2 节取消时权限回 `cancelled`；第 9.1 节自有进程清理；第 10.2 节异步取消与时长预算；首版不做 turn 停滞/墙钟超时自动取消。 |
| #10 自动化测试与真实 ACP Agent 联调 | 第 3.2 节兼容矩阵定位；第 7 节行为边界；第 2.5 节已知歧义作为联调检查项。 |
| #11 使用文档、打包与发布准备 | 第 2.4/12 节 Manifest、包体、安全限制与校验方式记录。 |

## 14. 关键决策与取舍记录

| 决策 | 选择 | 理由与被否方案 |
| - | - | - |
| 投递提交点 | `prepared` → 持久化 `dispatching` → 写 stdin → 持久化 `dispatched` | 若先写 stdin 再落盘 `dispatched`，崩溃窗口会把已投递 prompt 误判为 `prompt_delivered=false` 并诱发重复派发；在写入任何字节前持久化 `dispatching`，使 `prepared` 严格等价于确定未写，`dispatching`/`dispatched` 恢复只能进入 `interrupted`（`prompt_delivered=unknown`）；`dispatching` 阶段的取消先等待派发写入结果，写失败收敛 `unknown`（不受取消影响），写成功并持久化 `dispatched` 后才发送 `session/cancel`，stdin 写入全程串行；`dispatching` 的写 stdin+flush+持久化 `dispatched` 受 `setup_timeout_ms` 剩余预算约束，超时或取消同截止时间收敛 `unknown` 并回收自有进程。 |
| 创建原子性与预派发重试 | 创建幂等唯一约束独立为 `CreateIdempotencyIndex`（键 → 当前 task_id）；task、首 turn 与索引原子落盘；确定无外部副作用的预派发终止（终态 `failed` 或预派发 `cancelled`）允许同键原子改指向新 task（新 task 建出、旧 task 保留原终态与原键并写 `superseded_by_task_id` 旧→新） | 把唯一约束留在 ConductorTask 行会与保留旧 task 冲突；独立索引让旧 task 以历史记录保留且不参与唯一性，避免 `created` 无 turn、预派发失败或取消后同键重试永久卡死，同时保持已派发/已绑定任务的严格不重发；重试仅限 task.prompt_delivered=false（Turn 投影）、无 ExternalBinding 且所有 turn 从未进入 `dispatching`/`dispatched` 的情况，不命中返回 `create_retry_not_allowed`。 |
| 事件保留 | 按 `max_events_per_task` 裁剪最早连续前缀，保留后缀连续 | “保留首尾”会制造中间空洞，无法定义单调游标；前缀裁剪配合 `earliest_cursor`/`trimmed_before`/`gap` 使分页契约确定且不静默丢事件。 |
| 协议范围 | 只实现 ACP v1，拒绝非 1 版本，预留适配器 | v1 为当前稳定基线，v2 处于 Preview 且语义大改（prompt 响应/state_update、load 移除、能力重组）；同时支持两版会扩大首版验证面。Agent-Bridge 接受 1–2 的做法说明多版本需长期维护两套 handler。 |
| 外部 Agent 状态 | 只用 ACP 暴露信息，不读原生状态 | ACP 是稳定契约；原生文件/数据库格式随 Agent 版本变化且属私有实现，无法作为跨 Agent 边界。 |
| 权限默认 | fail-closed 默认拒绝 + 仅 `allow_once` 的 allowlist | 无人值守代理不应默认授予执行/修改权限；Agent-Bridge 默认 `allow_once` 依赖用户对 worker 的信任，xiaohuzai 把权限转交 UI，而首版没有 UI。只选 `allow_once` 避免在外部 Agent 内留下持久授权。 |
| 会话恢复失败 | 明确 `session_unresumable`，不静默 `session/new` | 静默新建会悄悄丢失上下文并破坏“一个 conductor task 绑定一个外部会话”；Agent-Bridge 的新建回退会发警告但上下文已丢。 |
| 状态集合 | 9 个状态，不设 `needs_input` | v1 权限请求全部立即决策，没有等待人工的中间态；认证问题以 `auth_required` 明确失败返回。 |
| 不确定终态 | `interrupted`（插件重启发现未完成已派发 turn）与 `unknown`（运行期失去可观测结果）分开，均为终态且禁止续派/重放 | 区分“我方停止观察”与“运行期结果不可观测”，便于诊断；统称为不确定会让恢复路径含糊。二者都不能安全重投 prompt，保持保守。 |
| 取消与时长预算 | `acp_cancel_task` 异步接受并立即返回；后台等待 `cancel_grace_ms`（上限 300s）后在宽限期超时终止自有子进程树并记为 `cancelled, forced_cancel=true`；`starting` 预派发取消不发送 `session/cancel`、确认终止后记为 `cancelled, forced_cancel=true, prompt_delivered=false` 且仅在有 ExternalBinding 时允许后续 follow-up；`cancelling` 已派发阶段宽限期内先收到合法非 `cancelled` stopReason → `completed`、非 `-32800` JSON-RPC 错误 → `failed`（均 `forced_cancel=null`、`prompt_delivered=true`、固化 TurnResult），宽限期届满无响应才强制终止；重启恢复的 `cancelling`+`prepared` 按已接受取消恢复为 `cancelled, forced_cancel=true, prompt_delivered=false` 并保留绑定续派资格，未接受取消的 `created`/`starting`+`prepared` 才恢复 `failed`；MCP 工具超时统一 120s，`setup_timeout_ms` 覆盖至 `dispatched` 落盘（上限 90s，超时回收自有进程另计固定 5s，最坏 95s < 120s） | 同步阻塞超过宿主工具超时会导致宿主先截断、拿不到终态；异步取消让合法宽限期不受工具超时限制，并通过 status/wait 读取终态。明确区分“Agent 确认取消”“预派发取消”“派发后强制终止成功/失败”四种事实，保留诊断且不伪装为 Agent 确认。 |
| 存储选型 | 原子 JSON 快照 + JSONL 事件 + 终态结果文件，单活实例锁 | 零第三方依赖、跨平台、无需原生二进制或安装脚本，符合插件包限制；SQLite 需要 Node 内置 `node:sqlite` 或原生模块（后者被包规则禁止），增加运行时版本门槛。单桌面用户单活实例足够，跨进程并发由锁与持久化幂等键兜底。 |
| 幂等 | 创建幂等由持久化的独立 `CreateIdempotencyIndex` 唯一约束（键 → 当前 task_id）承担；续派由 `(task_id, idempotency_key)` 唯一约束承担；安全替代同事务改索引指向并保留旧 task 历史记录；从不重发 prompt | Agent-Bridge 旧快照仅内存去重、最新代码与其文档不一致；本项目需要重启后仍可识别重复调用。ACP v1 的 `session/prompt` 没有幂等键（该字段属 v2），因此由 conductor 层保证。 |
| 运行时 | Node.js（PATH `node`，LTS ≥ 20），零第三方运行时依赖 | 插件包拒绝平台专属原生二进制与安装脚本；Node 可跨 Windows/macOS/Linux 运行，符合官方 stdio `command` 规则。 |
| 人工交互界面 | 首版不做 Mini App/UI/审批弹窗，通过 MCP 查询与有界等待驱动 | 符合任务约定；Bunny 负责汇总进度与人工确认，插件只提供可查询状态。 |

## 15. 参考来源清单

所有 URL 的核验日期均为 **2026-12-19**。

**ACP 官方文档与仓库**

- <https://agentclientprotocol.com/protocol/v1/overview.md>
- <https://agentclientprotocol.com/protocol/v1/initialization.md>
- <https://agentclientprotocol.com/protocol/v1/session-setup.md>
- <https://agentclientprotocol.com/protocol/v1/prompt-turn.md>
- <https://agentclientprotocol.com/protocol/v1/tool-calls.md>
- <https://agentclientprotocol.com/protocol/v1/cancellation.md>
- <https://agentclientprotocol.com/protocol/v1/error.md>
- <https://agentclientprotocol.com/protocol/v1/security.md>
- <https://agentclientprotocol.com/protocol/v1/transports.md>
- <https://agentclientprotocol.com/protocol/v1/schema.md>
- <https://agentclientprotocol.com/protocol/v2/overview.md>
- <https://agentclientprotocol.com/protocol/v2/migration.md>
- <https://agentclientprotocol.com/protocol/v2/initialization.md>
- <https://agentclientprotocol.com/protocol/v2/session-setup.md>
- <https://agentclientprotocol.com/protocol/v2/prompt-lifecycle.md>
- <https://agentclientprotocol.com/protocol/v2/cancellation.md>
- <https://agentclientprotocol.com/protocol/v2/schema.md>
- <https://github.com/agentclientprotocol/agent-client-protocol>（README；最新 release `schema-v1.39.0`，2026-12-16）

**agent-bridge 参考实现**

- <https://github.com/Fei-Craft/Agent-Bridge>（提交 `50f154f21fb7df37aaf65dfa0883a8b771e91911`，2026-11-24；核对文件：README.md、ORCHESTRATION.md、SECURITY.md、skills/agent-bridge/SKILL.md、agents.toml.example、src/agent_bridge/adapters/acp.py、models.py、server.py、registry.py、persist.py）
- <https://github.com/klarkxy/Agent-Bridge>（提交 `214cc6f781be0dd737fda3ef90ba7bac8cbb571e`，2026-10-06；核对文件：README.md、src/agent_bridge/models.py、server.py、registry.py）
- <https://github.com/xiaohuzai/agent-bridge>（提交 `27139ec381aca62604add4c79afcd9f4e3030b42`，2026-11-12；核对文件：README.zh-CN.md、docs/design-acp-front.zh-CN.md、adapters/acp-stdio.mjs、acp-front.mjs）

**MiniMax Code 官方文档与本机参考**

- <https://agent.minimax.io/docs/code/agents/plugin-submission.md>（页面 `dateModified` 2026-12-18）
- <https://agent.minimax.io/docs/code/agents/plugins.md>
- <https://agent.minimax.io/docs/code/agents/mcp.md>
- <https://agent.minimax.io/docs/code/agents/skills.md>
- <https://agent.minimax.io/docs/bunny/overview.md>
- <https://agent.minimax.io/docs/cli/configuration.md>
- 本机 MiniMax Code 内置 `plugin-creator` 技能参考：`C:/Users/27837/.minimax/.builtin-skills/plugin-creator/references/local-plugin-v1.md`（2026-12-19 读取）
- 本机命令：`mcode plugin --help`（2026-12-19 执行，子命令 list/add/remove/enable/disable/marketplace）

**关联 Issue**

- <https://github.com/klarkxy/bunny-acp-conductor/issues/1>
