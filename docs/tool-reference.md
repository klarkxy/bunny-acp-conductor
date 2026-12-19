# MCP 工具参考（v0.1.0）

本文是 Bunny ACP Conductor 暴露给 MCP Client 的九个工具的参考文档。参数与约束来自 `src/tool-schemas.mjs` 与 `src/tools.mjs`，返回字段、错误码与失败语义来自 `src/conductor/runtime.mjs`、`src/errors.mjs` 与 `src/store/errors.mjs`。使用流程与配置方法见 [README](../README.md)，权限策略见 [permissions.md](./permissions.md)，存储与保留见 [storage.md](./storage.md)。

## 调用约定

- 传输：`server.mjs` 以 stdio JSON-RPC 2.0 运行，每行一条 JSON 消息。MCP 声明见 `bunny-acp-conductor.mcp.json`：`command: "node"`、`args: ["./server.mjs"]`、`timeout: 120000`。
- 协议版本：`initialize` 支持 `2025-11-25`（最新）、`2025-06-18`、`2025-03-26`、`2024-11-05`；请求的版本不在列表时返回最新版本。`serverInfo` 为 `{ "name": "bunny-acp-conductor", "version": "0.1.0" }`。
- `tools/list` 返回九个工具的完整 `inputSchema`。每个 schema 都设置 `type: "object"` 与 `additionalProperties: false`，未知字段返回 `invalid_params`。
- `tools/call` 先做 schema 与语义校验，再调用业务处理函数。成功与失败都返回统一对象，MCP 响应带三部分：
  - `content[0].text`：结果对象的 JSON 文本。
  - `structuredContent`：同一个结果对象。
  - `isError`：`ok` 为 `false` 时为 `true`。

成功：`{ "ok": true, ... }`。失败：

```json
{
  "ok": false,
  "error": {
    "code": "invalid_params",
    "message": "Invalid arguments for acp_create_task.",
    "retryable": false,
    "details": { "errors": [{ "path": "$.extra", "message": "is not allowed" }] }
  }
}
```

- 未知工具名返回 `invalid_params`（`details.tool`）。
- 参数校验在业务处理之前完成，校验失败时不创建任务、不读取配置、不启动子进程。
- 请求在 MCP 会话初始化之前发送时返回 JSON-RPC 错误 `-32002`；非法 JSON 返回 `-32700`；未知方法返回 `-32601`。

### 通用参数规则

| 参数 | 约束 |
| - | - |
| `bunny_item_id`、`bunny_task_id` | 1 到 128 字符，禁止控制字符。用于任务映射与创建幂等键。 |
| `task_id` | 1 到 256 字符，禁止控制字符。由 `acp_create_task` 返回，格式为 `ct_<uuid>`。 |
| `turn_id` | 1 到 256 字符，禁止控制字符。由创建或续派返回，格式为 `trn_<uuid>`。 |
| `prompt` | 至少一个内容块，每个块为 `{ "type": "text", "text": "<string>" }`（`additionalProperties: false`）。至少一个块的 `text` 去掉空白后非空。所有块文本合并后的 UTF-8 字节数上限为 262,144（256 KiB）。非 `text` 类型返回 `unsupported_content_block`，超限返回 `prompt_too_large`。 |
| `idempotency_key` | 1 到 128 字符，禁止控制字符，由调用方生成（推荐 UUID）。同一键必须对应同一请求内容，且只写入非敏感的不透明标识。 |
| `cwd` | 1 到 4096 字符，必须是绝对路径、已存在目录，并在真实路径解析后位于 profile 的 `allowed_cwd_roots` 内。 |
| `after_cursor` | 非负整数，返回 `seq` 严格大于该值的事件。 |
| `cursor`（分页） | 十进制数字字符串，默认 `"0"`。`acp_get_result` 使用 `output_text` 的 Unicode 字符偏移；`acp_get_transcript` 使用事件 `seq` 坐标。 |
| Bunny 映射校验 | 任务级工具（`acp_follow_up`、`acp_get_status`、`acp_wait`、`acp_list_events`、`acp_get_result`、`acp_get_transcript`、`acp_cancel_task`）接受可选的 `bunny_item_id` 与 `bunny_task_id`。提供后与持久化映射比对，不一致返回 `task_mapping_mismatch`。 |

## 工具索引

| 工具 | 用途 | v0.1.0 状态 |
| - | - | - |
| `acp_list_agents` | 列出配置的 Agent profile 与能力快照 | schema 已声明；业务处理函数尚未实现，调用返回 `not_implemented` |
| `acp_create_task` | 创建 conductor task，准备外部 ACP 会话并派发首个 turn | 已实现 |
| `acp_follow_up` | 在同一外部 ACP 会话续派新 turn | 已实现 |
| `acp_get_status` | 读取任务摘要、当前 turn 与最后错误 | 已实现 |
| `acp_wait` | 有界等待状态变化或新事件 | 已实现 |
| `acp_list_events` | 按游标增量读取归一化事件 | 已实现 |
| `acp_get_result` | 读取终态结果、诊断与分页输出 | 已实现 |
| `acp_get_transcript` | 分页读取事件摘要与 turn 请求记录 | 已实现 |
| `acp_cancel_task` | 异步接受取消请求 | 已实现 |

profile 的 `profile_id` 当前从数据目录的 `config.json` 读取。`acp_list_agents` 返回的 `not_implemented` 是当前版本的实际行为，调用方应直接使用配置或项目权威文档提供的 `agent_profile_id`。

## acp_list_agents

列出配置的 ACP Agent profile。只读、幂等，设计上不启动子进程，也不返回环境变量值。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| - | - | - | - | - |
| `include_capabilities` | boolean | 否 | `true` | 设计为在可用时包含缓存的能力快照。 |

**v0.1.0 行为**：schema 校验通过后，默认处理函数返回：

```json
{
  "ok": false,
  "error": {
    "code": "not_implemented",
    "message": "Tool acp_list_agents is defined but its business handler is not implemented yet.",
    "retryable": false,
    "details": { "tool": "acp_list_agents" }
  }
}
```

ADR 0001 第 10.2 节为这个工具预留的返回字段是 `profiles[]`（`profile_id`、`display_name`、`permission_policy` 摘要、`allowed_cwd_roots` 数量、`max_concurrent_turns` 与缓存能力快照）。当前版本请直接读取 `<data-dir>/config.json`。

## acp_create_task

为 Bunny 事项与任务映射创建 conductor task：校验 profile 与工作目录，启动外部 ACP Agent，完成 `initialize`（ACP v1 严格协商）与 `session/new`，绑定外部会话，并派发首个 `session/prompt`。调用在 turn 持久化到 `dispatched` 或提前进入终态后返回，等待 turn 完成需要配合 `acp_wait`、`acp_get_status` 或 `acp_get_result`。整个准备与派发过程受 profile 的 `setup_timeout_ms` 约束。

| 参数 | 类型 | 必填 | 说明 |
| - | - | - | - |
| `bunny_item_id` | string | 是 | 来源事项 ID，参与幂等键。 |
| `bunny_task_id` | string | 是 | 来源任务 ID，参与幂等键。 |
| `agent_profile_id` | string | 是 | profile 标识，匹配 `^[a-z][a-z0-9._-]{0,63}$`。 |
| `cwd` | string | 是 | 外部会话的绝对工作目录。 |
| `prompt` | array | 是 | 首个 turn 的文本块数组。 |
| `idempotency_key` | string | 是 | 创建幂等键。 |

**成功返回**

| 字段 | 说明 |
| - | - |
| `task_id` | conductor task ID。 |
| `external_session_id` | 外部 ACP 会话 ID。 |
| `turn_id` | 首个 turn ID。 |
| `status` | 调用返回时的任务状态，通常为 `running`。 |
| `prompt_delivered` | task 级投递投影。返回时为 `"unknown"`，随 turn 终态更新。 |
| `reused` | 同键同指纹命中既有任务时为 `true`，此时不新建会话、不重发 prompt。 |
| `reattempt` | 同键安全重试并新建任务时为 `true`。 |
| `previous_task_id` | 安全重试时指向被替代的旧任务；其他情况为 `null` 或省略。 |

**幂等与重试**

- 唯一键为 `(bunny_item_id, bunny_task_id, idempotency_key)`，请求指纹由 `agent_profile_id`、规范化后的真实 `cwd` 与 `prompt` 的 SHA-256 组成。
- 同键同指纹且既有任务处于进行中、已有外部会话绑定，或任一 turn 曾进入 `dispatching` / `dispatched`：返回既有任务与当前状态（`reused: true`），重复调用安全的只读取既有状态。
- 同键同指纹且既有任务属于“确定无外部副作用的预派发终止”（终态 `failed` 或预派发 `cancelled`、`prompt_delivered: false`、无会话绑定、所有 turn 都未进入派发）：在同一事务中新建任务并把幂等索引指向新任务，返回 `reused: false`、`reattempt: true`、`previous_task_id`；旧任务保留终态并写入 `superseded_by_task_id`。
- 同键不同指纹返回 `idempotency_conflict`。其他不可安全重试的状态返回 `create_retry_not_allowed`（`details` 含 `existing_task_id`、`status`、`prompt_delivered`、`has_binding`）。
- 准备阶段失败或超时返回对应错误码，`details` 附加 `task_id`、`turn_id`、`status: "failed"` 与 `prompt_delivered: false`；这些错误属于可安全同键重试的预派发失败。
- 同一 profile 的并行非终态 turn 数达到 `max_concurrent_turns` 时返回 `profile_concurrency_limit`（`retryable: true`）。

**示例**

```json
{
  "name": "acp_create_task",
  "arguments": {
    "bunny_item_id": "item-42",
    "bunny_task_id": "task-7",
    "agent_profile_id": "opencode",
    "cwd": "/absolute/path/to/workspace",
    "prompt": [{ "type": "text", "text": "Run the test suite and summarize failures." }],
    "idempotency_key": "8d1f6b1e-6a1e-4f0e-9d5c-2f3a4b5c6d7e"
  }
}
```

```json
{
  "ok": true,
  "task_id": "ct_00000000-0000-4000-8000-000000000001",
  "external_session_id": "ses_abc123",
  "turn_id": "trn_00000000-0000-4000-8000-000000000002",
  "status": "running",
  "prompt_delivered": "unknown",
  "reused": false,
  "reattempt": false
}
```

## acp_follow_up

在任务已绑定的同一个外部 ACP 会话中派发新 turn。调用在 turn 持久化到 `dispatched` 或提前进入终态后返回。

| 参数 | 类型 | 必填 | 说明 |
| - | - | - | - |
| `task_id` | string | 是 | 目标任务。 |
| `prompt` | array | 是 | 新 turn 的文本块数组。 |
| `idempotency_key` | string | 是 | 同一任务内唯一的新 turn 幂等键。 |
| `bunny_item_id`、`bunny_task_id` | string | 否 | 映射校验。 |

**成功返回**：`task_id`、`external_session_id`、`turn_id`（新 turn）、`status`（通常为 `running`）、`prompt_delivered`（`"unknown"`）、`reused`。

**行为与错误**

- 同 `(task_id, idempotency_key)` 且 prompt 哈希相同：返回既有 turn 与当前任务状态（`reused: true`），不重发。同键不同 prompt 返回 `idempotency_conflict`。
- 新键要求任务当前可续派且没有进行中的 turn：允许的状态为 `completed`，或 `cancelled` 且满足以下之一：`forced_cancel: false`（Agent 确认取消），或预派发取消（`prompt_delivered: false`）。任务处于 `failed`、`interrupted`、`unknown`、强制取消（`forced_cancel: true` 且 `prompt_delivered: "unknown"`）或被替代的旧终态时返回 `task_not_followable`。
- 当前 turn 仍在进行时返回 `turn_in_progress`（`retryable: true`）。
- 会话恢复：runtime 内该任务的连接仍存活且会话一致时直接复用子进程。否则重新启动子进程并 `initialize`，按 Agent 能力优先 `session/resume`；`resume` 返回 `-32601` 且声明 `loadSession`，或只声明 `loadSession` 时调用 `session/load`。两者都不可用或恢复失败时返回 `session_unresumable`，本次 turn 与任务落库 `failed`，保留原绑定。插件不会静默新建会话。
- 准备阶段失败时返回的错误 `details` 附加 `task_id`、`turn_id`、`status: "failed"`、`prompt_delivered: false`；同键重试返回该失败 turn，新键返回 `task_not_followable`。

**示例**

```json
{
  "name": "acp_follow_up",
  "arguments": {
    "task_id": "ct_00000000-0000-4000-8000-000000000001",
    "prompt": [{ "type": "text", "text": "Fix the failing tests." }],
    "idempotency_key": "9e2a7c2f-7b2f-4a1f-8e6d-3a4b5c6d7e8f",
    "bunny_item_id": "item-42",
    "bunny_task_id": "task-7"
  }
}
```

```json
{
  "ok": true,
  "task_id": "ct_00000000-0000-4000-8000-000000000001",
  "external_session_id": "ses_abc123",
  "turn_id": "trn_00000000-0000-4000-8000-000000000003",
  "status": "running",
  "prompt_delivered": "unknown",
  "reused": false
}
```

## acp_get_status

只读、幂等、无副作用地读取任务摘要。`task_id` 必填，可选 Bunny 映射校验。

**返回字段**

| 字段 | 说明 |
| - | - |
| `task_id`、`bunny_item_id`、`bunny_task_id`、`agent_profile_id`、`cwd` | 任务映射与配置摘要。 |
| `status` | 任务状态：`created`、`starting`、`running`、`cancelling`、`completed`、`cancelled`、`failed`、`interrupted`、`unknown`。 |
| `prompt_delivered` | task 级投递投影：`false`、`true` 或 `"unknown"`。 |
| `current_turn` | 当前 turn：`turn_id`、`seq`、`phase`、`stop_reason`、`prompt_delivered`、`outcome`、`forced_cancel`、`reason`、`started_at`、`finished_at`、`error`（只含 `code`、`message`、`retryable`）。 |
| `external_session_id` | 已绑定的外部会话 ID；绑定前为 `null`。 |
| `last_event_seq`、`earliest_cursor`、`last_event_at` | 最近事件序号、事件保留窗口起点与最近事件时间。 |
| `last_error` | 任务最后错误（`code`、`message`、`retryable`）或 `null`。 |
| `blocking_reason` | 仅 `failed`、`unknown`、`interrupted` 给出阻塞原因：取 `last_error.code`、turn 的 `reason` 或状态名；其他状态为 `null`。 |
| `cancel_requested_at` | 取消接受时间，未取消为 `null`。 |
| `superseded_by_task_id` | 旧任务被安全替代时指向新任务，否则为 `null`。 |
| `created_at`、`updated_at` | 任务时间戳（ISO-8601 UTC，毫秒精度）。 |

**示例**

```json
{
  "name": "acp_get_status",
  "arguments": { "task_id": "ct_00000000-0000-4000-8000-000000000001" }
}
```

```json
{
  "ok": true,
  "task_id": "ct_00000000-0000-4000-8000-000000000001",
  "bunny_item_id": "item-42",
  "bunny_task_id": "task-7",
  "agent_profile_id": "opencode",
  "cwd": "/absolute/path/to/workspace",
  "status": "completed",
  "prompt_delivered": true,
  "current_turn": {
    "turn_id": "trn_00000000-0000-4000-8000-000000000002",
    "seq": 1,
    "phase": "completed",
    "stop_reason": "end_turn",
    "prompt_delivered": true,
    "outcome": null,
    "forced_cancel": null,
    "reason": null,
    "started_at": "2026-01-01T00:00:00.000Z",
    "finished_at": "2026-01-01T00:00:05.000Z",
    "error": null
  },
  "external_session_id": "ses_abc123",
  "last_event_seq": 6,
  "earliest_cursor": 1,
  "last_event_at": "2026-01-01T00:00:05.000Z",
  "last_error": null,
  "blocking_reason": null,
  "cancel_requested_at": null,
  "superseded_by_task_id": null,
  "created_at": "2026-01-01T00:00:00.000Z",
  "updated_at": "2026-01-01T00:00:05.000Z"
}
```

## acp_wait

只读、幂等、有界等待。等待任务状态、当前 turn 或 `prompt_delivered` 相对调用时发生变化，或出现 `seq > after_cursor` 的事件。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| - | - | - | - | - |
| `task_id` | string | 是 | | 目标任务。 |
| `after_cursor` | integer | 否 | 调用时的 `last_event_seq` | 只把 `seq` 大于该值的事件视为新事件；调用时已存在的积压事件同样触发返回。 |
| `timeout_ms` | integer | 否 | `15000` | 等待上限，0 到 30000。 |
| `bunny_item_id`、`bunny_task_id` | string | 否 | | 映射校验。 |

**返回**：`acp_get_status` 的全部摘要字段，加上 `timed_out`、`changed` 与 `cursor`（返回时的 `last_event_seq`，用于继续调用 `acp_list_events`）。

- 状态或事件满足条件时立即返回 `timed_out: false`、`changed: true`。
- 达到 `timeout_ms` 仍无变化时返回 `timed_out: true`、`changed: false`，这是正常结果。继续等待时重新调用并带入最新游标。
- runtime 关闭时唤醒等待者并返回 `internal_error`，`details.reason: "runtime_closing"`。

## acp_list_events

按游标增量读取归一化任务事件。只读、幂等。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| - | - | - | - | - |
| `task_id` | string | 是 | | 目标任务。 |
| `after_cursor` | integer | 否 | `0` | 返回 `seq` 大于该值的事件。 |
| `limit` | integer | 否 | `100` | 单页事件上限，1 到 500。 |
| `bunny_item_id`、`bunny_task_id` | string | 否 | | 映射校验。 |

**返回**：`task_id`、`events[]`（按 `seq` 升序）、`next_cursor`（已返回最后一个事件的 `seq`；空页保持 `after_cursor`）、`has_more`、`earliest_cursor`、`trimmed_before`、`gap`。

- 游标落在已裁剪前缀（`after_cursor < earliest_cursor - 1`）时返回 `gap: true`、`trimmed_before: true`，并从 `earliest_cursor` 开始返回。调用方重置续读位置即可连续读取保留窗口。
- 事件字段固定为 `seq`、`ts`、`turn_id`（可为 `null`）、`type`、`payload`、`replay`、`late`、`truncated`、`unknown`。
- 事件保留上限由 `config.json` 的 `settings.max_event_bytes` 与 `settings.max_events_per_task` 控制，见 [安全与运维说明](./security-and-operations.md)。

**事件类型**

| 来源 | `type` | 说明 |
| - | - | - |
| `session/update` 文本与消息类 | `agent_message_chunk`、`agent_thought_chunk`、`user_message_chunk`、`subagent_update`、`session_message`、`session_message_chunk`、`compaction_summary_chunk` | 保留更新字段（含 `content` 文本），逐字段脱敏。 |
| 工具调用 | `tool_call`、`tool_call_update` | 摘要字段 `toolCallId`、`kind`、`status`、`title`、`locations`（最多 50 条）；`tool_call_update` 在 `status: "failed"` 时附 `output_summary`（最多 2048 字符）。权限缓存由同一调用链上的权限控制器维护。 |
| 计划与状态 | `plan`、`plan_update`、`plan_removed`、`available_commands_update`、`current_mode_update`、`config_option_update`、`session_info_update`、`usage_update`、`notice`、`compaction_update` | 保留更新字段并脱敏。 |
| 未知更新或缺少工具调用 ID 的工具更新 | `unknown_update` | 保存脱敏后的原始更新，`unknown: true`。适配器在边界拒绝非对象 `update` 并记录诊断，事件流由归一化函数支持该输入。 |
| 权限审计 | `permission_decision` | 每个权限请求在响应写出后记录决策、命中规则、原因、`option`、`delivered` 与摘要字段，详见 [permissions.md](./permissions.md)。 |
| 未支持 Client 请求 | `unsupported_client_request` | 每个任务内每个方法只记录一次，跨连接与重启持久去重。 |
| 取消 | `cancel_requested`、`cancel_diagnostics`、`tool_call_update`（`premarked: true`） | 取消接受、取消收尾结论与强制终止诊断，详见 [cancellation.md](./cancellation.md)。 |

- `replay: true`：`session/load` 重放期间的更新，不计入当前 turn 结果。
- `late: true` 且 `turn_id: null`：任务或当前 turn 已终态、prompt 响应已到达，或取消协调器开始强制终止后到达的更新，不改变终态或结果。
- `truncated: true`：整条事件行超过 `max_event_bytes`，`payload` 被替换为 `{ "truncated": true }`。

## acp_get_result

读取终态结果、诊断与分页输出。只读、幂等。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| - | - | - | - | - |
| `task_id` | string | 是 | | 目标任务。 |
| `turn_id` | string | 否 | 最新的终态 turn | 指定时读取该 turn；不存在返回 `task_not_found`，属于其他任务返回 `task_mapping_mismatch`。 |
| `cursor` | string | 否 | `"0"` | `output_text` 的 Unicode 字符偏移。 |
| `max_chars` | integer | 否 | `settings.result_page_default_chars`（30000） | 单页 `output_text` 最大字符数，1 到 `min(result_page_max_chars, 60000)`。 |
| `bunny_item_id`、`bunny_task_id` | string | 否 | | 映射校验。 |

**非终态返回**：`ok: true`、`final: false`，带 `task_id`、`turn_id`、`status`、`turn_phase`、`output_text: ""`、`output_chars: 0`、`has_more: false`、`cursor`、`next_cursor`、`diagnostics: null` 等字段。结果尚未固化时返回 `result_not_ready`（`retryable: true`）。

**终态返回**（`final: true`）

| 字段 | 说明 |
| - | - |
| `task_id`、`turn_id` | 结果归属。 |
| `status`、`outcome` | 终态：`completed`、`cancelled`、`failed`、`interrupted`、`unknown`。`outcome` 当前与 `status` 相同。 |
| `stop_reason` | `end_turn`、`max_tokens`、`max_turn_requests`、`refusal`；Agent 明确确认取消为 `cancelled`；其他情况为 `null`。 |
| `prompt_delivered`、`forced_cancel`、`reason` | 投递确定性、强制取消标记与原因。 |
| `output_text` | 当前页的 Agent 文本输出（只聚合当前 turn 的非重放、非迟到 `agent_message_chunk`）。 |
| `output_chars`、`output_truncated` | 已固化输出总字符数与截断标记；存储上限 1,000,000 字符。 |
| `tool_calls`、`tool_calls_truncated` | 工具调用摘要数组（`tool_call_id`、`name`、`kind`、`status`、`title`、`locations`、`output_summary`），最多 500 条。 |
| `usage` | 最近一次 `usage_update` 的脱敏载荷，缺失为 `null`。 |
| `duration_ms`、`started_at`、`finished_at`、`finalized_at` | 耗时与时间戳。 |
| `cursor`、`next_cursor`、`has_more` | 分页游标。`next_cursor` 为下一页起点；游标超出已存长度时返回空页且 `has_more: false`。 |
| `diagnostics` | 诊断对象，见下表。 |
| `error` | 终态错误对象（`code`、`message`、`retryable`、`details`），脱敏后保存；正常完成为 `null`。 |

**`diagnostics` 字段**

| 字段 | 说明 |
| - | - |
| `phase` | `spawn`、`initialize`、`session_new`、`session_resume`、`session_load`、`prompt_validate`、`prompt_dispatch`、`turn_running`、`cancel`、`restart_recovery`；正常完成为 `null`。 |
| `error_class` | 优先取 `error.code`，其次取 turn 的 `reason`；正常完成为 `null`。 |
| `error_code`、`error_message` | 终态错误码与脱敏后的说明。 |
| `acp_error` | 存在 JSON-RPC 错误响应时为 `{ jsonrpc_code, method, agent_message, reason }`；否则为 `null`。 |
| `prompt_delivered` | `false`、`true` 或 `"unknown"`。 |
| `retry_safe` | 仅当确定未投递（`prompt_delivered: false`）时为 `true`；已投递或投递不确定时为 `false`。 |
| `uncertain` | `unknown` 与 `interrupted` 为 `true`，其他为 `false`。 |
| `reason`、`forced_cancel` | 与结果同名字段一致。 |
| `exit_code`、`signal` | 子进程退出码与信号；进程仍存活或不可得时为 `null`。 |
| `stderr_summary` | 脱敏并限长（默认 16 KiB）的尾部摘要：`text`、`bytes`、`max_bytes`、`truncated`、`retained_bytes`、`total_bytes`。 |
| `cancel_diagnostics` | 最近一次 `cancel_diagnostics` 事件摘要：`outcome`、`forced_cancel`、`prompt_delivered`、`reason`、`grace_ms` 与 `termination`（`confirmed`、`method`、`pid`、`exit_code`、`signal`、`process_alive`、`taskkill_code`、`signal_sent`）。 |

终态结果在 turn 达到终态时固化到 `store/results/<turn_id>.json`，写入后只读，重复读取与分页读取返回同一份内容。迟到事件只进入事件流，不改变结果。

## acp_get_transcript

分页读取归一化事件摘要与指定 turn 的请求记录。只读、幂等。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| - | - | - | - | - |
| `task_id` | string | 是 | | 目标任务。 |
| `turn_id` | string | 否 | 全部事件 | 指定时只返回该 turn 的事件，并在 `prompt` 返回该 turn 的请求记录摘要。 |
| `cursor` | string | 否 | `"0"` | 事件 `seq` 坐标，与 `acp_list_events` 共用。 |
| `limit` | integer | 否 | `settings.transcript_page_default`（100） | 单页条目上限，1 到 `min(settings.transcript_page_max, 500)`。 |
| `bunny_item_id`、`bunny_task_id` | string | 否 | | 映射校验。 |

**返回**：`task_id`、`turn_id`（未指定时 `null`）、`items[]`、`prompt`（未指定 turn 时为 `null`）、`cursor`、`next_cursor`、`has_more`、`earliest_cursor`、`trimmed_before`、`gap`。

- `items[]` 每项字段：`seq`、`ts`、`turn_id`、`type`、`role`（`user`、`agent`、`tool`、`system`）、`replay`、`late`、`truncated`、`unknown`、`text`、`payload`。
- 消息类事件的文本提取到 `text`；`payload` 经结构化脱敏。单条摘要上限 2,048 字符，超长文本截断并置 `truncated: true`，超长 `payload` 替换为 `{ "truncated": true, "preview": "..." }`。
- `prompt` 字段：`turn_id`、`seq`、`prompt_summary`、`prompt_sha256`、`prompt_bytes`、`truncated` 与脱敏后的 `prompt` 块数组。

## acp_cancel_task

接受对当前 turn 或准备阶段的异步取消请求，立即返回当前状态，不等待宽限期。按 `task_id` 幂等，详见 [cancellation.md](./cancellation.md)。

| 参数 | 类型 | 必填 | 说明 |
| - | - | - | - |
| `task_id` | string | 是 | 目标任务。 |
| `reason` | string | 否 | 简短原因，最多 512 字符。写入事件前脱敏、压成单行并限 256 字符，只写非敏感描述。 |
| `bunny_item_id`、`bunny_task_id` | string | 否 | 映射校验。 |

**返回**：`task_id`、`accepted`（首次接受与仍在 `cancelling` 的重复调用为 `true`，终态无副作用调用为 `false`）、`status`（通常为 `cancelling`，并发收敛后可能是终态）、`already_terminal`、`cancel_requested_at`、`cancel_grace_ms`（profile 的取消宽限期；配置不可用时为 `null`，后台按 10,000 ms 处理）。

**后续跟踪**：使用 `acp_get_status`、`acp_wait` 或 `acp_get_result` 读取终态、`forced_cancel`、`reason` 与诊断。已通过显式取消拒绝的 Agent 返回 `cancelled`、`forced_cancel: false`、`stop_reason: "cancelled"`、`prompt_delivered: true`，任务可继续 `acp_follow_up`。宽限期届满强制终止并确认退出返回 `cancelled`、`forced_cancel: true`、`prompt_delivered: "unknown"`、`reason: "cancel_grace_expired"`，任务不可续派。

## 状态与终态

| 类别 | 状态 |
| - | - |
| 非终态 | `created`、`starting`、`running`、`cancelling` |
| 终态 | `completed`、`cancelled`、`failed`、`interrupted`、`unknown` |

- `interrupted`：插件重启时 turn 已进入 `dispatching` 或 `dispatched` 且无终态结果，`prompt_delivered: "unknown"`，原因 `conductor_restarted_during_dispatch` 或 `conductor_restarted_while_running`。
- `unknown`：运行期失去可观测结果（派发后进程退出、连接中断、响应无法解析、取消期间连接丢失或强制终止未确认等），`prompt_delivered: "unknown"`。
- `interrupted`、`unknown`、`failed` 任务不可续派；`unknown` 与 `interrupted` 不自动重试，也不重放 prompt。
- `completed` 与可续派的 `cancelled` 任务可继续 `acp_follow_up`。
- 首版无人值守，权限请求即时决策，状态集合中没有 `needs_input`。

## 错误码

工具失败统一返回 `{ "ok": false, "error": { "code", "message", "retryable", "details" } }`。`retryable` 为 `true` 表示可以用相同参数与相同幂等键稍后重试。

| 错误码 | retryable | 触发场景与处理 |
| - | - | - |
| `invalid_params` | false | 参数不符合 schema、未知工具、配置缺失或非法（`details.reason: "config_missing"` 或 `"config_invalid"`，`details.errors` 给出精确路径）、工具校验类存储错误（`store_validation_failed` 映射）。按 `message` 与 `details` 修正输入或配置。 |
| `profile_not_found` | false | `agent_profile_id` 不在 `config.json` 的 `profiles` 中（`details.agent_profile_id`）。修正 profile 或调用参数。 |
| `cwd_not_allowed` | false | `cwd` 缺失、非绝对路径、目录不可访问、真实路径位于 `allowed_cwd_roots` 之外，或某个 `allowed_cwd_roots` 条目不可访问。`details.reason` 取值：`cwd_missing`、`cwd_not_absolute`、`cwd_not_found`、`cwd_unreadable`、`cwd_not_directory`、`cwd_unresolvable`、`allowed_root_not_found`、`allowed_root_not_directory`、`allowed_root_unresolvable`、`outside_allowed_roots`。 |
| `unsupported_content_block` | false | prompt 含非 `text` 块。`details` 含 `index`、`type`、`supported: ["text"]`。改用文本块。 |
| `prompt_too_large` | false | 合并文本超过 262,144 字节。`details` 含 `max_bytes`、`actual_bytes`。拆分或精简 prompt。 |
| `idempotency_conflict` | false | 同一幂等键对应不同的请求内容或 prompt。为新请求生成新的 `idempotency_key`。 |
| `turn_in_progress` | true | 任务当前 turn 仍在进行。先用 `acp_get_status` 或 `acp_wait` 等待终态，再按需续派。 |
| `profile_concurrency_limit` | true | 同一 profile 的非终态 turn 数达到 `max_concurrent_turns`。`details` 含 `agent_profile_id`、`max_concurrent_turns`、`in_flight_turns`。稍后重试或等待其他任务终态。 |
| `task_not_found` | false | `task_id` 或指定 `turn_id` 不存在。核对 ID 与数据目录。 |
| `task_mapping_mismatch` | false | 提供的 `bunny_item_id` / `bunny_task_id` 与持久化映射不一致，或 `turn_id` 属于其他任务。核对映射。 |
| `task_not_followable` | false | 任务当前状态不允许续派（`failed`、`unknown`、`interrupted`、强制取消、被替代旧任务等）。按 `details` 判断创建新任务或结束。 |
| `create_retry_not_allowed` | false | 同创建幂等键命中既有任务，但该任务不属于可安全重试的预派发失败。`details` 含 `existing_task_id`、`status`、`prompt_delivered`、`has_binding`。用既有 `task_id` 查询状态，或为新请求使用新键。 |
| `conductor_instance_locked` | true | 同一数据目录已被另一个存活实例持有 `.owner.lock`。`details.owner` 含 `pid`、`started_at`、`pid_started_at`。关闭其他实例或为当前实例设置独立的 `BUNNY_ACP_DATA_DIR`。 |
| `result_not_ready` | true | 终态结果尚未固化。稍后重试 `acp_get_result`。 |
| `agent_unavailable` | false | profile 的 `command` 未找到或不可执行（`details.reason: "command_not_found"`）。修正 `command`；Windows 上指向原生 `.exe` / `.com` 或使用 `node` 加入口脚本。 |
| `spawn_failed` | false | 子进程创建失败。检查 `command`、权限与系统资源。 |
| `protocol_version_unsupported` | false | 外部 Agent 返回的 ACP `protocolVersion` 非 1，或返回 `-32022` / 版本不匹配。首版只支持 ACP v1。 |
| `auth_required` | false | 外部 Agent 返回 `-32000`（认证要求），可发生在 `initialize`、`session/new`、`session/load`、`session/resume`、`session/prompt`。用该 Agent 自己的 CLI 完成登录后重试。`details` 含 `phase`、`method`、`jsonrpc_code`、`agent_message`。 |
| `handshake_failed` | false | `initialize` 返回一般错误或结构非法。检查 Agent 版本与 ACP 支持。 |
| `session_setup_failed` | false | `session/new` 失败（非 `auth_required`、非超时、非参数错误）。`details` 含 `cause_code`、`jsonrpc_code`、`agent_message`。 |
| `session_unresumable` | false | 续派时外部会话无法恢复：Agent 未声明 `session/resume` 与 `loadSession`，或恢复调用失败。`details` 含 `capability`、`cause_code`、`session_id` 等。创建新任务以建立新会话。 |
| `agent_error` | false | 外部 Agent 返回 JSON-RPC 错误响应（`details.jsonrpc_code`、`method`、`agent_message`）。 |
| `protocol_error` | false | 外部 Agent 违反协议：非法 JSON、非法消息结构、超长行、非法结果结构、`-32700` / `-32600`、错误对象缺少整数 `code` 等。 |
| `process_exited` | false | 子进程退出、stdout 关闭、超长行关闭连接，或派发因取消中止。 |
| `request_timeout` | false | 准备阶段或控制面请求在 `setup_timeout_ms` 预算内未完成（`session/prompt` 运行时长本身不设超时）。`details` 含 `phase`、`method`、`timeout_ms`、`request_id`。 |
| `conductor_state_incomplete` | false | 启动恢复检出非终态任务缺少对应 turn，任务被置为 `failed`。该码出现在任务的 `last_error` 与 `blocking_reason` 中，可同创建幂等键安全重试。 |
| `not_implemented` | false | 当前版本仅 `acp_list_agents` 返回该码（`details.tool`）。 |
| `internal_error` | false | 未归类的内部错误，或存储层错误映射。查看 `details.store_code`：`store_invalid_data_dir`、`store_corrupt`、`store_io_error`、`store_schema_too_new`、`store_migration_failed`、`store_lock_timeout`、`binding_conflict`、`external_session_conflict`、`turn_not_found`、`result_immutable`、`invalid_state_transition`。其中 `store_lock_timeout` 可稍后重试，其余需检查数据目录或状态文件。 |

说明：

- `task_uncertain` 在 `src/errors.mjs` 中定义保留，当前工具路径不会返回该码；终态不确定信息通过结果的 `status`（`unknown` / `interrupted`）与 `diagnostics.uncertain` 表达。
- `profile`、cwd 与配置校验在启动外部 Agent 之前完成，校验失败时不创建任务、不启动子进程。
- 工具名未知时 `details` 为 `{ "tool": "<name>" }`；其他错误的 `details` 字段随触发场景变化。

## 常见失败处理

| 现象 | 处理 |
| - | - |
| 创建或续派返回 `invalid_params`，`details.reason` 为 `config_missing` / `config_invalid` | 在 `<data-dir>/config.json` 放入或修正配置；按 `details.errors[].path` 定位字段。 |
| `cwd_not_allowed` | 传入已存在目录的绝对路径，并确保其真实路径位于该 profile 的 `allowed_cwd_roots` 内。 |
| `auth_required` | 用外部 Agent 自己的 CLI 登录并确认其可独立运行，再重试。插件与仓库不保存或注入凭据。 |
| 任务终态为 `failed` 且 `diagnostics.retry_safe: true` | 确定未投递，可按同一创建幂等键重试（可能触发 `reattempt`），或为续派准备阶段失败创建新任务。 |
| 任务终态为 `unknown` 或 `interrupted` | 结果不确定，按 `diagnostics` 与 `cancel_diagnostics` 排查，不重放 prompt；创建新任务重新派发。 |
| 连续收到 `conductor_instance_locked` | 关闭占用同一数据目录的其他插件实例，或为该实例配置独立的 `BUNNY_ACP_DATA_DIR`。 |
| 事件分页出现 `gap: true` 或 `trimmed_before: true` | 从返回的 `earliest_cursor` 继续读取保留窗口内的事件。 |
