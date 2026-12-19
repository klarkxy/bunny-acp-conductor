---
name: acp-conductor
description: Select and call local ACP conductor tools to create tasks, continue sessions, track status and events, collect results and transcripts, and cancel work.
---

# ACP Conductor 使用流程

本技能描述通用的工具选择与调用顺序。工具 schema 与项目权威文档是参数细节的依据；项目提供权威设定文档时，以文档为准。

## 工具选择

- 查看可用 agent 与 profile：`acp_list_agents`
- 创建外部任务并派发首个 turn：`acp_create_task`
- 在同一外部会话续派新 turn：`acp_follow_up`
- 查看任务摘要与当前 turn：`acp_get_status`
- 有界等待状态或事件变化：`acp_wait`
- 按游标增量读取事件：`acp_list_events`
- 读取终态结果与诊断：`acp_get_result`
- 分页读取消息与事件记录：`acp_get_transcript`
- 取消当前 turn 或准备阶段：`acp_cancel_task`

## 创建任务

1. 需要选择 profile 时先调用 `acp_list_agents`，读取 `profile_id`、权限策略摘要与允许的工作目录范围。
2. 调用 `acp_create_task`，提供 `bunny_item_id`、`bunny_task_id`、`agent_profile_id`、`cwd`、`prompt` 与 `idempotency_key`。
3. `prompt` 使用 text 块数组，例如 `[{"type":"text","text":"..."}]`；至少包含一个非空文本块，合并文本控制在 256 KiB 内。
4. 保存返回的 `task_id`、`turn_id` 与 `status`，后续查询与续派使用 `task_id`。
5. 重试同一次创建时复用原来的 Bunny 标识与 `idempotency_key`，由服务端返回既有任务或安全重试结果。

## 续派

1. 先确认任务处于可续派终态；可用 `acp_get_status` 查看 `status`、`prompt_delivered` 与 `current_turn`。
2. 调用 `acp_follow_up`，提供 `task_id`、新的 `prompt` 与新 turn 的 `idempotency_key`；需要校验映射时同时提供 `bunny_item_id` 与 `bunny_task_id`。
3. 同一次续派重试时复用相同的 `task_id` 与 `idempotency_key`。
4. 返回 `turn_in_progress` 时先查询当前状态，等当前 turn 结束后再决定下一步。

## 查询与等待

1. 用 `acp_get_status` 获取任务摘要、当前 turn 与最后错误。
2. 需要等待变化时调用 `acp_wait`，传入上一页或上一条通知中的游标与合适的 `timeout_ms`。
3. `acp_wait` 超时表示本次等待窗口结束，返回结果仍包含当前状态与游标；继续轮询时带入最新游标。
4. 用 `acp_list_events` 按 `after_cursor` 与 `limit` 分页读取事件；将返回的 `next_cursor` 作为下次请求的 `after_cursor`。出现 `gap` 或 `trimmed_before` 时，从 `earliest_cursor` 继续读取保留窗口内的事件。

## 结果与记录

1. 任务到达终态后调用 `acp_get_result` 读取固化结果与诊断；需要指定 turn 时传入 `turn_id`。
2. 按返回的 `next_cursor` 继续分页，直到 `has_more` 为 false；结果在终态后保持稳定，重复读取一致。
3. 需要完整消息与事件摘要时调用 `acp_get_transcript`，按 `cursor` 与 `limit` 分页，同样处理 `gap` 与 `trimmed_before`。
4. 非终态返回 `final=false` 时，先通过 `acp_get_status` 或 `acp_wait` 跟踪进度；`result_not_ready` 表示结果尚未固化，可按 `retryable=true` 稍后再读。

## 取消

1. 调用 `acp_cancel_task`，提供 `task_id` 与可选的简短 `reason`；reason 只写非敏感描述。
2. 取消是异步入口：记录返回的 `status`、`already_terminal` 与 `cancel_grace_ms`，随后用 `acp_get_status`、`acp_wait` 或 `acp_get_result` 跟踪终态与 `forced_cancel`。
3. 重复调用 `acp_cancel_task` 会返回当前状态；对终态任务返回无副作用的既有状态。

## 错误与重试

工具失败时返回统一结构 `{ "ok": false, "error": { "code", "message", "retryable", "details" } }`。

- `retryable: true`：可以稍后用相同参数与相同幂等键重试，例如并发上限、实例锁或结果未就绪。
- `retryable: false`：根据 `code`、`message` 与 `details` 修正输入、profile、工作目录或等待用户处理，再按工具语义决定是否创建新任务。
- `idempotency_conflict`：核对是否误用了既有幂等键；新请求使用新的 `idempotency_key`。
- 不确定终态或投递状态：读取 `acp_get_result` 的诊断字段，按 `message` 与 `details` 中的状态决定后续动作，保持原始幂等记录可查。
