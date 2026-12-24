# 取消、超时与进程收尾（Issue #9）

> **历史版本说明（v1 实现归档）**：本文主体记录早期 v1 阶段（旧取消入口、`store/processes.json`）的设计归档（文末可能附有后续增量说明）。当前 v2.1 统一取消入口为 `acp_cancel`、单次收尾协调与六类计时（`stall_timeout_ms` / `turn_timeout_ms` / `acp_idle_unload_ms`），请以 [ADR 0003](./adr/0003-v2-1-task-ownership.md)、[tool-reference.md](./tool-reference.md) 与 [security-and-operations.md](./security-and-operations.md) 为准。

本文记录 Issue #9 落地的异步取消、宽限期强制终止、准备/派发超时收尾、自有子进程树回收与重启清理。语义依据见 [ADR 0001](./adr/0001-v1-architecture.md) 第 6.2、8.2、9.1、9.3、10.2、11 节；存储基础见 [storage.md](./storage.md)，连接层见 [acp-connection.md](./acp-connection.md)，权限协同见 [permissions.md](./permissions.md)，状态与事件见 [status-events.md](./status-events.md)。

## 模块

| 文件 | 职责 |
| - | - |
| `src/conductor/runtime.mjs` | `acp_cancel_task` 接受入口与幂等响应；每任务后台取消协调器（prepared / dispatching / dispatched 分派）；`session/cancel` 发送与 `cancel_grace_ms` 等待；宽限期届满强制终止与终态固化；`cancel_requested`、`cancel_diagnostics` 事件与生命周期日志；启动遗留进程清理与自有进程登记。 |
| `src/acp/process-tree.mjs` | 跨平台进程树终止：Windows 使用 `taskkill /PID <pid> /T /F` 并以直接 PID 终止兜底；POSIX 以独立进程组 `process.kill(-pid, "SIGKILL")` 终止进程树并以单 PID 兜底；提供固定预算的退出确认与同步退出钩子版本。 |
| `src/acp/connection.mjs` | POSIX 子进程以 `detached: true` 启动为进程组组长；`terminate({ confirmTimeoutMs })` 幂等强制终止进程树、等待真实退出并保留尾随 stdout/stderr 以捕获迟到更新；`close()` 升级终止同样作用于进程树；进程退出钩子终止自有进程树。 |
| `src/store/process-registry.mjs` | `store/processes.json` 自有进程登记（任务、PID、进程创建时间、写入时间），串行原子写，启动清理用。 |
| `src/permissions.mjs` | `PermissionController` 记录工具调用状态并新增 `markUnfinishedToolCallsCancelled(sessionId)`，供取消时预标记未完成 tool call；`session/cancel` 钩子仍通过 `cancelSessionPermissions()` 把待处理权限请求回为 `cancelled`。 |
| `src/store/domain.mjs` / `src/store.mjs` | `transitionTurn` 允许 `cancelling` 任务下 `prepared → unknown`（预派发取消无法确认终止时的诊断终态），其他任务的 `prepared → unknown` 保持拒绝。 |
| `test/fixtures/fake-acp-agent.mjs` | 新增 cancel 场景：响应取消并允许续派、取消期间返回 `end_turn` / JSON-RPC 错误 / `-32800`、取消时崩溃、忽略取消并挂起、忽略取消并持续更新、强制终止后迟到更新、取消后到达权限请求、会话建立挂起、可选孙进程 PID 文件。 |
| `test/conductor-cancel.test.mjs` | 取消、幂等、宽限强制终止、进程树回收、迟到事件、超时、重启清理与权限协同的定向集成测试。 |

## `acp_cancel_task`

入参：`task_id`，可选 `reason`（≤512 字符，写入事件前脱敏并压成单行、限 256 字符）与可选 `bunny_item_id` / `bunny_task_id` 映射校验。

成功响应：

| 字段 | 说明 |
| - | - |
| `task_id` | 目标任务 ID。 |
| `accepted` | 本次调用是否对应一个已被接受的取消（首次接受与仍在 `cancelling` 的重复调用为 `true`；终态 no-op 为 `false`）。 |
| `status` | 接受后的当前状态（通常为 `cancelling`；并发收敛后可能是终态）。 |
| `already_terminal` | 任务在调用时已是终态、本次为无副作用 no-op 时为 `true`。 |
| `cancel_requested_at` | 取消接受时间；未取消过为 `null`。 |
| `cancel_grace_ms` | 当前 profile 的取消宽限期；profile 配置不可用时为 `null`（协调器按默认 10,000 ms 处理）。 |

错误：未知任务返回 `task_not_found`，映射校验失败返回 `task_mapping_mismatch`，与其余 task 级工具一致。

幂等边界：

- 首次接受在存储事务中把任务置为 `cancelling` 并写 `cancel_requested_at`，追加 `cancel_requested` 事件后立即返回，不等待宽限期。
- 任务处于 `cancelling` 时重复调用只返回当前状态，不重复发送 `session/cancel`、不启动第二个协调器。
- 终态调用不修改状态、不追加事件，返回 `already_terminal=true`。`cancelled` 的任务可继续进行符合条件的 `acp_follow_up`；强制取消（`forced_cancel=true` 且 `prompt_delivered="unknown"`）不允许续派。
- 并发首次调用由存储转换串行化：一个成功写入 `cancelling`，其余读取到最新状态并按上述规则返回。

## 按 turn 阶段分派

| 接受时 turn 阶段 | 协调器行为 | 终态与字段 |
| - | - | - |
| `prepared`（`created`/`starting`，确定尚未派发） | 不发送 `session/cancel`。立即把连接条目的 `lateUpdates`/`forceCancelling` 置真，终止自有子进程树并等待最长固定 5,000ms 退出确认。 | 确认退出或本来无进程：`cancelled`、`forced_cancel=true`、`prompt_delivered=false`、`stop_reason=null`、`reason="cancelled_before_dispatch"`。无法确认：`unknown`、`prompt_delivered="unknown"`、`reason="cancel_termination_unconfirmed"`。存在 ExternalBinding 且 `prompt_delivered=false` 时后续可续派；新任务未绑定时可同创建幂等键安全重试。 |
| `dispatching` | 只记录取消接受事实，不并发写 `session/cancel`，不启动宽限期。等待当前派发写入结果或同一 `setup_timeout_ms` 截止时间。 | 截止前完成 `dispatched` 落盘：保持 `cancelling` 进入已派发取消路径。写失败/持久化失败或到达截止仍为 `dispatching`：`unknown`、`prompt_delivered="unknown"`、`reason="prompt_dispatch_unknown"`，取消失败不改变该终态，同时强制终止自有进程树。 |
| `dispatched`（`running` 或派发写成功后） | 通过适配器 `cancel(sessionId)` 触发权限钩子并对待处理权限请求回 `cancelled`、预标记未完成 tool call；同一连接写出 `session/cancel`。后台等待 `session/prompt` 响应至多 `cancel_grace_ms`。 | 宽限期/强制终止开始前到达的合法响应决定终态，见下表。宽限期届满仍无响应：置 `forceCancelling`/`lateUpdates` 后强制终止进程树并等待 5,000ms 退出确认。确认退出：`cancelled`、`forced_cancel=true`、`prompt_delivered="unknown"`、`stop_reason=null`、`reason="cancel_grace_expired"`，不可续派。无法确认：`unknown`、`prompt_delivered="unknown"`、`reason="forced_cancel_exit_unconfirmed"`，错误 details 含 `retry_safe=false` 与终止诊断。等待期间连接丢失且无响应：`unknown`、`reason="cancel_connection_lost"`。 |

已派发取消等待期间的响应优先级：

| 响应 | 终态 | 字段 |
| - | - | - |
| 合法非 `cancelled` stopReason（`end_turn`、`max_tokens`、`max_turn_requests`、`refusal`） | `completed` | `forced_cancel=null`、`prompt_delivered=true`，保留原 stopReason；取消请求被结果取代，可续派。 |
| stopReason `cancelled` 或 JSON-RPC 错误 `-32800` | `cancelled` | `forced_cancel=false`、`stop_reason="cancelled"`、`prompt_delivered=true`；连接保持存活以复用会话，可续派。 |
| 非 `-32800` 的 JSON-RPC 错误响应 | `failed` | `forced_cancel=null`、`prompt_delivered=true`，保留错误码与失败阶段；关闭自有连接，不可续派。 |
| 进程/连接在无响应时消失 | `unknown` | `prompt_delivered="unknown"`、`reason="prompt_response_unknown"`，不重放。 |

一旦开始强制终止，`entry.forceCancelling` 与 `entry.lateUpdates` 同步置真：之后到达的 `session/update` 以 `turn_id=null`、`late=true` 写入任务级事件流，之后到达的 `session/prompt` 响应只记录诊断日志 `prompt_response_ignored_after_forced_cancel`，不改写取消终态。终态后到达的更新同样由存储强制按迟到事件归档。

## 超时与预算

- `setup_timeout_ms`（profile 配置，1,000–90,000ms）：沿用 #5 的准备与派发总预算；超时按真实阶段收敛，`dispatching` 阶段超时转 `unknown` 并通过进程树终止回收自有进程（固定 5,000ms 确认预算）。
- `cancel_grace_ms`（profile 配置，1,000–300,000ms）：已派发 turn 等待 Agent 以响应确认取消的上限；不阻塞 `acp_cancel_task` 返回。
- V2 运行层（`ConductorCoreV2`）支持可选 `config.json` `settings.stall_timeout_ms`（默认 `1800000`ms，`0` 关闭；仅在执行阶段计算且挂起审批期间暂停）、`settings.turn_timeout_ms`（默认 `0` 关闭；自受理起计含准备、执行与审批）与 `settings.acp_idle_unload_ms`（默认 `0` 逐轮关闭；正值对健康 ACP 连接启用空闲复用，活动轮次被取消/失败/超时后不会回池，空闲连接在超时、容量淘汰或宿主关闭/EOF 时有界回收进程树并释放 `owner`；对已终态任务调用 `acp_cancel` 保持无副作用返回 `already_terminal: true`；Codex 始终逐轮退出）；到期走统一取消与退出确认路径，不自动重放 prompt。v1 遗留工具不启用上述看门狗与空闲池。

## 自有进程登记与回收

- 每次启动外部 Agent 子进程后，运行时立即在 `store/processes.json` 登记 `{ task_id, pid, profile_id, started_at, recorded_at }`，随后异步采集进程创建时间写入 `started_at`。连接退出、连接被丢弃或取消/超时回收后删除对应记录（仅当记录的 PID 匹配）。
- 进程终止覆盖整棵自有进程树：Windows 使用 `taskkill /PID <pid> /T /F`，失败或残留时以直接 PID 终止兜底；POSIX 子进程以 `detached` 启动为进程组组长，使用 `process.kill(-pid, "SIGKILL")` 清理进程组并以单 PID 终止兜底。
- 插件进程退出钩子同步终止仍存活的自有子进程树；`runtime.close()` 中止取消协调器、强制终止全部自有连接进程树、释放权限请求与流句柄，并等待后台任务落定后关闭存储。
- 启动时运行时只处理 `store/processes.json` 中本插件自有记录：先检查进程是否存活；再比较记录的 `started_at` 与当前进程创建时间（容差 5,000ms）。匹配才视为自有遗留进程并终止进程树；PID 被复用、启动时间不符或记录缺少创建时间时跳过并移除记录，不触碰其他进程。日志记录 `legacy_process_cleaned`、`legacy_process_skipped`、`legacy_process_not_alive` 与 `process_registry_failed`。

## 事件与日志

- `cancel_requested`：接受取消时写入当前 turn 事件；`payload` 含 `task_id`、`turn_id`、脱敏限长的 `reason`、`cancel_grace_ms`、`requested_at`。
- `tool_call_update`（`premarked: true`）：发送 `session/cancel` 时，对当前会话缓存中状态非 `completed`/`failed`/`cancelled` 的 tool call 逐个写入 `status="cancelled"` 预标记事件；已终态 tool call 不重复标记。
- `cancel_diagnostics`：记录取消或强制终止收尾结论，`payload` 含 `outcome`（`cancelled`/`unknown`）、`forced_cancel`、`prompt_delivered`、`reason`、`grace_ms` 与 `forced_termination`（`confirmed`、`method`、`pid`、`exit_code`、`signal`、`process_alive`、`taskkill_code`、`signal_sent` 与脱敏限长的 `stderr_summary`）。事件写入失败只记录 `turn_event_append_failed` 警告。
- 生命周期日志：`task_cancel_requested`、`task_cancel_pre_dispatch`、`task_cancel_pre_dispatch_unconfirmed`、`task_cancel_forced`、`task_cancel_forced_unconfirmed`、`task_cancel_dispatch_timeout`、`task_cancel_connection_lost`、`task_cancel_failed`（会话取消发送失败或协调器异常）与 `prompt_response_ignored_after_forced_cancel`；字段只包含 `task_id`、`turn_id`、`profile_id`、`error_code` 与计数。

## 权限协同

- `acp_cancel_task` 对已派发 turn 调用 `AcpV1Adapter.cancel(sessionId)`；适配器在写出 `session/cancel` 前触发 `onSessionCancel`，运行时先 `cancelSessionPermissions(sessionId, "session_cancel")` 立即把待处理 `session/request_permission` 回为 `{ outcome: "cancelled" }`，再 `markUnfinishedToolCallsCancelled(sessionId)` 生成预标记事件。
- 取消后、强制终止前新到达的权限请求因会话处于 `cancelling` 直接返回 `cancelled`，审计原因记为 `session_cancelling`；下一次 `session/prompt` 派发前 `beginTurn(sessionId)` 清除取消标记与工具缓存，使续派会话恢复常规 fail-closed 评估。

## 后续集成点

- **Issue #8 结果回收与诊断**：取消终态的结果固化与诊断汇总已由 Issue #8 接入，见 [results.md](./results.md)。Agent 确认取消、宽限期强制终止取消、预派发取消确认/未确认与取消 `unknown` 终态都会写入结果文件，并从 turn 字段、`cancel_diagnostics` 事件与错误 details 汇总 `diagnostics`（含 `phase="cancel"`、`prompt_delivered`、`retry_safe`、退出码与 stderr 摘要）；`prepared → unknown` 结果在恢复时保持 `unknown/prompt_delivered=unknown`。
- **Issue #10 真实 Agent 联调**：使用本 Issue 的 fake Agent 场景与定向测试作为协议基线；真实第三方 Agent 对 `session/cancel` 的响应差异、权限请求时序与进程树行为在联调矩阵中记录。

## 定向测试

```powershell
node --test --test-concurrency=1 test/conductor-cancel.test.mjs
node --test --test-concurrency=1 test/conductor.test.mjs test/conductor-events.test.mjs test/permission-integration.test.mjs test/permission-policy.test.mjs test/acp-connection.test.mjs test/acp-transport.test.mjs test/acp-protocol.test.mjs test/conductor-mcp.test.mjs
node --test --test-concurrency=1 test/store-core.test.mjs test/store-recovery.test.mjs test/store-migrations.test.mjs test/store-retention-lock.test.mjs test/store-review-regressions.test.mjs test/store-lock-race.test.mjs test/store-events.test.mjs test/mcp-server.test.mjs test/tool-schemas.test.mjs test/paths-log.test.mjs test/profiles.test.mjs test/manifest.test.mjs
node scripts/validate-package.mjs
```

覆盖要点：

- 响应取消的 Agent：待处理 tool call 预标记、权限请求取消、状态到 `cancelled`、`forced_cancel=false`、`stop_reason="cancelled"`、`prompt_delivered=true`、`cancel_requested` 脱敏、终态后迟到更新、重复取消 no-op、未知/映射不符错误以及同会话续派成功。
- 忽略取消的 Agent：宽限期届满强制终止自有进程树（含 Windows 真实孙进程与 POSIX 进程组），`forced_cancel=true`、`prompt_delivered="unknown"`、强制终止后更新进入 late 事件、`cancel_diagnostics` 与日志、进程登记与孙进程清理、不可续派。
- 取消期间崩溃转 `unknown` 且不重放；取消期间 `end_turn` 转 `completed` 可续派；取消期间 JSON-RPC 错误转 `failed`；`-32800` 转 Agent 确认取消并保持连接可续派。
- 准备阶段（`initialize` 挂起、`session/new` 挂起与 `session/resume` 挂起）预派发取消：不发送 `session/cancel` 与 prompt、终止确认后 `cancelled`、创建安全重试与有绑定续派；无法确认终止转 `unknown`。
- `dispatching` 阶段取消：等待当前派发写入后进入已派发取消；相同 `setup_timeout_ms` 截止仍为 `dispatching` 时转 `unknown` 且不写 prompt 帧。
- 强制终止无法确认退出：已派发与预派发路径分别收敛为 `unknown` 并保留诊断。
- 运行时关闭回收自有进程树与孙进程；重启读取终态或恢复 `interrupted` 且不重放；启动清理按 PID+创建时间只终止自有遗留进程并跳过无关进程。
- 取消后会到达的权限请求返回 `cancelled` 并记录 `session_cancelling` 审计；MCP stdio 往返覆盖 `acp_cancel_task` 的异步接受与重复 no-op。
