# 结果回收、诊断与 transcript

> **历史版本说明（v1 实现归档）**：本文记录的是早期 v1 阶段独立结果文件与旧查询接口的设计归档。当前 v2.1 统一经 `acp_dispatch` 内联结果与 `acp_inspect` 分页读取无损业务输出与脱敏 `diagnostics`（含 `prompt_delivered` 送达证据），详见 [tool-reference.md](./tool-reference.md) 与 [ADR 0003](./adr/0003-v2-1-task-ownership.md)。

本文记录 Issue #8 落地的终态结果固化、分页读取、诊断信息与 transcript 查询：`acp_get_result`、`acp_get_transcript`。语义依据见 [ADR 0001](./adr/0001-v1-architecture.md) 第 5、6、9.5、10.2、11 节；事件流与游标见 [status-events.md](./status-events.md)，存储基础见 [storage.md](./storage.md)。

## 模块

| 文件 | 职责 |
| - | - |
| `src/conductor/results.mjs` | 结果组装的纯函数：聚合当前 turn 的 Agent 文本、工具调用摘要、usage、耗时，生成诊断与 transcript 条目，统一脱敏与限长。 |
| `src/store.mjs` | `transitionTurn(input, { result })` 在 turn 终态转换的同一事务中写入并 fsync 结果文件；`ensureTurnResult()` 为已终态但缺少结果文件的 turn 补写结果并保持幂等；`listTasks()` 供启动回填遍历任务。 |
| `src/conductor/runtime.mjs` | 在完成、失败与不确定终态、取消协调器终态路径组装结果并固化；启动时回填缺失的终态结果；实现 `acp_get_result`、`acp_get_transcript`；采集连接退出码、限长 stderr 快照与 `cancel_diagnostics` 事件。 |
| `src/store/domain.mjs` | `evaluateTurnResult` 支持 `cancelling` 任务下 `prepared` turn 的 `unknown` 结果，供预派发取消无法确认终止时固化与恢复。 |
| `src/tool-schemas.mjs` / `server.mjs` / `src/mcp-server.mjs` | 通过既有 stdio MCP 工具面暴露两个工具。 |

## 终态结果

每个 turn 达到终态后固化一份 `store/results/<turn_id>.json`，写入后只读，重复读取与分页读取返回同一份内容。结果文件包含：

| 字段 | 说明 |
| - | - |
| `schemaVersion`、`task_id`、`turn_id` | 结果归属。 |
| `status`、`outcome` | 终态：`completed`、`cancelled`、`failed`、`interrupted`、`unknown`。 |
| `stop_reason` | `end_turn`、`max_tokens`、`max_turn_requests`、`refusal`；Agent 明确确认取消时为 `cancelled`；其余为 `null`。 |
| `prompt_delivered`、`forced_cancel`、`reason` | 投递确定性、强制取消标记与恢复/失败原因。 |
| `output_text`、`output_chars`、`output_truncated` | 聚合后的 Agent 文本输出、已存字符数与截断标记。 |
| `tool_calls`、`tool_calls_truncated` | 工具调用摘要数组，每项含 `tool_call_id`、`name`、`kind`、`status`、`title`、`locations`、`output_summary`。 |
| `usage` | 当前 turn 最近一次 `usage_update` 的脱敏载荷，缺失时为 `null`。 |
| `duration_ms`、`started_at`、`finished_at`、`finalized_at` | 耗时（毫秒）与时间戳。 |
| `diagnostics` | 机器可读诊断，见下文。 |
| `error` | 终态错误对象（`code`、`message`、`retryable`、`details`），脱敏后保存。 |

结果组装规则：

- 只聚合当前 `turn_id` 下 `agent_message_chunk` 的文本，按到达顺序拼接；`replay=true`、`late=true` 与其他 turn 的事件不进入结果。
- `agent_thought_chunk`、`user_message_chunk` 不进入结果。
- 文本拼接后统一经过 `redactText`，并叠加当前 profile 的 `env` 与 `env_passthrough` 精确值替换；工具调用标题、路径摘要与输出摘要同样脱敏。
- 存储输出上限为 1,000,000 个 Unicode 字符（`RESULT_OUTPUT_MAX_CHARS`），超出时截断并置 `output_truncated=true`。工具调用摘要最多保存 500 条（`RESULT_TOOL_CALLS_MAX`），超出时置 `tool_calls_truncated=true`。
- 事件载荷此前因 `max_event_bytes` 被替换为 `{truncated:true}` 时，结果置 `output_truncated=true`，保留已能读取的文本。

## 诊断信息

`diagnostics` 在所有终态结果中提供：

| 字段 | 说明 |
| - | - |
| `phase` | 失败或恢复阶段：`spawn`、`initialize`、`session_new`、`session_resume`、`session_load`、`prompt_validate`、`prompt_dispatch`、`turn_running`、`cancel`、`restart_recovery`；正常完成时为 `null`。 |
| `error_class` | 机器可读错误分类：优先取 `error.code`，其次取 turn 的 `reason`；正常完成为 `null`，Agent 确认取消为 `cancelled`。 |
| `error_code`、`error_message` | 终态错误码与脱敏后的错误说明。 |
| `acp_error` | 存在 JSON-RPC 错误响应时为 `{ jsonrpc_code, method, agent_message, reason }`，消息已脱敏限长；否则为 `null`。 |
| `prompt_delivered` | `false`、`true` 或 `unknown`。 |
| `retry_safe` | 仅在确定提示未投递（`prompt_delivered=false`）时为 `true`；已投递或投递不确定时为 `false`。 |
| `uncertain` | `unknown` 与 `interrupted` 为 `true`，明确结论为 `false`。 |
| `exit_code`、`signal` | 子进程退出码与信号；进程存活或不可得时为 `null`。 |
| `stderr_summary` | 脱敏并限制在 `stderr_tail_bytes`（默认 16 KiB）以内的尾部摘要，含 `text`、`bytes`、`max_bytes`、`truncated` 等字段。取消路径优先取 `cancel_diagnostics` 或错误 details 中的强制终止摘要，缺少时回退到连接快照。 |
| `cancel_diagnostics` | 当前 turn 最近一次 `cancel_diagnostics` 事件的摘要：`outcome`、`forced_cancel`、`prompt_delivered`、`reason`、`grace_ms` 与 `termination`（`confirmed`、`method`、`pid`、`exit_code`、`signal`、`process_alive`、`taskkill_code`、`signal_sent`）；无取消事件时为 `null`。 |

诊断汇总来源：turn 终态字段（`phase`、`prompt_delivered`、`forced_cancel`、`reason`、`error`）优先决定分类；`cancel_diagnostics` 事件按 `turn_id` 或 `payload.turn_id` 匹配，即使事件因终态后写入带 `late=true` 且 `turn_id=null` 也能归入对应 turn；退出码、信号与 stderr 摘要按 `cancel_diagnostics.forced_termination`、`error.details.forced_termination`、连接快照、`error.details` 的顺序回退。存在 `cancel_diagnostics` 且终态不是 `completed` 时，`phase` 归为 `cancel`（包括派发阶段取消超时与取消进行中的 `unknown`）。

stopReason 与终态映射：

| Agent 响应 | turn/task 终态 | `stop_reason` | `prompt_delivered` | `retry_safe` |
| - | - | - | - | - |
| `end_turn`、`max_tokens`、`max_turn_requests`、`refusal` | `completed` | 保留原值 | `true` | `false` |
| `cancelled` | `cancelled`（`forced_cancel=false`） | `cancelled` | `true` | `false` |
| 取消宽限期届满、强制终止确认退出 | `cancelled`（`forced_cancel=true`） | `null` | `unknown` | `false` |
| 预派发取消并确认终止 | `cancelled`（`forced_cancel=true`） | `null` | `false` | `true` |
| 预派发取消无法确认终止 | `unknown` | `null` | `unknown` | `false` |
| 合法 JSON-RPC 错误响应 | `failed` | `null` | `true` | `false` |
| 派发前失败（启动、握手、会话、校验） | `failed` | `null` | `false` | `true` |
| 派发后崩溃、连接中断、响应不可解析 | `unknown` | `null` | `unknown` | `false` |
| 插件重启时 turn 已进入 `dispatching`/`dispatched` | `interrupted` | `null` | `unknown` | `false` |

`unknown`、`interrupted` 任务返回不确定终态与诊断，不伪造成功或失败结论，也不触发自动重试。

## `acp_get_result`

入参：`task_id`、可选 `turn_id`、`cursor`（十进制字符串，默认 `"0"`）、`max_chars`（默认取配置 `result_page_default_chars`，上限取 `result_page_max_chars` 且不超过 60,000）以及可选 Bunny 映射校验。

- `turn_id` 省略时选择最新终态 turn；`turn_id` 指向其他任务返回 `task_mapping_mismatch`，不存在返回 `task_not_found`。
- 非终态返回 `ok=true`、`final=false`、当前任务状态、`turn_phase`、`output_text=""` 与 `has_more=false`。
- 终态返回 `final=true`，并带 `status`、`outcome`、`stop_reason`、`output_text`、`output_chars`、`output_truncated`、`tool_calls`、`usage`、`duration_ms`、时间戳、`diagnostics`、`error`。
- `cursor` 是 `output_text` 的 Unicode 字符偏移；`next_cursor` 是下一页起点，`has_more` 表示仍有未返回字符。游标超出已存长度时返回空页与 `has_more=false`。`max_chars` 超过配置上限、游标格式非法或超出安全整数范围返回 `invalid_params`。
- 终态后结果文件不再改写；迟到事件只进入事件流并带 `late=true`，不会改变结果或分页内容。

## `acp_get_transcript`

入参：`task_id`、可选 `turn_id`、`cursor`（事件 `seq` 坐标，默认 `"0"`）、`limit`（默认取 `transcript_page_default`，上限取 `transcript_page_max` 且不超过 500）以及可选 Bunny 映射校验。

返回 `items[]`、`prompt`、`cursor`、`next_cursor`、`has_more`、`earliest_cursor`、`trimmed_before`、`gap`。游标与 `acp_list_events` 共用事件 `seq` 坐标，语义与 [status-events.md](./status-events.md) 的分页规则一致。

`items[]` 每项为归一化事件摘要：

- 固定字段：`seq`、`ts`、`turn_id`、`type`、`role`（`user`、`agent`、`tool`、`system`）、`replay`、`late`、`truncated`、`unknown`、`text`、`payload`。
- 消息类事件提取文本到 `text`；`payload` 经结构化脱敏。
- 单条摘要上限 2,048 字符（`TRANSCRIPT_ITEM_MAX_CHARS`）；超长文本截断并置 `truncated=true`，超长 `payload` 替换为 `{ truncated: true, preview }`，`preview` 同样脱敏限长。
- 指定 `turn_id` 时只返回该 turn 的事件，并在 `prompt` 字段返回该 turn 的请求记录摘要（`prompt_summary`、`prompt_sha256`、`prompt_bytes`、`truncated` 与脱敏后的 `prompt` 块）；未指定时为 `null`。
- 游标落入事件保留窗口已裁剪的前缀时返回 `gap=true`、`trimmed_before=true` 与 `earliest_cursor`，从保留窗口起点开始返回。相同快照、相同游标与 `limit` 返回同一页。

## 固化、幂等与重启恢复

- 运行时在完成、取消确认、提示错误、派发失败、派发不确定等终态路径调用 `store.transitionTurn(input, { result })`：结果先校验与目标终态兼容，再写入结果文件，随后提交状态；状态提交失败时，下次启动恢复会从结果文件补齐终态。
- `transitionTurn` 不带 `result` 时保持原有行为。`writeTurnResult` 的不可变校验保留；`ensureTurnResult` 在结果已存在时返回既有结果，不覆盖。
- 启动时 `recoverOnStartup()` 完成状态恢复后，运行时为缺少结果文件的终态 turn 回填结果（输出文本来自仍保留在事件窗口内的事件，诊断来自终态字段）；恢复为 `interrupted`、`cancelled`（预派发恢复）或 `failed`（派发前恢复）的 turn 会得到对应结果与诊断。
- 恢复时发现已有结果文件与当前 turn 终态不兼容时，保留原文件供检查，接口不将其作为该 turn 的结果返回，而是按状态与事件重新组装确定性结果。
- 进程退出码与 stderr 摘要在连接关闭前采集并随结果固化；重启恢复路径从 turn 终态字段与事件重建诊断，进程退出码缺失时保留 `null`。

## 与 Issue #9（取消与超时）的集成

取消入口、阶段分派、宽限期、强制终止与进程回收语义保持 Issue #9 的实现；Issue #8 在这些终态上补齐结果固化与诊断汇总：

- Agent 确认取消（`stopReason=cancelled` 或 JSON-RPC `-32800`）：结果 `status=cancelled`、`forced_cancel=false`、`stop_reason=cancelled`、`prompt_delivered=true`，`phase=cancel`，迟到更新不进入结果。
- 宽限期届满强制终止确认退出：取消协调器在写入 `cancel_diagnostics` 后用 `transitionTurn(input, { result })` 固化 `status=cancelled`、`forced_cancel=true`、`stop_reason=null`、`prompt_delivered=unknown` 的结果；诊断含 `cancel_diagnostics` 摘要、强制终止确认与退出码/信号/stderr。
- 预派发取消确认退出：`status=cancelled`、`forced_cancel=true`、`prompt_delivered=false`、`reason=cancelled_before_dispatch`，诊断来自取消事件与强制终止摘要。
- 预派发取消无法确认终止：`status=unknown`、`forced_cancel=null`、`prompt_delivered=unknown`、`reason=cancel_termination_unconfirmed`；`evaluateTurnResult` 允许 `cancelling` 任务下 `prepared → unknown` 的结果文件，状态恢复时从结果文件恢复为 `unknown/prompt_delivered=unknown`，不会回退为 `cancelled/prompt_delivered=false`。
- 派发阶段取消超时：取消协调器与派发侧的 `#dispatchPrepared` 超时/失败路径共用同一 dispatching 取消收尾。先置 `lateUpdates`/`forceCancelling` 保持 #9 的迟到边界，终止并确认退出后追加一次 `cancel_diagnostics`（按 turn 与 reason 幂等），再用一次 `transitionTurn(input, { result })` 原子提交 `unknown` 终态与结果。两条路径由按 task 串行的共享收尾去重：任一路径先到就完成终止、诊断与结果提交，另一路径只复用已固化结果，不再写入缺少取消诊断的版本。`unknown` 对外可见时结果已包含 `cancel_diagnostics`、`phase=cancel`、退出码与 stderr 摘要；`acp_wait` 唤醒后的即时 `acp_get_result` 与后续重复读取一致。等待正常响应的 `dispatching` 取消继续由响应监视线程固化结果。
- 取消期间连接丢失、`session/cancel` 发送失败或强制终止无法确认：结果 `status=unknown`、`prompt_delivered=unknown`、`retry_safe=false`、`uncertain=true`，诊断合并错误 details 与 `cancel_diagnostics` 摘要。
- 取消终态路径已直接写入结果；即使调用方跳过写结果，启动回填与 `acp_get_result` 首次读取仍会按终态字段和事件补写。结果聚合始终复用 `assembleTurnResult()` 与现有结果文件，不另建存储。

## 定向测试

```powershell
node --test --test-concurrency=1 test/conductor-results.test.mjs test/store-result-finalization.test.mjs test/conductor-cancel.test.mjs
node --test --test-concurrency=1 test/conductor.test.mjs test/conductor-events.test.mjs test/conductor-mcp.test.mjs test/store-core.test.mjs test/store-recovery.test.mjs test/store-review-regressions.test.mjs test/store-retention-lock.test.mjs test/store-events.test.mjs
node scripts/validate-package.mjs
```

`test/conductor-results.test.mjs` 覆盖结果聚合与脱敏、超大输出截断、stopReason 映射（`end_turn`、`max_tokens`、`refusal`、`cancelled`）、工具调用摘要、提示错误/握手失败/进程崩溃诊断、stderr 限长与脱敏、`retry_safe` 标记、分页边界与非法游标、非 BMP Unicode 按码点分页（`😀a😀b😀` 按 1 字符 5 页）、transcript 分页与保留窗口 gap、迟到事件不改写结果、非终态 `final=false`、真实 fake ACP 子进程交互、MCP 往返、Agent 确认取消（`forced_cancel=false`）、强制终止取消（`forced_cancel=true` 与 `cancel_diagnostics`）、预派发取消未确认的 `unknown` 结果，以及重启后已固化结果一致与 `interrupted` 结果回填。`test/conductor-cancel.test.mjs` 另覆盖两条竞态：终止延迟 1200ms 时取消协调器先收敛，`acp_wait` 看到 `unknown` 后立即 `acp_get_result` 仍拿到含 `cancel_diagnostics`、`phase=cancel`、退出码与 stderr 的结果且重复读取一致；以及 `dispatchPrompt` 在 `beforeWrite` 落盘 `dispatching` 后挂起、派发侧超时先收敛时，同样通过共享收尾得到唯一 `cancel_diagnostics` 事件、包含取消诊断的即时结果，并完成进程回收。`test/store-result-finalization.test.mjs` 覆盖 `transitionTurn` 携带结果时的兼容校验与原子写、结果不可变、`ensureTurnResult` 幂等，以及 `prepared → unknown` 取消结果文件在恢复时保持 `unknown/prompt_delivered=unknown`。

## 边界与已知限制

- 结果与 transcript 只依赖 ACP 协议数据、本插件事件流与进程诊断，不读取外部 Agent 私有状态。
- 结果输出上限为 1,000,000 字符，超出部分截断并以 `output_truncated` 标记；transcript 单条摘要上限 2,048 字符。
- 事件保留裁剪后，重新组装的结果只能包含保留窗口内的文本与工具摘要；已固化结果文件不受事件裁剪影响。
- 显式配置并执行结果保留清理后，缺失的结果文件可能在后续启动或读取时按事件与终态重建；需要永久移除时同时清理对应 turn/任务记录。
- 真实第三方 Agent 行为矩阵由 Issue #10 记录；本 Issue 的自动化与 MCP 往返使用内置 fake ACP Agent 子进程。
