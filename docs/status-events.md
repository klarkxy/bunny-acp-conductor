# 状态回传与事件流查询

> **历史版本说明（v1 实现归档）**：本文记录的是早期 v1 阶段 JSONL 落盘事件与旧状态/等待接口的设计归档。当前 v2.1 统一由 `acp_inspect` 提供内存增量事件、有界等待、`snapshot_source` 与外部磁盘快照语义，详见 [tool-reference.md](./tool-reference.md) 与 [ADR 0003](./adr/0003-v2-1-task-ownership.md)。

本文记录 Issue #7 落地的状态摘要、事件归一化与持久化、游标分页和有界等待实现：`acp_get_status`、`acp_list_events`、`acp_wait`。语义依据见 [ADR 0001](./adr/0001-v1-architecture.md) 第 6、7.6、9.5、10 节；存储基础见 [storage.md](./storage.md)，创建与续派见 [conductor.md](./conductor.md)，连接层见 [acp-connection.md](./acp-connection.md)。

## 模块

| 文件 | 职责 |
| - | - |
| `src/conductor/events.mjs` | `session/update` 归一化、未知更新原样存档标记、工具调用摘要与结构化脱敏。 |
| `src/store.mjs` | `appendEvent()`（对象参数、返回事件对象）、`listEvents()` 事件持久化与游标查询；`max_event_bytes` 最终 JSONL 行上限与载荷截断、`max_events_per_task` 前缀裁剪与策略变更即时应用；启动恢复时清理不完整尾行、对账事件日志并重新应用保留上限。 |
| `src/conductor/runtime.mjs` | 通过适配器 `onSessionUpdate` 钩子接收会话更新并写入事件流，区分 `replay` 与 `late`；实现 `acp_get_status`、`acp_list_events`、`acp_wait`；运行时关闭时唤醒等待者。 |
| `src/acp/jsonrpc.mjs` / `src/acp/adapter.mjs` | 传输层在响应行同步位置触发 `onSyncResult` 钩子；适配器据此同步注册 `session/new` 会话、切换 `session/load` 重放边界、标记 prompt 响应已到达（`onResponseSettled`），并在 `session/update` 行通过 `onSessionUpdate` 钩子按线协议顺序交付。 |
| `server.mjs` / `src/mcp-server.mjs` | 通过既有 stdio MCP 工具面暴露新增的三个工具。 |

## 状态与 `acp_get_status`

任务状态沿用 Issue #4 落地的 9 个状态：`created`、`starting`、`running`、`cancelling`、`completed`、`cancelled`、`failed`、`interrupted`、`unknown`。首版无人值守，没有 `needs_input` 状态；状态由存储事务事件驱动，转换校验、原因与时间戳在 `transitionTask` / `transitionTurn` 中完成，非法转换被拒绝并返回 `invalid_state_transition`。

`acp_get_status` 接受 `task_id` 与可选的 `bunny_item_id` / `bunny_task_id` 映射校验，只读且无副作用。存在映射校验失败时返回 `task_mapping_mismatch`，未知任务返回 `task_not_found`。成功返回：

| 字段 | 说明 |
| - | - |
| `task_id`、`bunny_item_id`、`bunny_task_id`、`agent_profile_id`、`cwd` | 任务映射与配置摘要。 |
| `status`、`prompt_delivered` | 任务状态与 task 级投递投影。 |
| `current_turn` | 当前 turn 的 `turn_id`、`seq`、`phase`、`stop_reason`、`prompt_delivered`、`outcome`、`forced_cancel`、`reason`、`started_at`、`finished_at`、`error`（仅 `code`/`message`/`retryable`）。 |
| `external_session_id` | 已绑定外部会话 ID；绑定前为 `null`。 |
| `last_event_seq`、`earliest_cursor`、`last_event_at` | 最近分配的事件序号、保留窗口起点、最近实时有效事件时间（`replay`/`late` 事件只推进 `last_event_seq`，不刷新 `last_event_at` 与 `updated_at`）。 |
| `last_error` | 任务最后错误（`code`/`message`/`retryable`）或 `null`。 |
| `blocking_reason` | 仅终态失败/不确定任务给出阻塞结论：`failed` 取最后错误码或 turn 原因；`unknown`、`interrupted` 取错误码或 turn 原因；其余状态（含进行中、`completed`、`cancelled`）为 `null`。 |
| `cancel_requested_at`、`created_at`、`updated_at` | 取消接受时间与任务时间戳。 |
| `superseded_by_task_id` | 旧任务被安全替代时指向新任务，否则为 `null`。 |

创建、续派、完成、失败、取消与崩溃恢复后的状态都通过同一摘要返回；例如启动恢复把未完成已派发 turn 置为 `interrupted` 时，`current_turn.reason` 与 `blocking_reason` 给出 `conductor_restarted_while_running`。

## 事件归一化与归属

`session/update` 按到达顺序归一化为任务事件，事件字段固定为：

`seq`、`ts`、`turn_id`（可为 `null`）、`type`、`payload`、`replay`、`late`、`truncated`、`unknown`。

| 输入 `sessionUpdate` | 事件 `type` | `payload` 与处理 |
| - | - | - |
| `agent_message_chunk`、`agent_thought_chunk`、`user_message_chunk`、`subagent_update`、`session_message`、`session_message_chunk`、`compaction_summary_chunk` | 同名 | 保留除 `sessionUpdate` 外的更新字段（含 `content` 文本），逐字段脱敏。流式 chunk 各自成为独立事件，保持到达顺序。 |
| `tool_call` | `tool_call` | 摘要为 `toolCallId`、`kind`、`status`、`title`、`locations`（`path`/`line`，最多 50 条）；权限缓存由同一 `onSessionUpdate` 调用链上的 `PermissionController` 更新。 |
| `tool_call_update` | `tool_call_update` | 记录 `toolCallId` 及出现的 `kind`、`status`、`title`、`locations`；`status=failed` 时附脱敏限长的 `output_summary`（最多 2048 字符）。 |
| `plan`、`plan_update`、`plan_removed`、`available_commands_update`、`current_mode_update`、`config_option_update`、`session_info_update`、`usage_update`、`notice`、`compaction_update` | 同名 | 保留除 `sessionUpdate` 外的更新字段并脱敏。 |
| 未知 `sessionUpdate`、非对象更新，或缺少 `toolCallId` 的工具更新 | `unknown_update` | 原样保存脱敏后的更新，`unknown=true`，不丢弃、不崩溃。 |

事件归属规则：

- 任务处于非终态且当前 turn 未终态时，事件归属当前 turn（`turn_id` 为当前 turn ID，`late=false`）。
- `session/load` 重放期间的更新写入事件流并置 `replay=true`；重放事件归属正在准备的新 turn，但结果聚合阶段按 `replay` 排除，不计入当前 turn 输出。
- 迟到事件：任务或当前 turn 已终态，或 prompt 响应已到达（`onResponseSettled` 标记），或取消协调器开始强制终止后到达的更新，均以 `turn_id=null`、`late=true` 记录到任务级事件流，不改变终态或结果。
- 线协议行顺序：JSON-RPC 传输在同步逐行循环中处理响应行时立即调用 `onSyncResult` 钩子，不等待 Promise 微任务。同一 stdout 读块内的 `update\nresponse` 按更新在前记为当前 turn 事件；`response\nupdate` 与错误响应后的 update 均记为 `turn_id=null, late=true`。`session/new` 响应行同步注册会话，同块紧随的 `session/update` 仍由适配器 `onSessionUpdate` 钩子捕获并写入事件流；`session/load` 响应行同步结束重放，之后的更新 `replay=false`。
- 事件归属在收到通知的同步位置捕获当前 `turn_id` 并随 `appendEvent` 显式传入；迟到事件显式传入 `turn_id=null` 与 `late=true`。
- 未知会话 ID 的更新由连接层忽略并记录一次诊断事件，不进入任何任务事件流。

## 持久化、游标与保留

在当前 `TaskStore` 实现中，事件保存在按任务隔离的内存缓冲（任务记录仅落盘 `tasks/<task_id>.json`，重启后内存事件缓冲清空）。每次追加同步更新 `task.last_event_seq` 与保留起点 `task.earliest_available_seq`，仅实时有效事件（`!replay && !late`）刷新 `task.last_event_at` 与 `task.updated_at`（回放与迟到事件只推进游标，不刷新活跃时钟）。以下保留策略与游标分页说明同时记录了原 v1 持久化设计参考：

- **单行上限**：`max_event_bytes` 合法范围 `512..16777216`（默认 65,536），限制单个事件最终序列化 JSONL 行（含结尾换行）的 UTF-8 字节数。完整事件行超限时把 `payload` 替换为 `{"truncated":true}` 并置 `truncated=true`，事件保留原 `seq`，重算后的最终行仍受同一上限约束；若事件封装本身仍超过上限（例如极长 `turn_id`），`appendEvent` 拒绝写入并返回校验错误，不写出超限行。
- **数量上限**：`max_events_per_task` 合法范围 `0..1000000`（默认 20,000）。超限时裁剪最早连续前缀，事件文件与 `earliest_available_seq` 保持连续后缀，不制造中间空洞；`0` 表示保留窗口为空，`earliest_available_seq = last_event_seq + 1`。降低 `max_events_per_task` 时，`setRetentionPolicy` 立即对所有已有事件文件重新应用裁剪。
- **配置来源与边界**：`conductor` 在创建与续派前把 `config.json` 的 `settings.max_event_bytes` 与 `settings.max_events_per_task` 同步到存储保留策略；两侧共享 `src/limits.mjs` 的合法范围，配置校验越界时在创建/续派前返回 `invalid_params`（`details.reason=config_invalid`），不会出现配置校验通过后写入存储保留策略失败的情况。
- **存储接口**：`store.appendEvent({ task_id, turn_id, type, payload, replay, late, unknown })` 返回写入的事件对象；显式 `turn_id:null` 保留 `null`，`late:true` 强制 `turn_id=null`，非空 `turn_id` 必须属于该任务且终态 turn 自动视为迟到事件；每次追加前对账事件文件尾部的最大 `seq`，避免崩溃后复用序号。
- **崩溃恢复**：启动恢复丢弃事件文件末尾不完整行，通过单一的 `#reconcileEventStateWithLogs()` 对账有效事件行的最大 `seq`、`last_event_at` 与保留起点，并重新应用 `max_events_per_task` 裁剪（必要时重写为连续后缀并推进 `earliest_available_seq`），修复“事件行已落盘但状态未更新”的崩溃窗口；`recoverOnStartup()` 以 `reconciled_event_sequences` 返回发生校正的任务数，后续追加继续单调递增。

`acp_list_events` 按游标分页：

- 入参 `task_id`、`after_cursor`（默认 0）、`limit`（默认 100，最大 500）及可选 Bunny 映射校验。
- 返回 `events[]`（按 `seq` 升序）、`next_cursor`（已返回最后一页的最后 `seq`；无返回时保持 `after_cursor`）、`has_more`、`earliest_cursor`、`trimmed_before`、`gap`。
- `after_cursor < earliest_cursor - 1` 表示游标落入已裁剪前缀：返回 `gap=true`、`trimmed_before=true`，并从 `earliest_cursor` 开始返回；调用方据此重置续读位置，不会静默跳过。相同快照、相同游标与 `limit` 返回同一页，不重不漏。

## 有界等待 `acp_wait`

`acp_wait` 为只读、幂等、有界等待：`task_id`、可选 `after_cursor`、`timeout_ms`（0–30000，默认 15000）与可选 Bunny 映射校验。

- `after_cursor` 省略时取调用时的 `last_event_seq`；提供时与当前 `last_event_seq` 比较。
- 满足以下任一条件立即返回 `timed_out=false`、`changed=true`：任务状态、当前 turn 或 `prompt_delivered` 相对调用时发生变化；或出现 `seq > after_cursor` 的新事件（包括调用时已经存在的积压事件）。
- 达到 `timeout_ms` 仍无变化时返回 `timed_out=true`、`changed=false`，这是正常结果而非错误。
- 返回值包含 `cursor`（返回时的 `last_event_seq`，用于继续 `acp_list_events`）以及 `acp_get_status` 的全部摘要字段。等待不消费游标，重复调用安全。
- 运行时关闭会唤醒等待者并返回带 `details.reason="runtime_closing"` 的错误，避免关闭被长等待阻塞。

## 工具调用缓存

工具调用缓存统一由 Issue #6 的 `PermissionController` 维护：每个任务连接持有独立实例（跨任务隔离），容量上限 512 条并按最近使用顺序淘汰最旧条目；`#dispatchPrepared` 在每个 turn 派发前调用 `beginTurn(sessionId)` 清空该会话缓存，`observeSessionUpdate` 忽略 `replay=true` 的重放更新。Issue #7 的 `onSessionUpdate` 调用链同时触发权限观察与状态事件归一化，事件归一化只生成 `tool_call`/`tool_call_update` 摘要，不维护第二份缓存，也不重复挂载会话监听器。

## 脱敏与日志

事件 `payload` 的结构化脱敏逐字段进行：敏感键名（`authorization`、`token`、`secret`、`passwd`、`api_key`、`credential` 等）替换为 `"[REDACTED]"`；字符串值经过统一 `redactText`，匹配 `Authorization`、`Bearer`、`sk-`、赋值式令牌与 URL 内嵌凭据；profile 的 `env` 常量与 `env_passthrough` 实际值作为精确替换项登记。日志只记录 `task_id`、`turn_id`、`profile_id`、错误码与计数，不写 Agent 正文或凭据。

## 定向测试

```powershell
node --test --test-concurrency=1 test/store-events.test.mjs test/conductor-events.test.mjs test/permission-integration.test.mjs test/permission-policy.test.mjs test/conductor.test.mjs test/conductor-mcp.test.mjs
node --test --test-concurrency=1 test/store-core.test.mjs test/store-recovery.test.mjs test/store-migrations.test.mjs test/store-retention-lock.test.mjs test/store-review-regressions.test.mjs test/store-lock-race.test.mjs test/acp-protocol.test.mjs test/acp-transport.test.mjs test/acp-connection.test.mjs test/mcp-server.test.mjs test/tool-schemas.test.mjs test/paths-log.test.mjs test/profiles.test.mjs test/manifest.test.mjs
node scripts/validate-package.mjs
```

`test/store-events.test.mjs` 覆盖对象签名追加与返回事件、分页不重不漏与重启可读、最终 JSONL 行字节上限与 `{truncated:true}` 载荷、未知/重放标记、显式 `turn_id:null` 与 `late:true` 强制清空 turn 归属、越界 turn 拒绝、前缀裁剪与 gap 语义、策略降低即时裁剪、`max_events_per_task=0`、参数校验与崩溃恢复对账/再裁剪。`test/conductor-events.test.mjs` 覆盖归一化与脱敏、传输层同步结果钩子顺序、单次 `write` 合并的 update+response、response+update、错误响应+update、`session/new` 响应+update 真实子进程反例、运行时事件写入与 `acp_get_status`/`acp_list_events` 一致性、`acp_wait` 的积压/新事件/状态变化/超时/关闭路径、`session/load` 重放、延迟迟到事件、重启可读、配置保留边界与截断、失败/取消/中断状态摘要。`test/permission-integration.test.mjs` 与 `test/permission-policy.test.mjs` 一起验证权限审计事件与归一化更新共享同一事件流、512 条 LRU 工具缓存、`beginTurn()` 清理、重放忽略与跨任务隔离。`test/conductor-mcp.test.mjs` 通过 `server.mjs` 实际 stdio MCP 调用验证三个新工具的往返。

## 边界与已知限制

- 取消、超时与进程收尾（Issue #9，见 [cancellation.md](./cancellation.md)）在开始强制终止时把对应连接条目的 `lateUpdates`/`forceCancelling` 置真，后续更新按本 Issue 的 `late` 约定以 `turn_id=null`、`late=true` 归档，随后把强制取消或不确定终态写入存储。
- 终态结果固化、分页输出与 transcript 导出由 Issue #8 实现，见 [results.md](./results.md)；本 Issue 的事件流承担状态回传、工具调用摘要与增量查询，结果聚合读取事件流并独立固化。
- 首版以查询与有界等待为主，不主动推送通知到 Bunny。
- 真实外部 ACP Agent 的联调矩阵由 Issue #10 记录；本 Issue 的自动化与 MCP 往返使用内置 fake ACP Agent 子进程，不改动外部 Agent 登录态或 MiniMax Code 配置。
