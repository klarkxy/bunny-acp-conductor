# 创建任务与续派（会话建立、prompt turn、恢复续派）

> **历史版本说明（v1 实现归档）**：本文记录的是早期 v1 阶段旧创建/续派入口与常驻连接模型的设计归档。当前 v2.1 已统一为单套 `ConductorRuntime` + `acp_dispatch`（默认逐轮独立进程，可选 `acp_idle_unload_ms` 复用）与 `TaskStore`，详见 [ADR 0002](./adr/0002-v2-thin-substrate.md)、[ADR 0003](./adr/0003-v2-1-task-ownership.md) 与 [tool-reference.md](./tool-reference.md)。

本文记录 Issue #5 落地的任务创建与续派实现：`acp_create_task`、`acp_follow_up`、会话恢复、同 task 并发保护、创建/续派幂等与崩溃后不重放。语义依据见 [ADR 0001](./adr/0001-v1-architecture.md) 第 6、7、9、10 节；存储实现见 [storage.md](./storage.md)，连接层见 [acp-connection.md](./acp-connection.md)。

## 模块

| 文件 | 职责 |
| - | - |
| `src/conductor/prompt.mjs` | prompt 文本块规范化、大小上限校验、能力校验、`prompt_sha256` / 字节数/摘要计算，以及脱敏限长的 turn 请求记录构造。 |
| `src/conductor/runtime.mjs` | `ConductorRuntime`：配置/profile/cwd 校验、创建与续派流程、连接与进程复用、会话恢复、派发提交点、并发与幂等处理、后台 turn 终态收敛；为每个连接接入 `PermissionController`（权限策略、未支持方法、审计事件，见 [permissions.md](./permissions.md)）。 |
| `src/conductor/index.mjs` | conductor 模块统一导出。 |
| `src/acp/jsonrpc.mjs` / `src/acp/adapter.mjs` | 新增 `startRequest()` / `dispatchPrompt()`：在写 stdin 前等待 `beforeWrite` 钩子，写帧后等待流写入完成（flush），返回 `requestId` 与响应 Promise，供派发提交点使用。 |
| `src/store.mjs` | `createTask` / `followUp` 支持可选的 `maxConcurrentTurns` 原子并发上限检查；新增 `writeTurnRequest()` / `readTurnRequest()` 固化 `store/turns/<turn_id>.request.json`。 |
| `server.mjs` / `src/mcp-server.mjs` | MCP 工具面接入 `acp_create_task` 与 `acp_follow_up`；stdio 关闭或收到 SIGINT/SIGTERM 时等待 runtime 释放连接与数据目录锁。 |

## acp_create_task

1. 入口校验 `bunny_item_id`、`bunny_task_id`、`agent_profile_id`、`cwd`、`prompt` 与 `idempotency_key`；配置缺失或非法返回 `invalid_params`，profile 不存在返回 `profile_not_found`。
2. `prepareLaunchPlan` 解析 profile、可执行文件与 `cwd` 真实路径；`cwd` 不在 `allowed_cwd_roots` 内时返回 `cwd_not_allowed`。校验失败时不创建 task、不启动子进程。
3. 计算规范化 fingerprint（`agent_profile_id`、规范化 `cwd`、`prompt_sha256`）并调用 `store.createTask(input, { maxConcurrentTurns })`。新建时原子写入 task（`created`）、首 turn（`prepared`，`seq=1`）与创建幂等索引；profile 并发已满返回 `profile_concurrency_limit`（`retryable: true`）。
4. 同幂等键重试：
   - 同指纹、可严格复用：返回既有 task 与当前状态（`reused: true`），不新建会话、不重发 prompt。
   - 预派发失败（终态 `failed`/`cancelled`、`prompt_delivered=false`、无绑定且所有 turn 未进入派发）：安全替代创建新 task，返回 `reused: false`、`reattempt: true`、`previous_task_id`，旧 task 写 `superseded_by_task_id`。
   - 同键不同指纹返回 `idempotency_conflict`；其余不可重试状态返回 `create_retry_not_allowed`。
5. 新 task 进入 `starting`（若 `created → starting` 存储转换失败，立即把 `prepared` turn 与 task 收敛为 `failed`、`prompt_delivered=false`，错误 `details` 带 `task_id`、`turn_id`、`status` 与 `prompt_delivered`），按 `setup_timeout_ms` 总预算启动 `AcpConnection` 并完成 `initialize`（v1 严格协商）；随后校验 prompt 能力、调用 `session/new`，并用 `store.bindSession()` 原子持久化 `external_session_id`、`agent_info` 与能力快照。
6. 派发首个 turn 前写入脱敏限长的 `turns/<turn_id>.request.json`（并调用 `PermissionController.beginTurn(sessionId)` 清除该会话的取消标记），随后按固定提交边界发送 `session/prompt`：
   - 写 stdin 前：持久化 turn `prepared → dispatching`（含 `jsonrpc_request_id`，`prompt_delivered=unknown`）；
   - 写帧并等待 flush；
   - 持久化 `dispatching → dispatched`（task 转 `running`）；
   - 同步工具调用在这里返回 `task_id`、`external_session_id`、`turn_id`、`status: "running"`、`prompt_delivered: "unknown"`，不等待 turn 完成。
7. 后台等待 `session/prompt` 响应并落库基础终态：合法 stopReason → `completed`（`prompt_delivered=true`）；`cancelled` → `cancelled`；带 `jsonrpc_code` 的 JSON-RPC 错误响应 → `failed`（`prompt_delivered=true`，错误经连接层脱敏）；进程退出/连接断开/响应不可解析 → `unknown`（`prompt_delivered=unknown`）。`completed` 保留连接供续派复用；`failed`/`unknown` 关闭自有连接。

## acp_follow_up

1. 校验 prompt 与 task 存在性；加载 task 对应的 profile。调用 `store.followUp(input, { maxConcurrentTurns })` 原子完成幂等查重、同 task 单 in-flight 检查、可续派状态校验与 slot 检查，并在同一次提交中创建下一序号 turn（`prepared`）与置 task 为 `starting`。
2. 同 `(task_id, idempotency_key)` 同 prompt hash 返回既有 turn 与当前状态（`reused: true`），不重发；同键不同 prompt 返回 `idempotency_conflict`；进行中返回 `turn_in_progress`（`retryable: true`，含当前状态）；不可续派返回 `task_not_followable`。
3. 若 runtime 内该 task 的连接仍存活且持有同一 `external_session_id`，直接复用子进程、连接与会话；否则重新启动子进程并完成 `initialize`，再按当前协商能力恢复：
   - 声明 `sessionCapabilities.resume`：优先 `session/resume`；
   - 返回 `-32601` 且声明 `loadSession`，或仅声明 `loadSession`：调用 `session/load`；
   - 两者都未声明或恢复失败：返回 `session_unresumable`（`details` 含 `task_id`、`turn_id`、`status: "failed"`、`prompt_delivered: false`、`capabilities` 与原因/错误码），本次 turn 与 task 落库 `failed`，保留原绑定并关闭自有连接，绝不静默 `session/new`。
4. 会话就绪后写入本次 turn 请求记录，并走与创建相同的 `dispatching → 写 stdin + flush → dispatched` 提交边界；成功后返回同一 `external_session_id`、新 `turn_id` 与 `status: "running"`。若 `prepareProfileLaunch`（配置/profile/cwd 校验）失败，本次 turn 与 task 落 `failed`，同时关闭该 task 已保留的存活连接。

## 超时、恢复与并发边界

- **准备超时与提交点**：`setup_timeout_ms` 是 spawn + `initialize` + `session/new`/恢复 + prompt 校验 + 请求记录 + 写 stdin/flush + 持久化 `dispatched` 的总墙钟预算。超时收敛与在途 `beforeWrite`（`prepared → dispatching` 持久化）串行：超时后先等待该挂起转换落定，再按持久化后的真实阶段收敛——仍为 `prepared` → turn/task `failed`（`request_timeout`、`prompt_delivered=false`）；已落盘 `dispatching` → `unknown`（`request_timeout`、`prompt_delivered=unknown`）并回收自有连接。`beforeWrite` 返回后、写 stdin 前重新检查截止时间，截止后不再写请求帧。
- **派发失败**：`dispatching` 持久化之后写 stdin 失败或持久化 `dispatched` 失败一律落库 `unknown`；`prepared` 阶段失败落库 `failed`。所有失败路径（含创建 `starting` 转换失败与续派 `prepareProfileLaunch` 校验失败）关闭本 task 自有连接。
- **连接受管与关闭**：连接在子进程创建后立即登记到受管集合，覆盖 `initialize`、`session/resume`/`session/load`、`session/new` 等准备阶段。`runtime.close()` 设置关闭标记并拒绝新派发，关闭全部自有连接（含在途准备连接），等待在途 handler 与后台响应收尾完成后再关闭 store 并释放数据目录锁；`server.mjs` 的 stdio 关闭与 SIGINT/SIGTERM 等待 `runtime.close()` 完成。
- **同 task 保护**：由存储事务保证同一 task 同时最多一个 in-flight turn；并发的续派返回 `turn_in_progress`，并发的同键创建由创建幂等索引收敛为同一 task。
- **跨 task 并行**：不同 task 各自拥有独立子进程与外部会话；同一 profile 的非终态 turn 数量在 `createTask`/`followUp` 事务内按 `max_concurrent_turns` 原子校验，超过返回 `profile_concurrency_limit`，不排队、不自动重试。
- **崩溃与不重放**：进程崩溃后由存储启动恢复把 `dispatching`/`dispatched` 且无终态结果的 turn 置为 `interrupted`（`prompt_delivered=unknown`）；`prepared` 且未接受取消的 turn 置为 `failed`（`prompt_delivered=false`）。重试同创建幂等键返回已恢复状态；新续派键返回 `task_not_followable`；任何路径都不自动重放 prompt。
- **prompt 内容**：首版仅接受 `text` 块（至少一个非空块、合并文本 ≤256 KiB）；其他内容块（含 `image`、`audio`、`resource`、`resource_link`）返回 `unsupported_content_block`，并在能力校验中记录对应 `promptCapabilities` 探测结果。
- **结果与事件**：本 Issue 只落库 turn 基础状态与请求记录；归一化事件流、状态查询/等待工具由 Issue #7 实现，取消、超时收尾与进程树回收由 Issue #9 实现（见 [cancellation.md](./cancellation.md)），终态结果分页由 Issue #8 实现。

## 定向测试

```powershell
node --test --test-concurrency=1 test/conductor.test.mjs test/conductor-mcp.test.mjs test/conductor-e2e.test.mjs
node --test --test-concurrency=1 test/store-core.test.mjs test/store-recovery.test.mjs test/store-migrations.test.mjs test/store-retention-lock.test.mjs test/store-review-regressions.test.mjs test/store-lock-race.test.mjs test/acp-protocol.test.mjs test/acp-transport.test.mjs test/acp-connection.test.mjs test/mcp-server.test.mjs
node scripts/validate-package.mjs
```

`test/conductor.test.mjs` 使用内置 fake ACP Agent 真实子进程与临时数据目录覆盖：创建与续派同会话复用、幂等重试与冲突、创建预派发失败安全替代、并发同键创建、同 task 冲突拒绝、不同 task 并行与 profile 并发上限/槽位释放、`session/resume` 恢复、`session/load` 恢复、resume 方法不存在回退 load、`session_unresumable`（能力缺失与恢复失败）、派发后真实进程崩溃恢复 `interrupted` 且不重放、prompt 期间子进程退出落库 `unknown`、JSON-RPC prompt 错误落库 `failed` 且脱敏、恢复超时、输入校验与映射不符、慢 dispatching 持久化叠加 `setup_timeout` 时按真实阶段收敛 `unknown` 且不写 prompt 帧、`created → starting` 转换失败收敛 `failed` 并可安全重试、续派 `prepareProfileLaunch` 失败回收该 task 已有连接、runtime 关闭中止在途准备连接并拒绝新派发。`test/conductor-mcp.test.mjs` 通过 `server.mjs` 实际 stdio MCP 调用验证创建与续派链路，以及 stdio 关闭时等待在途恢复 handler 收尾并快速退出。

完整闭环（创建 → 状态/事件 → 续派 → 结果 → transcript → 取消，含幂等、并发冲突、崩溃恢复、能力差异与脱敏）的端到端自动化在 `test/conductor-e2e.test.mjs`；真实外部 ACP Agent 的联调结果与兼容差异见 [agent-matrix.md](./agent-matrix.md)。测试使用独立临时目录与 fake ACP Agent 或本机已有登录态，不改动外部 Agent 登录态与 MiniMax Code 配置。
