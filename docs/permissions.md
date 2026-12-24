# 权限请求与未支持 Client 能力（Issue #6）

> **历史版本说明（v1 实现归档）**：本文记录的是早期 v1 阶段的静态 allowlist 与 `src/store.mjs` 集成设计。当前 v2.1 以四档 `permission_mode`（`readonly` / `workspace-write` / `full-auto` / `on-request`）、`PermissionCoordinator` 挂起审批与 `acp_respond_permission` 为准，详见 [tool-reference.md](./tool-reference.md) 与 [security-and-operations.md](./security-and-operations.md)。

本文记录 ACP Client 侧权限策略、取消协同、未支持方法与审计事件的实现约定。协议边界与安全模型以 [ADR 0001](./adr/0001-v1-architecture.md) 第 7.2、7.6、8、9.5 节为准；连接层见 [acp-connection.md](./acp-connection.md)。

## 模块

| 文件 | 职责 |
| - | - |
| `src/permissions.mjs` | `PermissionPolicy`（profile 权限配置编译与评估）、`PermissionController`（入站请求处理、工具调用缓存、取消协同、审计事件）、`cancelledDecision()`。 |
| `src/acp/adapter.mjs` | `AcpV1Adapter` 新增四个可选钩子：`onAgentRequest`、`onSessionUpdate`、`onSessionCancel`、`onCancelRequest`；`cancel()` 在写出 `session/cancel` 前触发 `onSessionCancel`；`$/cancel_request` 通知路由到 `onCancelRequest`。 |
| `src/conductor/runtime.mjs` | 每个连接对应一个 `PermissionController`；把 `profile.permission`、任务/当前 turn、脱敏集合、审计写入、持久去重查询、子进程存活检测与协议诊断接入适配器；连接 `onExit` 立即 `dispose()`；续派新 turn 派发前调用 `beginTurn()` 清理取消标记；在 `open()` / `acp_create_task` / `acp_follow_up` 把 `config.json` 的 `settings.max_event_bytes` / `settings.max_events_per_task` 同步到 store retention。 |
| `src/store.mjs` | `appendEvent()`：在单任务事件日志追加一条事件，原子维护 `last_event_seq`（仅 `!replay && !late` 实时事件刷新 `last_event_at` / `updated_at`），按 `max_event_bytes` 截断载荷；`taskHasEvent()` 供跨连接/重启持久去重查询。 |
| `src/profiles.mjs` | 导出 `validatePermissionPolicy()`，供配置校验与 `PermissionPolicy` 构造共用同一套规则校验。 |

## Client 能力声明与未支持方法

- `initialize` 固定发送 `clientCapabilities: {}`（`src/acp/protocol.mjs`），不声明 `fs`、`terminal`、`elicitation` 等可选能力。
- Agent 发起的请求：
  - `session/request_permission` 由 `PermissionController` 处理。
  - `fs/read_text_file`、`fs/write_text_file`、`terminal/*`、`elicitation/create` 及其他未知方法立即返回 JSON-RPC `-32601`，响应 ID 与请求 ID 一致，不挂起、不崩溃。每个任务内同一方法只写一次 `unsupported_client_request` 事件；去重按 `task_id` 维度跨连接重连与 runtime 重启持久生效（写入前通过 `store.taskHasEvent()` 查询该任务事件日志），连接层同时以 `onceKey` 去重记录 `unsupported_request` 诊断。
  - `session/request_permission` 缺少对象形式 `params`、非空字符串 `sessionId`、对象 `toolCall` 或数组 `options` 时返回 `-32602`，并记录一次 `invalid_permission_request` 诊断；该请求不产生权限决策审计。
- Agent 发起的通知：`$/cancel_request` 指向待处理的 `session/request_permission` 时取消该请求并记录审计；指向其他请求 ID 时忽略并记录一次 `cancel_request_ignored` 诊断。其他未知通知忽略并记录一次 `unknown_notification` 诊断。

## 配置字段与启动前校验

`config.json` 的 profile 通过 `permission` 字段配置：

```json
{
  "permission": {
    "default": "deny",
    "allow": [
      {
        "id": "read-workspace",
        "tool_kinds": ["read", "search"],
        "path_prefixes": ["/absolute/path/to/workspace"]
      }
    ]
  }
}
```

| 字段 | 约束 |
| - | - |
| `default` | 首版只接受 `"deny"`；任何允许都必须由 `allow` 规则显式给出。 |
| `allow` | 规则数组；没有规则时所有权限请求一律拒绝。 |
| `allow[].id` | 可选，非空字符串 ≤ 64 字符且无控制字符，profile 内唯一；审计事件记录该 ID。省略规则 ID 时使用 `allow[<index>]`（从 0 开始，按配置顺序）。 |
| `allow[].tool_kinds` | 可选，非空数组，取值来自 `read`、`edit`、`delete`、`move`、`search`、`think`、`execute`、`fetch`、`switch_mode`、`other`；不允许重复。 |
| `allow[].path_prefixes` | 可选，非空绝对路径数组，无控制字符。 |

- 每条规则至少定义 `tool_kinds` 或 `path_prefixes` 之一；未知字段、未知 kind、重复 ID、相对路径、空数组都会在配置校验阶段报错。
- `config.json` 顶层 `settings.max_event_bytes`（512–16,777,216）与 `settings.max_events_per_task`（0–1,000,000，`0` 表示保留窗口为空）在配置校验阶段检查范围，与 store `retention` 共用 `src/limits.mjs`；通过后由运行时在 `open()`、`acp_create_task`、`acp_follow_up` 同步到 store 的 `retention`，作用于后续 `appendEvent()` 的最终 JSONL 行字节上限与保留策略。
- `validateConfig()` / `loadConfigFile()` 在 `acp_create_task`、`acp_follow_up` 启动连接前完成校验，失败返回 `invalid_params`，`details.reason = "config_invalid"`，`details.errors` 给出精确路径（例如 `$.profiles[0].permission.default`），此过程不启动外部 Agent 子进程。
- `PermissionController` / `PermissionPolicy` 构造时再次执行同一校验，直接使用模块 API 时非法配置同样得到 `invalid_params`。
- 示例见仓库根目录 `config.example.json`。

## 评估规则（fail-closed）

权限请求到达后立即独立评估并响应，不存在等待人工审批的中间状态，也不引入 `needs_input` 状态。

1. **缓存要求**：`session/update` 中 `tool_call` 与 `tool_call_update` 的 `toolCallId`、`kind`、`title`、`locations` 按会话缓存（LRU 上限 512 条，缓存键使用无碰撞的二元组编码）。缓存只在当前 turn 内有效：`beginTurn(sessionId)` 清空该会话的全部 tool call 缓存，旧 turn 的 `toolCallId` 进入新 turn 后按缓存缺失处理；`replay=true` 的重放更新不写入缓存。权限请求的 `toolCallId` 未出现在当前 turn 缓存中时直接按 `default_deny` 拒绝（审计 `reason: "cache_miss"`），请求自身携带的 `kind` / `locations` 不能绕过缓存要求。该缓存是首版唯一的工具调用缓存；每个任务连接各自持有独立的 `PermissionController`（跨任务隔离），Issue #7 的状态事件归一化只生成工具调用事件摘要，不维护第二份缓存。
2. **字段合并**：缓存命中后，工具类型取缓存与请求中出现的所有 `kind`（任一不在规则内即不命中）；显式出现但非法的 `kind`（数字、空串、超过 64 字符、`null` 或其他非字符串）在权限请求或 `tool_call` / `tool_call_update` 中都会把该缓存的 `kindValid` 置为 false，并以 `default_deny` / `reason: "invalid_kind"` 拒绝，不再沿用旧缓存的合法 kind。路径取缓存与请求中所有 location 的并集，任一 location 字段不是数组、条目格式非法、为相对路径或位于规则前缀之外即不命中。
3. **维度为 AND**：规则同时定义 `tool_kinds` 与 `path_prefixes` 时两者都必须命中；只定义 `tool_kinds` 的规则按类型匹配，只定义 `path_prefixes` 的规则按路径匹配（仍需缓存命中且 locations 非空）。
4. **路径解析**：前缀与 location 都按原始路径逐段解析（不做会折叠 `..` 的词法规范化）：遇到符号链接时按链接目标继续解析，`link/..` 中的 `..` 作用于链接目标目录；不含符号链接的缺失尾段按词法保留，用于尚不存在的目标路径；悬空符号链接、缺失符号链接目标、符号链接环、缺失组件后的 `..` 及无法检查的路径一律 fail-closed。目录前缀含不可解析路径时该规则不参与命中。解析结果按目录边界比较（`/ws` 不匹配 `/ws-evil`）；Windows 与 macOS 大小写不敏感，Linux 大小写敏感。
5. **禁止的匹配维度**：`title`、选项 `name`、工具 `name`、通配符都不参与匹配。
6. **命中规则**：按配置顺序第一条命中的规则生效，审计记录其 ID（匿名规则记录 `allow[<index>]`）。

### Outcome 选择

| 情况 | 响应 |
| - | - |
| 命中规则且 `options` 中存在 `kind === "allow_once"` 的选项 | 选择第一个有效 `allow_once`，返回 `{ outcome: { outcome: "selected", optionId } }`。 |
| 命中规则但不存在 `allow_once`（例如只有 `allow_always`） | 按拒绝处理（`reason: "no_allow_once_option"`）。 |
| 拒绝（未命中、缓存缺失或没有 `allow_once`）且存在 `reject_once` | 选择第一个 `reject_once`。 |
| 否则存在 `reject_always` | 选择第一个 `reject_always`。 |
| 否则没有任何拒绝类选项 | 返回 `{ outcome: { outcome: "cancelled" } }`。 |

无论何种情况都不会自动选择 `allow_always`。选项缺少有效字符串 `optionId` 时视为不可选。

## 取消协同

- `AcpV1Adapter.cancel(sessionId)` 先调用 `onSessionCancel(sessionId)`，再由连接写出 `session/cancel` 通知。运行时把该钩子接到 `PermissionController.cancelSessionPermissions(sessionId, "session_cancel")`：将该会话标记为 cancelling，并立即对所有仍待处理的 `session/request_permission` 响应 `{ outcome: { outcome: "cancelled" } }`；随后调用 `markUnfinishedToolCallsCancelled(sessionId)`，对当前会话缓存中状态非终态的 tool call 预标记为 `cancelled` 并写入 `tool_call_update` 事件（`premarked=true`）。`acp_cancel_task` 的完整异步取消与强制终止流程见 [cancellation.md](./cancellation.md)。
- 权限请求的 `params.sessionId` 必须属于本连接已注册的 ACP 会话（运行时通过适配器 `getSession()` 校验）；未知会话返回 JSON-RPC `-32602` 并记录一次 `unknown_session_permission_request` 诊断，防止用未注册 sessionId 绕过 cancelling 标记或复用其他会话缓存。
- 处于 cancelling 的会话收到新的权限请求时直接返回 `cancelled`（`reason: "session_cancelling"`），直到下一次 `session/prompt` 派发前调用 `beginTurn(sessionId)` 清除标记。
- 待处理窗口包含 `beforeRespond` 阶段（默认等待 10ms 定时器，让同批次 `$/cancel_request` 与子进程退出事件先被观测），同批次到达的 `$/cancel_request` 可以先取消请求；`cancelPendingByRequestId(requestId, "cancel_request")` 只取消目标请求，其余请求继续按策略评估。
- 连接退出（`onExit`）、连接被丢弃或运行时关闭时立即 `dispose()` 所有待处理权限请求：处于 `disposed`、连接状态非存活或子进程已退出（含 Linux zombie 检测）时不再调用 `respondResult()` 写响应，也不再上报 `permission_response_failed`；若策略已算出允许/拒绝但响应写入前连接已关闭，审计决策改记为 `cancelled`、`reason: "connection_closed"`、`delivered: false`。
- 取消只影响权限响应与审计；turn 终态仍由 Agent 的 `session/prompt` 响应、#9 的取消流程与进程收尾决定。权限拒绝本身不会直接结束 turn。

## 审计事件

### `permission_decision`

每个权限请求在响应写出后向当前任务事件日志写入一条 `permission_decision` 事件（`src/store.mjs` 的 `appendEvent()`）。事件结构与 `payload`：

```json
{
  "seq": 1,
  "ts": "2026-12-19T00:00:00.000Z",
  "turn_id": "trn_...",
  "type": "permission_decision",
  "payload": {
    "task_id": "ct_...",
    "turn_id": "trn_...",
    "request_id": 801,
    "tool_call": {
      "tool_call_id": "call-1",
      "kind": "read",
      "title": "Read notes.txt",
      "locations": ["/absolute/path/to/workspace/notes.txt"]
    },
    "policy": "allowlist",
    "matched_rule": "read-workspace",
    "decision": "allowed",
    "reason": "allowlist_match",
    "outcome": { "outcome": "selected", "optionId": "allow-once-1" },
    "option": { "option_id": "allow-once-1", "kind": "allow_once" },
    "delivered": true,
    "decided_at": "2026-12-19T00:00:00.000Z"
  },
  "replay": false,
  "late": false,
  "truncated": false,
  "unknown": false
}
```

- `policy`：`allowlist`、`default_deny` 或 `cancelled`。
- `decision`：`allowed`、`denied` 或 `cancelled`；`reason` 取值包括 `allowlist_match`、`default_deny`、`cache_miss`、`invalid_kind`、`no_allow_once_option`、`session_cancel`、`session_cancelling`、`cancel_request`、`connection_closed`。
- `option` 为最终选中的选项（`optionId` 与 `kind`）；回落为 `cancelled` 响应时为 `null`。
- `delivered` 表示响应帧是否成功写入连接；连接已退出、已 dispose 或响应写入失败且连接已关闭时为 `false`，此时决策按 `cancelled` / `connection_closed` 记录。
- 摘要字段限制：`title` 先压缩为单行再截断到 120 字符；`locations` 最多 16 条且每条截断到 200 字符；`tool_call_id` 截断到 256 字符；`kind` 截断到 64 字符；`option_id` 与 `outcome.optionId` 共用同一脱敏限长结果（128 字符）；字符串 `request_id` 压缩单行并脱敏截断到 128 字符，数字 ID 原样保留；未支持方法的 `method` 压缩单行并脱敏截断到 128 字符。所有摘要字段在写入前统一经 `redactText()` 脱敏，命中凭据模式（`token=`、`Bearer`、`sk-` 等）或 profile `env` / `env_passthrough` 精确值时替换为 `[REDACTED]`。审计中的 `outcome.optionId` 从已脱敏的 `option_id` 重建，与发给 Agent 的协议响应（保留原始 optionId）相互独立。不记录完整命令、完整 prompt 或原始请求 params。
- 审计写入失败不改变已经发出的权限响应，仅记录一条 `permission_audit_failed` 警告日志（不含敏感内容）。

### `unsupported_client_request`

每个任务内每个未支持方法只记录一次（跨连接重连与 runtime 重启后仍按 `store.taskHasEvent()` 持久去重），`payload` 包含 `task_id`、`turn_id`、经单行化、脱敏并截断到 128 字符的 `method`、首次请求的 `request_id`（字符串同样单行化、脱敏并截断到 128 字符）与 `recorded_at`。

### 存储约定

`appendEvent({ task_id, turn_id, type, payload, replay, late, unknown })` 在当前 `TaskStore` 中向按任务隔离的内存事件缓冲追加条目，推进 `last_event_seq` / `earliest_available_seq`，且仅实时有效事件（`!replay && !late`）刷新 `last_event_at` 与 `updated_at`（回放与迟到事件不刷新活跃时间戳；重启后内存事件缓冲清空）。以下同时保留原 v1 JSONL 存储约束说明：状态写回失败时尽力把事件文件截回追加前长度，避免 `seq` 与文件内容不一致；事件文件存在非法行、乱序或尾部空行时拒绝追加并返回 `store_corrupt`。显式 `turn_id: null` 保留空归属，`late: true` 或指向已终态 turn/任务的事件强制 `turn_id: null` 并置 `late: true`；非空 `turn_id` 必须属于该任务。最终序列化 JSONL 行（含结尾换行）超过 `settings.max_event_bytes`（合法范围 512–16,777,216）时把 `payload` 替换为 `{ "truncated": true }` 并置 `truncated: true`，替换后仍超限则拒绝写入；`settings.max_events_per_task`（合法范围 0–1,000,000，`0` 表示空窗口）超限时裁剪最早连续前缀并推进 `earliest_available_seq`，降低保留策略时立即重新裁剪已有事件文件。`settings.max_event_bytes` 与 `settings.max_events_per_task` 在 runtime `open()`、`acp_create_task`、`acp_follow_up` 时从 `config.json` 同步到 store `retention`（值未变化时跳过写盘），两侧共享 `src/limits.mjs` 边界，非法范围在配置校验阶段返回 `invalid_params` / `config_invalid` 且不创建任务或启动子进程。`taskHasEvent({ task_id, type, predicate })` 在与写入相同的进程内队列中只读扫描该任务事件日志，用于 `unsupported_client_request` 等幂等查询。启动恢复 `recoverOnStartup()` 在清理不完整尾行后通过单一 `#reconcileEventStateWithLogs()` 对账每个任务的事件文件与状态：校正落后于事件文件尾部的 `last_event_seq` / `last_event_at`、对账 `earliest_available_seq` 并按 `max_events_per_task` 重新裁剪连续后缀，报告字段 `reconciled_event_sequences` 给出发生校正的任务数；保留窗口查询、游标 gap 与 `session/update` 全量归一化由 Issue #7 提供，见 [status-events.md](./status-events.md)。

## 风险说明与已知限制

- **allowlist 用于降低无人值守自动化风险，不是安全沙箱**。`tool_call` / `tool_call_update` 由外部 Agent 自行上报，策略只能按 Agent 上报的 `kind` 与 `locations` 判断，无法验证 Agent 实际执行的工具动作。外部 Agent 的进程权限、文件访问与命令执行边界仍由其自身沙箱、运行用户与操作系统权限决定。
- 建议只把低风险、可逆操作（例如工作区内的 `read`、`search`）放入 allowlist；`edit`、`delete`、`execute` 等高风险类型在授予自动允许前需要确认外部 Agent 的自身沙箱足够可靠。
- 路径检查与 Agent 真正访问文件之间存在时间差（TOCTOU）：权限通过后符号链接或文件可能被替换，路径前缀不提供文件系统级锁定。
- 首版不提供人工审批界面，也没有 `needs_input` 状态；所有权限请求即时得到允许、拒绝或 `cancelled` 响应，Agent 收到后继续或结束 turn，由 `session/prompt` 终态决定任务状态。
- 拒绝响应依赖 Agent 提供的 `options`：只有 `allow_*` 选项时用 `cancelled` outcome 拒绝，部分 Agent 对非取消场景的 `cancelled` 响应可能结束 turn。
- 真实外部 Agent 的权限行为差异在 Issue #10 的联调矩阵中验证并记录。

## 测试与验证

```powershell
# 权限策略与控制器单元测试
node --test --test-concurrency=1 test/permission-policy.test.mjs

# 运行真实子进程 fake ACP Agent 的权限、取消、未支持方法与审计集成测试
node --test --test-concurrency=1 test/permission-integration.test.mjs

# 包结构与 Manifest 自检
node scripts/validate-package.mjs
```

覆盖场景：默认拒绝与选项优先级（`reject_once` → `reject_always` → `cancelled`）、绝不自动选择 `allow_always`、allowlist 类型/路径 AND 命中、缓存缺失 fail-closed、请求与 `tool_call_update` 显式非法 `kind`（数字、空串、超长、`null`）fail-closed、非数组 locations、相对路径与畸形 location、前缀边界、符号链接加 `..` 越界、悬空符号链接、真实 POSIX 文件系统符号链接回归（在 Linux/macOS 上运行；Windows 上跳过，可在 Linux 容器中执行）、平台大小写差异、首条命中规则、并发权限请求、待处理请求整体/定向取消、cancelling 会话新请求自动取消、未注册会话与无碰撞缓存键、replay 更新忽略与 `beginTurn()` 清空 turn 缓存、`$/cancel_request`、`session/cancel` 钩子、`-32601` / `-32602` 错误与一次性事件、审计字段 `optionId` / `outcome` / `request_id` / `method` 整条序列化脱敏扫描与截断、非法配置启动前报错、`appendEvent` 的序号、截断、校验、回滚边界、事件已追加但状态未写崩溃窗口的启动对账与追加对账回归、`config.json` settings 在 `open()` / create / followUp 的同步与越界校验、`unsupported_client_request` 跨续派/重启持久去重，以及 Agent 权限请求后立即退出与已关闭传输 `dispose()` 的 `connection_closed` 审计与诊断抑制回归。
