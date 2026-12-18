# 状态回传与事件流查询

本文记录 Issue #7 落地的状态摘要、事件归一化与持久化、游标分页和有界等待实现：`acp_get_status`、`acp_list_events`、`acp_wait`。语义依据见 [ADR 0001](./adr/0001-v1-architecture.md) 第 6、7.6、9.5、10 节；存储基础见 [storage.md](./storage.md)，创建与续派见 [conductor.md](./conductor.md)，连接层见 [acp-connection.md](./acp-connection.md)。

## 模块

| 文件 | 职责 |
| - | - |
| `src/conductor/events.mjs` | `session/update` 归一化、未知更新原样存档标记、工具调用摘要与缓存更新、结构化脱敏。 |
| `src/store.mjs` | `appendEvent()`、`listEvents()` 事件持久化与游标查询；`max_event_bytes` 载荷截断、`max_events_per_task` 前缀裁剪；启动恢复时清理不完整尾行并对账事件日志。 |
| `src/conductor/runtime.mjs` | 订阅 ACP 会话更新并写入事件流，区分 `replay` 与 `late`；实现 `acp_get_status`、`acp_list_events`、`acp_wait`；维护工具调用缓存；运行时关闭时唤醒等待者。 |
| `src/acp/adapter.mjs` | `dispatchPrompt()` 增加 `onResponseSettled` 回调，用于按真实响应顺序判定迟到事件。 |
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
| `last_event_seq`、`earliest_cursor`、`last_event_at` | 最近分配的事件序号、保留窗口起点、最近事件时间。 |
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
| `tool_call` | `tool_call` | 摘要为 `toolCallId`、`kind`、`status`、`title`、`locations`（`path`/`line`，最多 50 条），并更新运行时工具调用缓存。 |
| `tool_call_update` | `tool_call_update` | 记录 `toolCallId` 及出现的 `kind`、`status`、`title`、`locations` 并更新缓存；`status=failed` 时附脱敏限长的 `output_summary`（最多 2048 字符）。 |
| `plan`、`plan_update`、`plan_removed`、`available_commands_update`、`current_mode_update`、`config_option_update`、`session_info_update`、`usage_update`、`notice`、`compaction_update` | 同名 | 保留除 `sessionUpdate` 外的更新字段并脱敏。 |
| 未知 `sessionUpdate`、非对象更新，或缺少 `toolCallId` 的工具更新 | `unknown_update` | 原样保存脱敏后的更新，`unknown=true`，不丢弃、不崩溃。 |

事件归属规则：

- 任务处于非终态且当前 turn 未终态时，事件归属当前 turn（`turn_id` 为当前 turn ID，`late=false`）。
- `session/load` 重放期间的更新写入事件流并置 `replay=true`；重放事件归属正在准备的新 turn，但结果聚合阶段按 `replay` 排除，不计入当前 turn 输出。
- 迟到事件：任务或当前 turn 已终态，或 prompt 响应已到达（`onResponseSettled` 标记），或取消协调器开始强制终止后到达的更新，均以 `turn_id=null`、`late=true` 记录到任务级事件流，不改变终态或结果。响应与更新在同一读块内到达时，按线协议行顺序判定：响应行先到即视为迟到。
- 未知会话 ID 的更新由连接层忽略并记录一次诊断事件，不进入任何任务事件流。

## 持久化、游标与保留

事件追加到 `store/events/<task_id>.jsonl`，每行一个 JSON 事件；每次追加同步更新 `task.last_event_seq`、`task.last_event_at` 与保留起点 `task.earliest_available_seq`。事件写入与状态更新在同一存储事务内串行执行，`listEvents()` 通过同一队列读取，避免读到半提交状态。

- **载荷上限**：`max_event_bytes`（默认 65,536）限制单个事件 `payload` 的序列化字节数；超限时把 `payload` 替换为按 UTF-8 安全截断的 JSON 文本前缀字符串并置 `truncated=true`，事件保留原 `seq`。
- **数量上限**：`max_events_per_task`（默认 20,000）超限时裁剪最早连续前缀，事件文件与 `earliest_available_seq` 保持连续后缀，不制造中间空洞。`max_events_per_task` 配置为 `0` 时保留窗口为空，`earliest_available_seq = last_event_seq + 1`。
- **配置来源**：`conductor` 在创建与续派前把 `config.json` 的 `settings.max_event_bytes` 与 `settings.max_events_per_task` 同步到存储保留策略。
- **崩溃恢复**：启动恢复丢弃事件文件末尾不完整行，并对账有效事件行的最大 `seq`、`last_event_at` 与保留起点，修复“事件行已落盘但状态未更新”的崩溃窗口；后续追加继续单调递增。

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

## 脱敏与日志

事件 `payload` 的结构化脱敏逐字段进行：敏感键名（`authorization`、`token`、`secret`、`passwd`、`api_key`、`credential` 等）替换为 `"[REDACTED]"`；字符串值经过统一 `redactText`，匹配 `Authorization`、`Bearer`、`sk-`、赋值式令牌与 URL 内嵌凭据；profile 的 `env` 常量与 `env_passthrough` 实际值作为精确替换项登记。日志只记录 `task_id`、`turn_id`、`profile_id`、错误码与计数，不写 Agent 正文或凭据。

## 定向测试

```powershell
node --test --test-concurrency=1 test/store-events.test.mjs test/conductor-events.test.mjs test/conductor.test.mjs test/conductor-mcp.test.mjs
node --test --test-concurrency=1 test/store-core.test.mjs test/store-recovery.test.mjs test/store-migrations.test.mjs test/store-retention-lock.test.mjs test/store-review-regressions.test.mjs test/store-lock-race.test.mjs test/acp-protocol.test.mjs test/acp-transport.test.mjs test/acp-connection.test.mjs test/mcp-server.test.mjs test/tool-schemas.test.mjs test/paths-log.test.mjs test/profiles.test.mjs test/manifest.test.mjs
node scripts/validate-package.mjs
```

`test/store-events.test.mjs` 覆盖追加游标单调、分页不重不漏与重启可读、载荷截断、未知/重放标记、前缀裁剪与 gap 语义、迟到事件、参数校验与崩溃恢复对账。`test/conductor-events.test.mjs` 覆盖归一化与脱敏、工具调用摘要与缓存、运行时事件写入与 `acp_get_status`/`acp_list_events` 一致性、`acp_wait` 的积压/新事件/状态变化/超时路径、`session/load` 重放、同读块与延迟迟到事件、重启可读、配置保留策略与截断、失败/取消/中断状态摘要。`test/conductor-mcp.test.mjs` 通过 `server.mjs` 实际 stdio MCP 调用验证三个新工具的往返。

## 边界与已知限制

- 取消、超时与进程收尾（Issue #9）会在开始强制终止时把对应连接条目标记为迟到来源并把强制取消写入存储；本 Issue 提供 `late` 显式标记与 `entry.lateUpdates` 接点。
- 终态结果固化、分页输出与 transcript 导出属于 Issue #8；本 Issue 的事件流只承担状态回传、工具调用缓存与增量查询，结果聚合保持独立。
- 首版以查询与有界等待为主，不主动推送通知到 Bunny。
- 真实外部 ACP Agent 的联调矩阵由 Issue #10 记录；本 Issue 的自动化与 MCP 往返使用内置 fake ACP Agent 子进程，不改动外部 Agent 登录态或 MiniMax Code 配置。
