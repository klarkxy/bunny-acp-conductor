# ACP 连接层（ACP v1）

> **历史版本说明（v1 基础归档）**：本文记录的是 Issue #3 阶段建立的底层连接层设计（核心传输模块 `src/acp/` 仍沿用，但配置/权限/进程治理已随 v2.1 演进，新增 `AcpDriver`、`CodexDriver`、`.cmd` shim 解包与可选空闲复用）。当前运行时整体契约见 [ADR 0002](./adr/0002-v2-thin-substrate.md)、[ADR 0003](./adr/0003-v2-1-task-ownership.md) 与 [agent-matrix.md](./agent-matrix.md)。

本文记录 Issue #3 落地的 ACP Client 连接层：JSON-RPC 2.0 over stdio 传输、`initialize` 与能力协商、按 profile 管理外部 Agent 子进程、会话基础方法封装与 `session/update` 路由。协议边界以 [ADR 0001](./adr/0001-v1-architecture.md) 第 7、8、11 节为准；任务映射、业务 MCP 工具与结果回传由后续 Issue 实现；权限策略、取消协同与未支持 Client 能力处理由 Issue #6 实现，见 [permissions.md](./permissions.md)。

## 模块

| 文件 | 职责 |
| - | - |
| `src/acp/protocol.mjs` | `initialize` 请求构造、响应结构校验、`protocolVersion: 1` 严格协商、能力解析与能力探测函数。 |
| `src/acp/errors.mjs` | 结构化 `AcpError`、JSON-RPC 错误分类、Agent 错误文本脱敏与截断。 |
| `src/acp/jsonrpc.mjs` | JSON-RPC 2.0 over stdio：每行一条消息、请求 ID 管理、超时、入站请求上下文（含真实 `requestId`）、通知回调、协议诊断。 |
| `src/acp/connection.mjs` | 子进程启动与生命周期：复用 `prepareLaunchPlan` 的 profile/cwd/env 白名单校验，stderr 环形尾部采集，退出前等待 stdout/stderr 收敛（含 `exitStreamDrainMs` 有界兜底），正常关闭、异常退出检测与进程退出清理。 |
| `src/acp/sessions.mjs` | `AcpSession` 对象：持有 `sessionId`、`cwd`、更新监听器与重放标记。 |
| `src/acp/adapter.mjs` | `AcpV1Adapter`：`initialize`、`newSession`、`loadSession`、`resumeSession`、`prompt`、`cancel`、`respondPermission`、`shutdown`，`onAgentRequest` / `onSessionUpdate` / `onSessionCancel` / `onCancelRequest` 钩子，以及按协商版本注册的 `PROTOCOL_HANDLERS`。 |
| `src/permissions.mjs` | `PermissionPolicy` 与 `PermissionController`：fail-closed 权限评估、工具调用缓存、待处理权限取消与审计事件（见 [permissions.md](./permissions.md)）。 |
| `src/acp/index.mjs` | 连接层统一导出。 |

## 传输与诊断

- 每条 JSON-RPC 消息序列化为单行 JSON，以 `\n` 结束；入站同时接受 `\r\n` 行尾。
- 请求 ID 在每个连接内从 1 递增；响应按 ID 匹配，支持乱序响应与跨 chunk 的半行数据。
- 控制面与准备阶段请求默认带超时（默认 30s，可用 `requestTimeoutMs` / `initializeTimeoutMs` / `sessionSetupTimeoutMs` 配置），超时返回 `request_timeout`，`details` 包含 `phase`、`method`、`timeout_ms` 与 `request_id`；超时只移除该待处理请求。`timeoutMs: null` 表示不设超时；`session/prompt` 固定使用该模式，按 ADR 不设 turn 墙钟上限，延迟到达的 `stopReason` 继续通过原请求进入既有状态路径。
- stdout 出现非 JSON、结构非法、超长行（默认 4 MiB）或未知响应 ID 时，记录有界、脱敏的协议诊断事件；超长行同时关闭连接并终止本插件启动的子进程。
- Agent 发起的请求回调签名为 `handler(method, params, context)`，`context` 为 `{ requestId, respondResult(result), respondError(code, message, data) }`，其中 `requestId` 是入站消息的真实 ID。回调可同步返回 `{ result }` / `{ error }`，可返回 `{ deferred: true }` 后通过保存的 `context` 或 `transport.respondResult(requestId, ...)` 异步应答，也可在回调内直接调用 `context.respondResult()`。同一 `id` 在待响应期间再次出现时，连接层以 `-32600` 明确拒绝重复请求并记录一次 `duplicate_request_id` 诊断，原待响应请求保持完整，随后仍可正常应答。
- Agent 发起的请求默认返回 JSON-RPC `-32601`，同一方法只记录一次诊断；`AcpV1Adapter` / `connectAcpAgent` 支持传入 `onAgentRequest(method, params, context)` 接管 `session/request_permission` 等入站请求，默认仍返回 `-32601`。运行时把该钩子接到 `PermissionController.handleAgentRequest()`：`session/request_permission` 按 profile 权限策略即时响应，其他方法返回 `-32601` 并写一次性事件。
- `onSessionUpdate(sessionId, update, { replay })` 在 `session/update` 投递给会话监听器前触发，运行时用它缓存 `tool_call` / `tool_call_update` 供权限 allowlist 使用；`onSessionCancel(sessionId)` 由 `cancel()` 在写出 `session/cancel` 前触发；`onCancelRequest(params)` 处理入站 `$/cancel_request` 通知，返回 `true` 表示已应答目标权限请求。
- 日志沿用 `src/log.mjs` 的字段白名单与脱敏器，只记录 `profile_id`、`error_code`、`count` 等诊断字段；prompt 与 Agent 正文不进入日志。
- stderr 单独采集，只保留固定字节数的 UTF-8 安全尾部（默认 16 KiB，可由 `stderrLimitBytes` 配置），输出前执行脱敏并再次按字节截断。

## 握手与能力协商

`initialize` 发送：

```json
{
  "protocolVersion": 1,
  "clientCapabilities": {},
  "clientInfo": { "name": "bunny-acp-conductor", "title": "Bunny ACP Conductor", "version": "0.1.0" }
}
```

- 响应中的 `protocolVersion` 必须严格等于 `1`。返回 `2` 或其他版本时立即关闭连接、终止自有子进程，并返回 `protocol_version_unsupported`（`details.requested = 1`、`details.returned = <值>`）。
- 成功响应解析出 `agentCapabilities`（`loadSession`、`promptCapabilities`、`mcpCapabilities`、`sessionCapabilities.resume` / `list`）、`agentInfo` 与 `authMethods`；响应中未声明或值非 `true` 的能力按不支持处理。
- JSON-RPC 错误码 `-32022` 或 `initialize` 错误数据表明版本不匹配时归类 `protocol_version_unsupported`；其他 `initialize` 错误归类 `handshake_failed`。
- `-32000`（Authentication required）归类 `auth_required`，错误提示由外部 Agent 自身 CLI 完成登录。插件不调用 `authenticate`，不保存或注入凭据；`authMethods` 非空不视为握手失败。

## 子进程生命周期

- 启动前复用 `prepareLaunchPlan` 校验 profile、`cwd` 范围与可执行文件，生成最小系统环境变量、`env_passthrough` 值与 `env` 常量，并以 `shell: false` 启动。
- 每个连接跟踪自己启动的子进程，记录 PID 与退出信息；进程退出钩子在插件进程退出时终止仍存活的自有子进程。其他进程保持原样。
- 子进程 `exit` 事件到达后先进入 `exiting`：等待 stdout/stderr 数据投递完毕并自然 `end`/`close` 后再收敛退出状态、拒绝剩余待处理请求并销毁流，因此尾部合法响应（`initialize` 成功、`-32000`、`-32022`、`session/prompt` 终态等）与 stderr 诊断不会被 `process_exited` 覆盖或丢失；等待受 `exitStreamDrainMs`（默认 1000ms）有界兜底，防止孙进程继承管道句柄导致连接无法收敛。
- `close()` 先关闭 stdin 等待正常退出，再按宽限时间升级到 `kill()` 与强制终止；重复调用返回同一 Promise。子进程异常退出时，所有待处理请求以 `process_exited` 拒绝，`onExit` 监听器收到退出码与信号。
- `env` 常量值与 `env_passthrough` 的实际值注册到本次连接的脱敏集合。

## 会话方法封装

`newSession`、`loadSession`、`resumeSession` 的 `cwd` 在发送请求前都通过 profile 的 `allowed_cwd_roots` 绝对路径白名单校验（真实路径解析，与启动校验共用 `prepareLaunchPlan`），非法时返回 `cwd_not_allowed` 且不写线协议请求；通过后发送规范化后的绝对路径。

`AcpV1Adapter` 的方法与能力约束：

| 方法 | 线协议 | 能力要求 | 说明 |
| - | - | - | - |
| `newSession(cwd)` | `session/new` 请求 | 基线必需 | `cwd` 经 profile 白名单校验后发送 `{ cwd, mcpServers: [] }`，要求返回非空 `sessionId`，注册会话对象。 |
| `prompt(sessionId, blocks)` | `session/prompt` 请求 | 基线必需 | 首版只接受非空 `text` 内容块；不设运行时长超时（`timeoutMs: null`）；返回 `{ stop_reason }`，未知或迟到的 `stopReason` 按字符串保留。 |
| `cancel(sessionId)` | `session/cancel` 通知 | 基线必需 | 先触发 `onSessionCancel(sessionId)` 钩子（运行时把待处理权限请求响应为 `cancelled` 并标记该会话 cancelling），再立即写出通知，无响应。 |
| `loadSession(sessionId, cwd, { onUpdate })` | `session/load` 请求 | `loadSession === true` | `cwd` 经 profile 白名单校验；请求期间到达的 `session/update` 以 `replay: true` 路由；Agent 返回 JSON-RPC 错误时归类 `session_unresumable`；`request_timeout`、`process_exited`、`protocol_error` 与 `auth_required` 保持原错误码并附带 `session_id` 诊断。 |
| `resumeSession(sessionId, cwd, { onUpdate })` | `session/resume` 请求，必要时回退 `session/load` | `sessionCapabilities.resume` 或 `loadSession` | `cwd` 经 profile 白名单校验；声明了 `resume` 时优先调用；Agent 返回 `-32601` 且声明 `loadSession` 时回退到 `session/load`；两者均未声明时直接返回 `session_unresumable` 且不写线协议请求；准备阶段 `request_timeout` / `process_exited` 与 `auth_required` 保持原错误码并附带 `session_id`。 |
| `respondPermission(requestId, outcome)` | Agent 请求的响应 | — | 校验 `selected` + `optionId` 或 `cancelled` 两种 outcome，并匹配当前待响应的 Agent 请求 ID；权限策略由 `PermissionController` 通过入站请求上下文应答，见 [permissions.md](./permissions.md)。 |
| `shutdown()` | — | — | 调用 `connection.close()`。 |

`session/update` 通知按 `params.sessionId` 路由到已注册的 `AcpSession`：会话对象通过 `onUpdate(listener)` 订阅，事件结构为 `{ sessionId, update, replay }`。未知会话 ID 与其他未知通知只记录一次性诊断事件。`$/cancel_request` 通知交由 `onCancelRequest(params)` 处理；未提供钩子或目标不在待处理权限请求中时忽略并记录一次 `cancel_request_ignored` 诊断。`loadSession` / `resumeSession` 的 `onUpdate` 选项在请求发出前挂载监听器，用于接收重放更新并在响应后继续接收后续更新。

适配器按协商出的 `protocolVersion` 从 `PROTOCOL_HANDLERS` 选择，首版只注册 v1 handler；未来 v2 以新增 handler 的方式接入。

## 结构化错误

| 错误码 | 触发场景 |
| - | - |
| `spawn_failed` | 子进程创建抛错或 spawn 阶段收到 error 事件。 |
| `agent_unavailable` / `cwd_not_allowed` / `invalid_params` | 启动前 profile、cwd 或参数校验失败；`session/new`、`session/load`、`session/resume` 的 `cwd` 为相对路径或超出 `allowed_cwd_roots` 时返回 `cwd_not_allowed`。 |
| `handshake_failed` | `initialize` 返回结构非法或一般 JSON-RPC 错误。 |
| `protocol_version_unsupported` | 返回的 `protocolVersion` 非 1，或 `-32022` / 版本不匹配错误。 |
| `auth_required` | `-32000` 认证错误（含 `session/new`、`session/load`、`session/resume`、`session/prompt`）；`session/load` / `session/resume` 的该错误附带 `session_id`。 |
| `request_timeout` | 控制面或准备阶段请求（`initialize`、`session/new`、`session/load`、`session/resume` 等）在超时预算内未收到响应；保留 `phase`、`method`、`timeout_ms`、`request_id`，恢复调用另附 `session_id`。`session/prompt` 不设运行时长超时。 |
| `process_exited` | 子进程退出、stdout 关闭、超长行关闭或显式关闭连接。 |
| `agent_error` | `initialize` 之外的 Agent JSON-RPC 错误响应（如 `-32601`、`-32602`、`-32603`、`-32002`），`details` 携带 `jsonrpc_code` 与脱敏 `agent_message`。 |
| `protocol_error` | 真正的协议违规：非法 JSON、非法结构、超长行、非法结果结构、JSON-RPC `-32700` / `-32600`、错误对象缺少整数 `code`、或未知会话 ID 等。 |
| `session_unresumable` | 能力缺失，或恢复阶段 Agent 返回 JSON-RPC 错误且无可用回退（`details` 保留 `cause_code: agent_error`、原 `jsonrpc_code` 与 `session_id`）。 |
| `unsupported_content_block` | prompt 含非 `text` 内容块。 |

## 测试与验证

fake ACP Agent 位于 `test/fixtures/fake-acp-agent.mjs`，由 Node 启动并通过 `--scenario` 与 `--trace` 控制行为与记录收到的线协议消息。覆盖场景包括：正常握手与会话、版本 2 拒绝、`-32000` 认证错误、`initialize` 一般错误与版本错误、非法 JSON 行、能力缺失、`session/resume` 回退 `session/load`、会话不存在、`session/prompt` 超过默认超时与迟到 `stopReason`、`session/new` / `session/load` / `session/resume` 的 `cwd` 越界与相对路径拒绝、`session/resume` / `session/load` 无回包超时与进程退出、`session/resume` 认证错误附 `session_id`、`-32602` / `-32603` 错误码、prompt 期间进程退出、异常退出、入站请求真实 `requestId` 上下文与 deferred 应答、重复 in-flight `id` 拒绝与原请求保留、退出事件后尾部 stdout 响应与 stderr 收敛、孙进程占用管道的 `exitStreamDrainMs` 有界兜底、真实进程尾部响应/stderr 压力回归、stderr 洪水脱敏、非法 transport 选项与构造失败不泄漏子进程、进程退出钩子清理。`cancel()` 钩子、权限请求、`$/cancel_request`、未支持方法与审计事件的测试见 [permissions.md](./permissions.md)。

```powershell
# Issue #3 定向测试
node --test --test-concurrency=1 test/acp-protocol.test.mjs test/acp-transport.test.mjs test/acp-connection.test.mjs

# 包结构与 Manifest 自检
node scripts/validate-package.mjs
```

真实 ACP Agent 握手记录见 Issue #3 的 PR 描述；本机 `opencode 1.19.0` 的 `opencode acp` 已完成 `initialize` 握手并记录解析后的版本、`agentInfo`、能力与 `authMethods`。
