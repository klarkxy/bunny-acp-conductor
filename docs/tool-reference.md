# MCP 工具参考（v0.1.0）

本文是 Bunny ACP Conductor 暴露给 MCP Client 的五个 v2 工具的参考文档。参数与约束来自 `src/tool-schemas.mjs` 与 `src/tools.mjs`，返回字段与失败语义来自 `src/conductor/runtime.mjs`、`src/discovery.mjs`、`src/drivers/`、`src/permissions.mjs` 与 `src/errors.mjs`。快速上手与可选配置见 [README](../README.md)，双轨兼容矩阵见 [agent-matrix.md](./agent-matrix.md)，v2 架构契约见 [ADR 0002](./adr/0002-v2-thin-substrate.md)。

## 调用约定

- 传输：`server.mjs` 以 stdio JSON-RPC 2.0 运行，每行一条 JSON 消息。MCP 声明见 `bunny-acp-conductor.mcp.json`：`command: "node"`、`args: ["./server.mjs"]`、`timeout: 120000`。
- 协议版本：`initialize` 支持 `2025-11-25`（最新）、`2025-06-18`、`2025-03-26`、`2024-11-05`；请求的版本不在列表时返回最新版本。`serverInfo` 为 `{ "name": "bunny-acp-conductor", "version": "0.1.0" }`。
- `tools/list` 返回以下五个工具的完整 `inputSchema`：`acp_discover_agents`、`acp_dispatch`、`acp_inspect`、`acp_respond_permission`、`acp_cancel`。每个 schema 都设置 `type: "object"` 与 `additionalProperties: false`，未知字段返回 `invalid_params`。
- `tools/call` 先做 schema 与语义校验，再调用业务处理函数。成功与失败都返回统一对象，MCP 响应带三部分：
  - `content[0].text`：结果对象的 JSON 文本。
  - `structuredContent`：同一个结果对象。
  - `isError`：`ok` 为 `false` 时为 `true`。
- 成功：`{ "ok": true, ... }`。请求级失败：
  ```json
  {
    "ok": false,
    "error": {
      "code": "invalid_params",
      "message": "Invalid arguments for acp_dispatch.",
      "retryable": false,
      "details": { "errors": [{ "path": "$.extra", "message": "is not allowed" }] }
    }
  }
  ```
- 未知工具名返回 `invalid_params`（`details.tool`）。参数校验在业务处理之前完成，校验失败时不创建任务、不读取配置、不启动子进程。
- 请求在 MCP 会话初始化之前发送时返回 JSON-RPC 错误 `-32002`；非法 JSON 返回 `-32700`；未知方法返回 `-32601`。

### 通用参数规则

| 参数 | 约束 |
| - | - |
| `task_id` | 1 到 256 字符，禁止控制字符。新任务由 `acp_dispatch` 返回，格式为 `task_<uuid>`。 |
| `prompt` | 非空字符串，或非空内容块数组。字符串去除首尾空白后不能为空；数组每项为对象且含 `type`，支持 `text`、`image`、`resource_link`、`resource`（`additionalProperties: false`）。字符串或所有 `text` 块合并后的 UTF-8 字节数上限为 262,144（256 KiB）。空值返回 `invalid_params`，超限返回 `prompt_too_large`，不支持的块类型或结构返回 `unsupported_prompt_block`。Codex 驱动只接受 `text` 与 `resource_link`，`image` 与 `resource` 返回 `unsupported_prompt_block`；ACP 驱动按 Agent 协商的 `promptCapabilities` 放行 `image` 与 `resource`。 |
| `cwd` | 1 到 4096 字符，无控制字符。解析真实路径后必须存在、为目录且可访问，否则返回 `invalid_cwd`。新建任务省略时取插件进程当前工作目录；续派省略时沿用任务记录 `cwd`，显式传入时必须与任务记录 `cwd` 相同。 |
| `metadata` | 可选对象，仅允许 `bunny_item_id`、`bunny_task_id`、`idempotency_key` 三个键；值均为 1 到 128 字符的非空字符串（可选或 `null`）。`bunny_item_id` / `bunny_task_id` 存入任务记录，`idempotency_key` 仅用于当前进程内的内存幂等命中，不写入任务文件固定字段。 |
| `wait_ms` | 整数毫秒，0 到 90000。越界或非整数返回 `invalid_params`；等待窗口到期返回当前快照并置 `timed_out: true`（`acp_inspect`）或直接返回运行中快照，不视为错误。 |
| `max_chars` | 1 到 60000，默认 `32000`。控制内联返回的 `output_text` 最大字符数。 |
| `permission_mode` | `readonly`、`workspace-write`、`full-auto` 或 `on-request`。新建默认 `workspace-write`；续派省略时沿用任务当前值，显式传入则覆盖并落盘。 |
| `driver` | `acp` 或 `codex`。 |
| `model` / `mode` | 可选字符串或 `null`，最长 256 字符。`model` 通过 ACP `session/set_config_option` 传递，`mode` 通过 `session/set_mode` 传递；Codex 记录 `diagnostics.mode_ignored`。 |

## 工具索引

| 工具 | 用途 |
| - | - |
| `acp_discover_agents` | 自动发现本机 ACP 与 Codex Agent，或现场探测自定义命令。 |
| `acp_dispatch` | 新建任务并派发 turn，或对既有 `task_id` 续派新 turn。 |
| `acp_inspect` | 查看任务摘要、挂起权限、事件与分页结果，或列出历史任务。 |
| `acp_respond_permission` | 响应挂起中的权限审批请求。 |
| `acp_cancel` | 异步请求取消任务并结算挂起权限。 |

## acp_discover_agents

探测本机可用的 ACP 与 Codex CLI Agent，写入或读取 `<data-dir>/discovery-cache.json`；自定义注册另独立持久化于 `<data-dir>/custom-agents.json`。内置探针表包含 `opencode`、`claude-agent-acp`、`gemini`、`kimi` 与 `codex`。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| - | - | - | - | - |
| `refresh` | boolean | 否 | `false` | 为 `true` 时忽略缓存，强制重新探测全部候选项（含已持久化的自定义注册）并原子重写缓存。 |
| `custom_agent` | object | 否 | 无 | 现场探测自定义命令：`{ id?, name?, driver?, command, args?, env? }`。`command` 必填非空；`id` 缺省由命令 basename 去扩展名清洗得到；`driver` 缺省 `acp`；`args` 缺省 `[]`；`env` 只允许非敏感字符串常量。不能与 `agent_id` 同时传入。 |
| `agent_id` | string | 否 | 无 | 仅探测单个目标 Agent，避免全量扫描拖慢等待窗口；不能与 `custom_agent` 同时传入。 |
| `session_preflight` | boolean | 否 | `false` | 显式单目标会话预检（需同时指定 `agent_id` 或 `custom_agent`，且必须提供 `cwd`）。默认关闭。预检为只读检查（不写入 `discovery-cache.json` 或 `custom-agents.json`，不创建任务历史记录）：对 ACP 执行 `initialize` + `session/new` 后清理子进程，**不发送 prompt、不自动登录，但可能创建空外部会话**；对 Codex 明确报告不支持无生成预检，仅校验版本身份与 `exec --help`。未注册的 `agent_id` 返回 `agent_not_available`，已知但未安装/失败的目标在 `agents[0]` 返回结构化预检快照。 |
| `cwd` | string | 否 | 无 | 显式 `session_preflight: true` 时必填的已有工作目录路径；未开启 `session_preflight` 时禁止传入。 |

**成功返回**

| 字段 | 说明 |
| - | - |
| `discovered_at` | 本次发现时间（ISO-8601 UTC）。 |
| `from_cache` | 直接命中未过期缓存时为 `true`。 |
| `available_ids` | `available === true` 的 Agent ID 列表。 |
| `agents[]` | 探测快照数组，基础字段及兼容扩展字段见下表。 |

| `agents[]` 字段 | 说明 |
| - | - |
| `id`、`name`、`driver`、`command`、`args` | 候选项标识与启动定义。 |
| `resolved_path` | 解析到的可执行文件或脚本路径；未安装时为 `null`。 |
| `installed`、`available` | 是否找到可执行入口、是否通过探测。 |
| `reason` | `null`、`executable_not_found` 或 `probe_failed`。 |
| `probe_level`（可选） | 已验证层级：`none`（未找到或参数无效）、`installed`（找到入口但协议探测失败）、`protocol`（ACP 握手或 Codex 身份+`exec --help` 通过）、`session`（显式 ACP `session/new` 预检通过）。 |
| `readiness`（可选） | 分层状态 `{ installed, protocol_ready, session_ready }`；未做会话预检或 Codex 不支持预检时 `session_ready` 为 `null`。 |
| `failure_phase`（可选） | 失败阶段或 `null`：`resolve`、`validate`、`version`、`exec_help`、`initialize`、`session_new`、`discovery_timeout`、`unsupported_driver`。 |
| `version` | ACP `agentInfo.version` 或 Codex `--version` 输出；未知时为 `null`。 |
| `capabilities` | 能力快照（ACP 为握手协商结果；Codex 为固定 `{ loadSession: true, promptCapabilities: { image: false, embeddedContext: false }, supportsResume: true }`）。 |
| `auth_status` | `ready`、`auth_required` 或 `unknown`。默认探测不做登录校验保持 `unknown`，显式 ACP `session_preflight` 成功时为 `ready`，遇鉴权错误时为 `auth_required`。 |
| `auth_methods` | Agent 声明的登录方式 ID 或名称数组。 |
| `source` | `builtin`、`config` 或 `custom`。 |
| `error_message` | 探测失败的限长脱敏说明或 `null`。 |
| `error_code`（可选） | 探测或校验失败时的细化错误码（如 `invalid_params`、`not_codex_cli`、`unsupported_codex_cli`、`auth_required`、`probe_timeout`、`discovery_timeout`）。 |
| `shim_type`、`signature`、`launch`（可选） | 启动解析扩展诊断：`shim_type` 为可执行包装类型，`signature` 为启动目标指纹，`launch` 含来源、解析路径及非敏感环境来源表 `environment`。 |
| `session_preflight`（可选） | 显式 `session_preflight: true` 时返回单目标预检摘要（`checked`、`ready`、`supported`、`cwd` 及说明/失败诊断）；不创建任务历史记录。 |

**行为要点**

- 缓存有效期默认 600000ms（10 分钟），并在 `config.json`、`custom-agents.json`、`PATH` 或已解析可执行文件身份变化时自动失效；损坏的缓存文件视为过期并重新探测，不导致插件启动失败。全量探测限制并发与总超时并共享进行中探针，按 `agent_id` 派发时优先单目标解析，不被其他慢目标阻塞。
- 未找到命令时对应条目标记 `installed: false`、`available: false`、`reason: "executable_not_found"`；握手失败或超时标记 `installed: true`、`available: false`、`reason: "probe_failed"`，不返回工具级错误。
- 可选 `config.json` 存在时，同名 `profile_id` 覆盖内置项，新 ID 追加为候选项；文件存在但 JSON 或 schema 非法时返回 `config_invalid`。`custom_agent` 结构非法返回 `invalid_params` 或 `invalid_command`；探测成功结果写入缓存，后续可在 `acp_dispatch` 中按 `agent_id` 引用。

## acp_dispatch

新建任务并派发首个 turn，或通过 `task_id` 在同一外部会话续派新 turn。调用在 turn 进入终态、进入 `waiting_permission` 或等待达到 `wait_ms` 后返回；未结束的任务在后台继续运行。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| - | - | - | - | - |
| `task_id` | string | 否 | 无 | 传入表示续派既有任务；与 `agent_id`、`command`、`args`、`driver`、`resume_session_id` 互斥，同时出现返回 `invalid_params`。 |
| `agent_id` | string | 否 | 无 | 新建时引用内置探针、`config.json` 覆盖或缓存中的 Agent。缓存缺失或未命中会触发自动发现；仍未找到或不可用时返回 `agent_not_available`（`details.available_ids`）。 |
| `command` | string | 否 | 无 | 新建时直接指定启动命令；不能与 `task_id` 同时出现。 |
| `args` | string[] | 否 | `[]` | 配合 `command` 的参数。 |
| `driver` | string | 否 | 取 `agent_id` 对应探测记录的 driver；直接 `command` 时缺省 `acp` | `acp` 或 `codex`。 |
| `resume_session_id` | string | 否 | 无 | 仅新建可用：以已知外部 `session_id` / `thread_id` 附着恢复，不创建新外部会话。 |
| `force_resume` | boolean | 否 | `false` | 仅续派有效，且单独传 `force_resume: true` 而没有 `task_id` 会返回 `invalid_params`。允许在 `interrupted`、`unknown` 或 `forced_cancel === true` 时显式复用原 `external_session_id`。 |
| `cwd` | string | 否 | 新建取进程当前目录；续派沿用任务记录 | 见通用参数规则。 |
| `prompt` | string \| array | 是 | 无 | 新 turn 的提示词或内容块数组。 |
| `permission_mode` | string | 否 | 新建 `workspace-write`；续派沿用任务值 | 四档权限模式之一。 |
| `model` | string \| null | 否 | 新建 `null`；续派省略沿用，传值覆盖 | 可选模型覆盖。 |
| `mode` | string \| null | 否 | 新建 `null`；续派省略沿用，传值覆盖 | 可选会话模式覆盖。 |
| `mcp_servers` | array | 否 | 无 | 透传给标准 ACP 会话的 `mcpServers`；Codex 不消费。 |
| `wait_ms` | integer | 否 | `25000` | 0 到 90000；为 `0` 时派发起始后立即返回。 |
| `max_chars` | integer | 否 | `32000` | 1 到 60000；终态内联 `output_text` 的最大字符数。 |
| `metadata` | object | 否 | 无 | 见通用参数规则。 |

**成功返回**

公共字段包含：`ok`、`task_id`、`turn_id`、`external_session_id`（新会话尚未建立时可为 `null`）、`state`、`pending_permissions`（无挂起时为 `[]`）与 `next_cursor`（当前内存事件游标整数）；v2.1 兼容扩展附加 `cwd`、`cwd_source`（`explicit`、`service` 或 `stored`）、省略 `cwd` 时的可选 `cwd_hint` 及可选 `launch` 启动诊断摘要（含非敏感环境来源表 `environment` 与可选 `changed_since_probe`）。

| `state` 类别 | 额外返回字段 |
| - | - |
| `starting`、`running`、`cancelling`（含等待超时） | `partial_output_text`：当前已拼接的文本，未产生输出时为 `""`。Codex 驱动（`driver: "codex"`）将过程/草稿消息保留在事件流（`acp_inspect` + `include_events: true`）中，运行期 `partial_output_text` 保持为 `""`，避免草稿与最终答复混淆。 |
| `waiting_permission` | `pending_permissions[]`（条目字段见下文）与 `partial_output_text`。 |
| 终态：`completed`、`cancelled`、`failed`、`interrupted`、`unknown` | `stop_reason`、`output_text`、`truncated`、`next_result_cursor`、`tool_calls_summary`、`usage`、`diagnostics`、`error`。`output_text` 按 `max_chars` 内联；超出时 `truncated: true`，用 `next_result_cursor` 作为 `acp_inspect.result_cursor` 续读。 |

运行期失败（如 `auth_required`、`agent_error`、`agent_process_exited`、`stalled`、`timed_out`、`session_resume_unsupported`、`session_setup_failed`、`protocol_version_unsupported`、`request_timeout`、`spawn_failed`）同样以 `ok: true` 返回终态字段，错误位于 `error` 与 `diagnostics`，不使用工具失败信封。

**超时与等待边界**

- `wait_ms` 仅控制本次 MCP 工具调用的等待窗口；到期返回运行中快照并在 `acp_inspect` / `acp_respond_permission` 顶层置 `timed_out: true`，任务本身继续执行。
- 可选 `config.json` 的 `settings.stall_timeout_ms`（整数 `0..2147483647`，默认 `1800000`，`0` 关闭）在进入执行阶段后监控当前轮有效 Agent 活动（`acp_inspect`、回放、噪声帧与 stderr 日志不刷新；挂起审批期间暂停静默计时并在最后一项结算后沿用剩余预算）；到期走统一取消回收路径，终态为 `failed`（无法确认退出时为 `unknown`），`stop_reason` 与 `error.code` 为 `stalled`。
- 可选 `settings.turn_timeout_ms`（整数 `0..2147483647`，默认 `0` 关闭）从 turn 受理起计算整轮总时限（含准备、执行与审批）；到期结算全部挂起审批并回收进程，终态为 `failed`（无法确认退出时为 `unknown`），`stop_reason` 与 `error.code` 为 `timed_out`。
- 可选 `settings.acp_idle_unload_ms`（整数 `0..2147483647`，默认 `0` 逐轮关闭）在 ACP 轮次健康完成后保留空闲连接并在空闲超时后卸载；Codex 始终逐轮退出。直接 `command` 派发同样读取并校验上述三项配置；缺失 `config.json` 时按默认值运行，非法值返回 `config_invalid`。

**续派规则**

- 任务不存在返回 `task_not_found`。本实例活跃任务处于 `starting`、`running`、`waiting_permission` 或 `cancelling` 时返回 `task_busy`（`retryable: true`），`details` 附 `task_id`、`turn_id` 与 `pending_permissions`。
- 由其他实例持有的活跃任务续派返回 `task_owner_conflict`（`details.reason: "foreign_owner"`，或恢复认领期间为 `"lock_busy"`）；归属或子进程退出证据不足返回 `task_owner_unknown`（`details.reason: "identity_unknown"`）。当原 owner 已确认退出时，显式传 `force_resume: true` 可按需锁内核验并清理孤儿进程后恢复续派（若原 owner 仍存活则仍拒绝并报 `foreign_owner`）。
- 拥有非空 `external_session_id` 且状态为 `completed`、未触发强制终止（`forced_cancel !== true`）的 `failed` 或 `cancelled` 时可直接续派。
- 状态为 `interrupted`、`unknown` 或任意终态且 `forced_cancel === true`（含取消或超时强制回收进程树）时，未传 `force_resume: true` 返回 `task_resume_confirmation_required`；`details` 固定包含 `task_id`、`external_session_id`、`lifecycle_state`、`forced_cancel` 与 `last_turn_summary`。传 `force_resume: true` 后复用原外部会话；需要恢复但没有 `external_session_id` 时返回 `external_session_id_missing`。
- 默认（`settings.acp_idle_unload_ms: 0`）每轮 turn 重新拉起独立子进程，并以任务记录的 `external_session_id` 按协商能力恢复会话（ACP 优先 `session/resume`，仅在 `-32601` 且声明 `loadSession` 时回退 `session/load`；Codex 始终逐轮 `resume <thread_id>`）。开启正值 `settings.acp_idle_unload_ms` 后，仅在同一实例、任务、外部会话、工作目录、启动签名、`mcp_servers` 与 `permission_mode` 完全匹配且连接健康时复用空闲 ACP 连接，每轮重建权限控制器、回调与计时器；连接异常时仅在确认尚未派发 prompt 前回退冷恢复，执行中断连不自动重放。空闲期间保留 `owner` 并清空 `active_child`，到期、超额淘汰、配置变化或宿主关闭时有界卸载并释放 `owner`。
- 同一进程内传入相同的 `metadata.idempotency_key` 再次派发时，命中内存幂等表并返回既有任务快照（新建）或既有 turn 快照（续派）。

**示例**

```json
{
  "name": "acp_dispatch",
  "arguments": {
    "agent_id": "codex",
    "cwd": "/absolute/path/to/workspace",
    "prompt": "Review the change and list any failing tests.",
    "permission_mode": "readonly",
    "wait_ms": 25000,
    "metadata": { "bunny_item_id": "item-42", "bunny_task_id": "task-7" }
  }
}
```

## acp_inspect

查看单个任务详情或历史任务列表。只读，不改变任务状态。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| - | - | - | - | - |
| `task_id` | string | 否 | 无 | 不传时进入历史列表模式；传 `list_history: true` 时即使同时传 `task_id` 也走列表模式。 |
| `list_history` | boolean | 否 | `false` | 为 `true` 时返回最近任务摘要列表。 |
| `limit` | integer | 否 | `20` | 1 到 100；历史列表条数或事件单页条数上限。 |
| `wait_ms` | integer | 否 | `0` | 0 到 90000；任务非终态且 `wait_ms > 0` 时等待状态变化、事件变化、挂起权限变化、进入终态或 `waiting_permission`。列表模式忽略。 |
| `include_events` | boolean | 否 | `false` | 为 `true` 时附带内存事件缓冲中 `cursor > after_cursor` 的事件。 |
| `after_cursor` | integer | 否 | `0` | 事件游标，非负整数。 |
| `include_result` | boolean | 否 | `true` | 为 `true` 时附带最新轮次的结果或部分输出分页对象。 |
| `result_cursor` | string | 否 | `"0"` | 原样传入 `next_result_cursor`。十进制偏移读取最新轮次，带幂等键的派发返回 `turn_id:偏移` 以续读原轮次。任务摘要仍反映当前状态。游标格式错误或轮次不属于该任务时返回 `invalid_params`。 |
| `max_chars` | integer | 否 | `32000` | 1 到 60000；单页 `output_text` 最大字符数。 |

**列表模式返回**：`{ "ok": true, "tasks": [TaskSummary...] }`，按 `updated_at` 倒序，最多 `limit` 条；损坏的任务文件记录 stderr 告警并跳过。

**详情模式返回**

| 字段 | 说明 |
| - | - |
| `timed_out` | 等待到期且未发生目标变化时为 `true`。外部只读任务在 `wait_ms > 0` 时按剩余预算异步退避重读磁盘，状态、轮次或拥有者变化、进入终态或确认原 owner 退出时提前返回（只读查询不改写任务文件；若确认原 owner 退出导致状态滞留非终态，可核验工作区后以 `force_resume: true` 按需恢复）。 |
| `task` | `TaskSummary`，字段见下表，并附运行期生成的 `snapshot_source`（`"local"` 表示本地运行快照，`"disk"` 表示磁盘快照，不写入任务文件）。 |
| `pending_permissions` | 始终返回；无挂起时为 `[]`。**注意**：当 `task.snapshot_source === "disk"` 时，挂起审批仅存在于拥有者内存，因此 `pending_permissions: []` 不代表无需审批；应结合 `task.state === "waiting_permission"` 判断并回到拥有者实例处理。 |
| `events` | 仅 `include_events: true` 时出现：`{ events: [{ cursor, turn_id, seq, kind, replay, late, payload, created_at }], next_cursor, has_more }`。对于其他实例拥有或最新轮次由其他实例执行的外部磁盘快照，当前实例内存中没有该轮流式事件，返回空页且 `next_cursor` 保持 `after_cursor`（本实例自己完成的轮次在终态落盘后虽标 `snapshot_source: "disk"`，仍可能返回本实例内存保留事件）。`replay: true` 表示 `session/load` 恢复历史回放，`late: true` 表示真实 `session/prompt` 窗口外的更新（此时 `turn_id` 为 `null`）；正文、工具摘要、usage 与活跃时间戳只统计本轮且 `replay === false && late === false` 的事件。 |
| `result` | 仅 `include_result: true` 时出现：`{ final, turn_id, state, stop_reason, output_text, result_cursor, next_result_cursor, has_more, truncated, tool_calls_summary, usage, diagnostics, error }`。非终态时 `final: false`，ACP 驱动下拥有者内存中的 `output_text` 为当前部分输出并按 `max_chars` 分页，外部磁盘快照（`snapshot_source === "disk"`）下为 `""`；Codex 驱动在运行期将过程消息保留在 `events` 中，`output_text` 保持 `""`、`next_result_cursor` 保持 `"0"`，避免草稿长度推进结果游标导致漏读较短的最终答复。终态时 `final: true`，从任务记录的 `output_text` 按 `result_cursor` / `max_chars` 切片（Codex 仅返回选定的最终答复）。 |

`TaskSummary` 字段：`task_id`、`agent_id`、`profile_id`、`driver`、`launch`（基础 `{ command, args }`，v2.1 可选扩展含 `source`、`driver`、`signature`、`cwd_source`、`summary`）、`cwd`、`external_session_id`、`state`、`snapshot_source`（`"local"` 或 `"disk"`，按读取来源生成，不落盘）、`permission_mode`、`model`、`mode`、`metadata`（固定含 `bunny_item_id`、`bunny_task_id`）、`active_child`（`{ pid, started_at, command }` 或 `null`）、`active_turn_id`、`latest_turn_id`、`forced_cancel`、`last_error`、`created_at`、`updated_at`、`turns[]`（每项含 `turn_id`、`turn_index`、`state`、`stop_reason`、`error`、`diagnostics`、`forced_cancel`、`started_at`、`completed_at`）。

**错误**：任务不存在返回 `task_not_found`；`result_cursor` 非法或参数越界返回 `invalid_params`。外部控制操作（`acp_cancel`、`acp_respond_permission`、外部活跃任务的 `acp_dispatch` 续派/恢复）返回 `task_owner_conflict`（`details.reason: "foreign_owner"` / `"stale_revision"` / `"lock_busy"`）或 `task_owner_unknown`（`details.reason: "identity_unknown"`），不改写任务文件也不向进程发信号。

## acp_respond_permission

响应 `pending_permissions[]` 中的一条挂起权限请求，并可选等待任务继续推进。负责审批的入口是 `on-request` 模式的 ACP 任务；Codex 不产生挂起请求。

| 参数 | 类型 | 必填 | 约束与说明 |
| - | - | - | - |
| `task_id` | string | 是 | 目标任务 ID。 |
| `request_id` | string | 是 | 取自 `pending_permissions[].request_id`。 |
| `decision` | string | 是 | `allow_once`、`allow_always`、`reject_once`、`reject_always` 或 `cancel`。 |
| `wait_ms` | integer | 否 | 默认 `25000`，0 到 90000；下发决策后顺带等待任务继续推进。 |

**选项匹配与回退**

- 优先查找与 `decision` 同 `kind` 的选项；仅 `allow_always` 无匹配时可回退 `allow_once`，仅 `reject_always` 无匹配时可回退 `reject_once`。
- `allow_once` 与 `reject_once` 只做精确匹配，不向 `always` 反向回退；`cancel`、无匹配或回退后仍无匹配时返回 `{ "outcome": { "outcome": "cancelled" } }`。
- 定位成功后立即从挂起表移除、清理兜底定时器并唤醒等待者；若该任务已无挂起项且原状态为 `waiting_permission`，状态恢复为 `running`。重复调用同一 `request_id`、请求已取消、任务已终态或驱动不支持挂起审批时返回 `permission_request_not_found`。

**成功返回**

`ok`、`task_id`、`request_id`、`applied: true`、`state`、`snapshot_source`、`timed_out`、`pending_permissions`、`next_cursor`。终态时内联与 `acp_dispatch` 相同的终态结果字段（`stop_reason`、`output_text`、`truncated`、`next_result_cursor`、`tool_calls_summary`、`usage`、`diagnostics`、`error`）；非终态时附 `partial_output_text`。`wait_ms` 等待在任务完结或触发下一个待审批请求时提前返回，超时返回当前快照且不视为错误。

挂起项默认 300000ms 未响应时按 `reject_once` 结算（无该选项时返回 `cancelled` outcome）。`acp_cancel` 会先将该任务所有挂起请求以 `cancelled` 结算并清理定时器。

**挂起权限条目字段**

`request_id`、`task_id`、`turn_id`、`tool_call_id`、`kind`、`title`、`locations`、`available_decisions`（每项 `{ option_id, kind, name }`）、`created_at`。

## acp_cancel

请求异步取消任务的活跃 turn 或准备阶段，立即返回当前状态，不阻塞等待宽限期。详见 [cancellation.md](./cancellation.md)。

| 参数 | 类型 | 必填 | 说明 |
| - | - | - | - |
| `task_id` | string | 是 | 目标任务。 |
| `reason` | string | 否 | 简短非敏感原因，最多 512 字符；写入前脱敏并压成单行、限 256 字符。 |

**返回**

| 字段 | 说明 |
| - | - |
| `task_id` | 目标任务。 |
| `accepted` | 首次接受、仍在 `cancelling` 的重复调用，以及无可取消活跃运行的任务为 `true`；终态任务为 `false`。 |
| `already_terminal` | 任务在调用前已是终态时为 `true`。 |
| `state` | 返回时的任务状态：活跃任务首次取消为 `cancelling`；重复取消仍为 `cancelling`；无活跃运行收尾时可为 `cancelled`；终态任务返回既有终态。 |

**后续跟踪**：使用 `acp_inspect` 读取终态、`forced_cancel`、`stop_reason`、`error` 与 `diagnostics`。Agent 以 `stop_reason: "cancelled"` 确认时终态 `cancelled` 且 `forced_cancel: false`；宽限期届满或驱动强制回收进程树时终态 `cancelled` 且 `forced_cancel: true`；进程退出无法确认时终态 `unknown`。任务不存在返回 `task_not_found`；外部活跃任务返回 `task_owner_conflict`，归属不明或无匹配本地运行时返回 `task_owner_unknown`（`details.reason: "identity_unknown"`）。

## 状态、权限模式与恢复

### 任务状态

| 类别 | 状态 |
| - | - |
| 进行中 | `starting`、`running`、`waiting_permission`、`cancelling` |
| 终态 | `completed`、`cancelled`、`failed`、`interrupted`、`unknown` |

- `interrupted`：宿主重启或异常退出后启动恢复检出未完成任务，清理登记的 `active_child` 并保留 `external_session_id` 与已有输出，诊断含 `interrupted_reason: "host_restarted"`。
- `unknown`：运行期失去可观测结果（如取消期间连接丢失或强制终止未确认），结果不确定。
- `completed`、`failed` 或未强制取消的 `cancelled` 任务可用 `task_id` 直接续派；`interrupted`、`unknown` 或曾 `forced_cancel` 的任务必须显式传 `force_resume: true`，否则返回 `task_resume_confirmation_required`。

### 四档 `permission_mode`

| 模式 | 只读类（`read`、`search`、`think`） | 文件变更类（`edit`、`delete`、`move`） | 命令执行（`execute`） | 其他（`fetch`、`other`、缺失 `kind`） |
| - | - | - | - | - |
| `readonly` | 自动允许 | 自动拒绝 | 自动拒绝 | 自动拒绝 |
| `workspace-write`（默认） | 自动允许，除非涉及系统凭据敏感目录外泄禁区 | `locations` 非空且全部位于 `cwd` 内时自动允许，否则自动拒绝 | 自动允许，明显越界破坏性命令（如递归删除根目录）除外 | 携 `locations` 且存在越出 `cwd` 的路径时自动拒绝，否则自动允许 |
| `full-auto` | 自动允许 | 自动允许 | 自动允许 | 自动允许 |
| `on-request` | `cwd` 内自动允许；任一 `location` 越出 `cwd` 时挂起 | `edit` 的 `locations` 非空且全部位于 `cwd` 内时自动允许，否则挂起；`delete`、`move` 一律挂起 | 一律挂起等待审批 | 一律挂起等待审批（缺失 `locations` 的文件变更同样挂起） |

- 自动允许时优先选择 `allow_once`，仅当 Agent 未提供 `allow_once` 时选择 `allow_always`。
- 自动拒绝时选择 `reject_once`；Agent 未提供 `reject_once` 时直接返回 `cancelled` outcome，不反向回退 `reject_always`。
- 判定基于 Agent 通过 ACP 上报的 `kind`、`locations` 与 `cwd` 真实路径；挂起状态通过 `waiting_permission` 与 `pending_permissions` 暴露。
- **Codex 限制**：`codex exec` 为非交互模式，无法挂起审批；`on-request` 自动回退为 `workspace-write`，并在 `diagnostics.permission_mode_fallback` 写入固定说明 `codex exec runs non-interactively; downgraded on-request to workspace-write`。Codex 的 `readonly`、`workspace-write`、`full-auto` 分别映射到 `--sandbox read-only`、`workspace-write`、`danger-full-access`。

### 运行期诊断与错误码

请求级失败返回 `{ "ok": false, "error": { "code", "message", "retryable", "details" } }`：

| 错误码 | retryable | 触发场景与处理 |
| - | - | - |
| `invalid_params` | false | 参数不符合 schema、未知工具、`task_id` 与新建字段互斥冲突、`force_resume` 缺少 `task_id`、`result_cursor` 非法。按 `details.errors` 修正。 |
| `invalid_command` | false | 自定义命令或参数含非法字符、换行或无法安全转义。修正命令或参数。 |
| `executable_not_found` | false | 直接传入的 `command` 未在 PATH 或指定路径找到。检查命令或改用 `agent_id`。 |
| `agent_not_available` | false | 未提供 `agent_id` 或 `command`，或目标未命中/未安装/探测不可用，或续派无法恢复原启动配置。新建/发现解析失败等部分场景在 `details.available_ids` 给出当前可用 ID；续派恢复原启动配置失败时 `details` 返回 `{ task_id, reason }`（如 profile/自定义注册缺失、可执行文件缺失或启动签名变化），无 `available_ids`，调用方按可选字段处理。 |
| `invalid_cwd` | false | `cwd` 不是字符串、不存在、不是目录或不可访问。传入已存在且可访问的目录绝对路径。 |
| `unsupported_prompt_block` | false | 内容块类型、结构不合法或目标驱动/Agent 能力不支持。改用支持的块类型。 |
| `prompt_too_large` | false | 字符串或所有 `text` 块合并超过 262,144 字节；`details` 含 `max_bytes`、`actual_bytes`。 |
| `unsupported_driver` | false | `driver` 不是 `acp` 或 `codex`。 |
| `config_invalid` | false | 可选 `config.json` 存在但 JSON 语法或 schema 非法；`details.errors` 给出精确路径。 |
| `task_not_found` | false | 指定 `task_id` 不存在。核对 ID 与数据目录。 |
| `task_busy` | true | 任务已有活跃 turn；`details` 含 `task_id`、`turn_id` 与 `pending_permissions`。先用 `acp_inspect` 等待终态。 |
| `idempotency_conflict` | false | 同一 `metadata.idempotency_key` 传入了不同的业务参数（如 `prompt`、`cwd`、`permission_mode` 变化）。修正参数或更换新幂等键。 |
| `task_owner_conflict` | true | 外部控制冲突、恢复认领占用或磁盘版本变化；`details.reason` 为 `"foreign_owner"`、`"lock_busy"` 或 `"stale_revision"`。先只读 `acp_inspect` 重读最新状态，或回到拥有者实例操作。 |
| `task_owner_unknown` | false | 归属或受管子进程退出证据不足（`details.reason: "identity_unknown"`）。仅只读检查并人工离线核验，`force_resume` 不绕过。 |
| `task_resume_confirmation_required` | false | 任务为 `interrupted`、`unknown` 或曾 `forced_cancel`，需要显式 `force_resume: true`；`details` 含 `task_id`、`external_session_id`、`lifecycle_state`、`forced_cancel`、`last_turn_summary`。 |
| `external_session_id_missing` | false | 需要恢复但任务没有非空 `external_session_id`。新建任务。 |
| `permission_request_not_found` | false | `task_id` 与 `request_id` 没有对应挂起请求（已响应、已取消、已终态或 Codex 任务）。 |
| `store_io_error` | false | 任务目录或任务文件读写/解析失败（`details` 可能含 `file`、`cause`、`task_id`、`directory`）。检查数据目录权限、磁盘空间与损坏文件。 |
| `internal_error` | false | 未归类内部错误或运行时正在关闭（`details.reason: "runtime_closing"`）。 |

运行期诊断错误（`ok: true`，位于 `acp_dispatch`/`acp_respond_permission` 顶层 `error.code` 或 `acp_inspect` 的 `result.error.code` / `task.last_error.code` / `diagnostics.error_class`）常见值：`auth_required`、`agent_error`、`agent_process_exited`、`stalled`、`timed_out`、`session_resume_unsupported`、`session_not_found`、`session_setup_failed`、`protocol_version_unsupported`、`request_timeout`、`spawn_failed`、`task_persist_failed`（关键节点或终态写盘失败，`state` 为 `failed` 或原终态不明时为 `unknown`；补偿落盘失败时结果仅驻留拥有者内存并置 `diagnostics.persistence_failed: true`）。

`diagnostics` 常见字段：`phase`、`method`、`last_activity_at`、`silent_for_ms`、`elapsed_ms`、`error_class`、`error_message`、`acp_error`、`exit_code`、`signal`、`stderr_summary`、`prompt_delivered`（`false` / `true` / `"unknown"`）、`delivery_evidence`、`retry_safe`、`forced_cancel`、`cancel_reason`、`permission_mode_fallback`、`mode_ignored`、`interrupted_reason`。`stderr_summary`、`error_message`、`acp_error` 与 `cancel_reason` 等插件诊断字段会做限长脱敏；`output_text`、`tool_calls_summary` 与任务记录业务字段按原样返回与保存。

### 六类计时参数与可关闭项

| 配置 / 参数 | 位置 | 单位 | 默认值 | 允许范围与关闭方式 |
| - | - | - | - | - |
| `wait_ms` | 工具参数（`acp_dispatch` / `acp_respond_permission` / `acp_inspect`） | ms | 派发与审批 `25000`，查询 `0` | `0..90000`；`0` 表示立即返回当前快照，仅限制单次调用等待 |
| 握手与准备 RPC 超时 | ACP 传输层单次 RPC 请求超时（代码内 `requestTimeoutMs`，`config.json` 无对应可配项） | ms | `30000` | 覆盖 `initialize`/会话建立与恢复/模式配置等准备 RPC（不含 `session/prompt`），独立于执行静默，超时返回 `request_timeout` |
| 挂起审批兜底超时 | 运行时 `PermissionCoordinator` | ms | `300000`（5 分钟） | 超时自动按 `reject_once`（无匹配则 `cancelled`）结算 |
| `settings.stall_timeout_ms` | 可选 `config.json` | ms | `1800000`（30 分钟） | `0..2147483647`；**设 `0` 关闭**；审批挂起期间暂停计时，到期报 `stalled` |
| `settings.turn_timeout_ms` | 可选 `config.json` | ms | `0`（关闭） | `0..2147483647`；**默认 `0` 关闭**；含准备、执行与审批总时长，到期报 `timed_out` |
| `settings.acp_idle_unload_ms` | 可选 `config.json` | ms | `0`（关闭，逐轮退出） | `0..2147483647`；**默认 `0` 关闭**；仅健康 ACP 轮次生效，Codex 始终逐轮退出 |

### 关键分支可校验示例（请求与响应摘录）

以下命令对象均可直接通过 `src/tool-schemas.mjs` 校验，路径均使用占位目录：

1. **显式单目标预检（仅发现不够时验证会话就绪）**

```json
{
  "name": "acp_discover_agents",
  "arguments": {
    "agent_id": "opencode",
    "session_preflight": true,
    "cwd": "/absolute/path/to/workspace"
  }
}
```

典型返回摘录（仅发现时 `auth_status` 常为 `"unknown"`，预检成功才为 `"ready"`）：

```json
{
  "ok": true,
  "from_cache": false,
  "available_ids": ["opencode"],
  "agents": [
    {
      "id": "opencode",
      "driver": "acp",
      "installed": true,
      "available": true,
      "probe_level": "session",
      "readiness": { "installed": true, "protocol_ready": true, "session_ready": true },
      "auth_status": "ready",
      "session_preflight": { "checked": true, "ready": true, "supported": true, "cwd": "/absolute/path/to/workspace" }
    }
  ]
}
```

2. **挂起审批与 Codex 降级**

```json
{
  "name": "acp_dispatch",
  "arguments": {
    "agent_id": "claude-agent-acp",
    "cwd": "/absolute/path/to/workspace",
    "prompt": "Run the unit tests and summarize failures.",
    "permission_mode": "on-request",
    "wait_ms": 25000
  }
}
```

ACP 挂起返回（顶层 `state: "waiting_permission"`、`snapshot_source: "local"`）与响应审批：

```json
{
  "ok": true,
  "task_id": "task_00000000-0000-4000-8000-000000000010",
  "turn_id": "turn_00000000-0000-4000-8000-000000000011",
  "state": "waiting_permission",
  "snapshot_source": "local",
  "phase": "waiting_permission",
  "pending_permissions": [
    {
      "request_id": "perm_1",
      "kind": "execute",
      "title": "Run npm test",
      "available_decisions": [
        { "option_id": "allow-once", "kind": "allow_once", "name": "Allow once" },
        { "option_id": "reject-once", "kind": "reject_once", "name": "Reject once" }
      ]
    }
  ]
}
```

```json
{
  "name": "acp_respond_permission",
  "arguments": {
    "task_id": "task_00000000-0000-4000-8000-000000000010",
    "request_id": "perm_1",
    "decision": "allow_once",
    "wait_ms": 25000
  }
}
```

Codex 传入 `permission_mode: "on-request"` 时不挂起，终态 `diagnostics` 附降级说明：

```json
{
  "ok": true,
  "task_id": "task_00000000-0000-4000-8000-000000000012",
  "state": "completed",
  "snapshot_source": "disk",
  "output_text": "All tests passed.",
  "diagnostics": {
    "phase": "execute",
    "prompt_delivered": true,
    "permission_mode_fallback": "codex exec runs non-interactively; downgraded on-request to workspace-write"
  }
}
```

3. **外部磁盘快照、等待超时与分页续读**

```json
{
  "name": "acp_inspect",
  "arguments": {
    "task_id": "task_00000000-0000-4000-8000-000000000010",
    "wait_ms": 500,
    "include_events": true,
    "after_cursor": 0,
    "result_cursor": "0",
    "max_chars": 32000
  }
}
```

非拥有者实例读到的磁盘快照（`pending_permissions: []` 不代表无需审批，需看 `task.state`）：

```json
{
  "ok": true,
  "timed_out": true,
  "task": {
    "task_id": "task_00000000-0000-4000-8000-000000000010",
    "state": "waiting_permission",
    "snapshot_source": "disk"
  },
  "pending_permissions": [],
  "events": { "events": [], "next_cursor": 0, "has_more": false },
  "result": { "final": false, "turn_id": "turn_00000000-0000-4000-8000-000000000011", "state": "waiting_permission", "output_text": "", "result_cursor": "0", "next_result_cursor": "0", "has_more": false }
}
```

4. **鉴权失败、断连送达不明与 `force_resume` 显式恢复**

建会话鉴权失败（确定未送达，`prompt_delivered: false`，`retry_safe: true`）：

```json
{
  "ok": true,
  "task_id": "task_00000000-0000-4000-8000-000000000013",
  "state": "failed",
  "error": { "code": "auth_required", "message": "Authentication required.", "retryable": false, "details": {} },
  "diagnostics": { "phase": "session_new", "method": "session/new", "prompt_delivered": false, "retry_safe": true }
}
```

写出 prompt 后断连（结果与送达均不明，`state: "unknown"`，**禁止自动重放**）：

```json
{
  "ok": true,
  "task_id": "task_00000000-0000-4000-8000-000000000014",
  "state": "unknown",
  "error": { "code": "agent_process_exited", "message": "Agent process exited before completing the turn.", "retryable": false, "details": {} },
  "diagnostics": { "phase": "execute", "method": "session/prompt", "exit_code": 23, "prompt_delivered": "unknown", "retry_safe": false }
}
```

检查目标 `cwd` 工作区改动确认安全后，显式恢复原外部会话：

```json
{
  "name": "acp_dispatch",
  "arguments": {
    "task_id": "task_00000000-0000-4000-8000-000000000014",
    "prompt": "Summarize current workspace edits without making additional changes.",
    "force_resume": true,
    "wait_ms": 25000
  }
}
```

### 常见失败与多实例排障表

| 现象 / 错误 | 根因 | 处理步骤（避免重复写入） |
| - | - | - |
| 仅发现 `available: true` 但派发失败 `auth_required` | 默认发现不做登录校验（`auth_status: "unknown"`） | 用外部 Agent 自己的 CLI 完成登录并单独验证后重派；必要时先用单目标 `session_preflight: true` 核验。 |
| `agent_not_available` | 未安装、探针失败或缓存过期 | 调用 `acp_discover_agents({ refresh: true })` 查看 `available_ids`、`installed`、`failure_phase` 与 `reason`，或改用 `command` + `args`。 |
| `config_invalid` | 可选 `config.json` 语法、profile 或 `settings` 超界 | 按 `details.errors[].path` 修正，或移除 `config.json` 回到零配置自动发现。 |
| `task_busy` | 本实例当前 turn 仍在执行 | 用 `acp_inspect({ task_id, wait_ms })` 等待终态或先 `acp_cancel`，勿重复续派。 |
| `task_owner_conflict`（`foreign_owner`） | 磁盘记录的 `owner` 指向另一个实例（该实例可能仍在运行，或已异常退出但尚未恢复） | 先只读 `acp_inspect` 并核验该 `owner` 对应进程（PID 与启动时间）是否仍存活：存活则回原拥有者实例执行审批/取消/续派；确认原实例已退出且目标工作区可控后，可通过 `acp_dispatch({ task_id, prompt, force_resume: true })` 触发锁内孤儿核验与恢复（或按流程重启实例触发启动恢复）；注意只读 `acp_inspect`、`acp_cancel`、`acp_respond_permission` 不会清理该残留 `owner`。 |
| `task_owner_conflict`（`lock_busy` / `stale_revision`） | 另一实例正在短暂恢复认领或已推进磁盘版本 | 稍后调用 `acp_inspect` 重读最新快照后再决策。 |
| `task_owner_unknown`（`identity_unknown`） | 缺少有效 `owner`、权限不足或受管子进程退出未确认 | 仅只读查看并人工离线核验进程与工作区，确认后再新建任务；`force_resume: true` 不会绕过。 |
| `snapshot_source: "disk"` 且 `task.state: "waiting_permission"`、`pending_permissions: []` | 挂起审批只存在拥有者进程内存中 | 不误判为无需审批；回到拥有者实例调用 `acp_inspect` 与 `acp_respond_permission`。 |
| `task_resume_confirmation_required` | 任务处于 `interrupted`、`unknown` 或 `forced_cancel: true` | 检查目标 `cwd` 的 `git status` / `git diff`；适合沿用上下文时传 `force_resume: true`，否则新建任务。 |
| 任务终态 `failed`（`stalled` / `timed_out`）或 `unknown` | 静默超时、整轮超时或写出后断连 | 读取 `diagnostics`（`phase`、`prompt_delivered`、`retry_safe`、`exit_code`、`stderr_summary`）并检查工作区；送达不明时严禁自动重放写入。 |
| `permission_request_not_found` | 请求已响应/已取消/任务终态，或目标为 Codex 驱动 | 重新 `acp_inspect` 确认 `pending_permissions`；Codex 不支持挂起审批，改用沙箱模式。 |
| 输出被截断（`truncated: true` / `has_more: true`） | 超过单次 `max_chars` 限制 | 核对 `result.turn_id` 后原样传入 `next_result_cursor` 作为 `acp_inspect.result_cursor` 续读直到 `has_more: false`。 |
