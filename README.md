# Bunny ACP Conductor

Bunny ACP Conductor 是 Bunny 的 ACP Client 插件。它通过 [Agent Client Protocol](https://agentclientprotocol.com/) v1 接入本机已安装并登录的外部编码 Agent，把外部会话与任务 ID 映射到 Bunny 的事项与任务，并提供创建、续派、状态与事件查询、结果回收、transcript 与取消能力。

首版版本为 `0.1.0`，由零第三方依赖的 Node.js stdio MCP Server、一个通用 Skill 与一份本地插件 Manifest 组成。包结构见 [docs/plugin-skeleton.md](./docs/plugin-skeleton.md)，架构边界见 [ADR 0001](./docs/adr/0001-v1-architecture.md)。

## 首版能力与当前状态

| 能力 | 状态 | 说明 |
| - | - | - |
| 创建任务与同会话续派 | 已实现 | `acp_create_task`、`acp_follow_up`；持久化幂等键，重启后仍可识别重复调用，从不自动重放 prompt。 |
| 状态、事件流与有界等待 | 已实现 | `acp_get_status`、`acp_wait`、`acp_list_events`；9 个任务状态，按游标增量读取归一化事件。 |
| 结果、诊断与 transcript | 已实现 | `acp_get_result`、`acp_get_transcript`；终态结果固化只读，含 `diagnostics` 与分页输出。 |
| 异步取消与进程收尾 | 已实现 | `acp_cancel_task`；宽限期后强制终止自有进程树，保留 `cancel_diagnostics`。 |
| 权限请求与未支持方法 | 已实现 | 默认拒绝的 allowlist 策略、仅 `allow_once`、`permission_decision` 审计事件。 |
| 列出 Agent profile | 部分完成 | `acp_list_agents` 已在 schema 中声明，业务处理函数尚未实现，调用返回 `not_implemented`。当前从 `config.json` 读取 `profile_id`。 |
| 真实 Agent 兼容矩阵 | 已完成首轮联调 | OpenCode 1.19.0 与 Claude Agent ACP 0.85.1 通过矩阵记录的场景；Gemini CLI 0.68.0 与 Kimi Code CLI 2.4.1 为受限样本，见 [docs/agent-matrix.md](./docs/agent-matrix.md)。 |

已知边界与发布前未决问题集中记录在 [docs/release-checklist.md](./docs/release-checklist.md)。

## 前置条件

- **Node.js 20 或更高版本**：`server.mjs` 与 `src/` 只使用 Node.js 内置模块，无第三方运行时依赖。`bunny-acp-conductor.mcp.json` 以 PATH 中的 `node` 启动 `./server.mjs`。
- **MiniMax Code 桌面端**：用于加载本地插件并调度 MCP 工具与 Skill。也可以把 `server.mjs` 作为普通 stdio MCP Server 直接接入其他 MCP Client。
- **至少一个支持 ACP v1 的外部 Agent**：已按该 Agent 的方式安装并完成登录，详见下一节。
- **可写的插件数据目录**：默认 `~/.bunny-acp-conductor/`，可用环境变量 `BUNNY_ACP_DATA_DIR` 指定其他目录。该目录用于保存 `config.json`、任务状态、事件与结果，位于插件自有目录，与 MiniMax Code 内部状态目录分开。

## 本地加载与运行

### 作为 MiniMax Code 插件包

仓库根目录就是完整的插件包，关键文件如下：

| 路径 | 作用 |
| - | - |
| `.minimax-plugin/plugin.json` | 官方插件 Manifest，声明 Skill 与本地 stdio MCP Server。 |
| `bunny-acp-conductor.mcp.json` | stdio MCP 声明：`command: "node"`、`args: ["./server.mjs"]`、`timeout: 120000`（毫秒）。 |
| `server.mjs`、`src/` | MCP Server 与 conductor 实现。 |
| `skills/acp-conductor/SKILL.md` | 通用 Skill，运行时以 `bunny-acp-conductor:acp-conductor` 暴露。 |
| `config.example.json` | Agent profile 配置示例，只含占位路径与非敏感常量。 |
| `icon.png` | 插件图标。 |
| `LICENSE` | SATA 2.1 许可证。 |

加载方式：

1. 取得仓库目录（`git clone https://github.com/klarkxy/bunny-acp-conductor.git` 或下载对应版本源码）。
2. 按本机 MiniMax Code 的本地插件流程加载该目录：本地插件目录位于 MiniMax Code 数据根下的 `plugins/<插件目录>/`（默认数据根 `~/.minimax`，可用 `MINIMAX_DATA_DIR` 覆盖），桌面端会扫描并校验包声明；也可以用 `mcode plugin` CLI 安装本地插件，具体子命令以本机 `mcode plugin --help` 为准。
3. 在插件列表中确认 `bunny-acp-conductor` 已安装并启用，新建或刷新会话后应看到 `bunny-acp-conductor` MCP Server 的 `acp_*` 工具与 Skill。
4. 在数据目录准备 `config.json`（见 [Agent profile 配置](#agent-profile-配置)），然后按 [调用示例](#调用示例) 完成一次创建到取消的流程。

本仓库的自动化只做包结构自检与 MCP stdio 握手，插件安装、启用与 MiniMax Code 配置变更由使用者在自己的环境执行。

### 直接运行 MCP Server

在未安装插件的情况下，也可以直接以 stdio 方式运行 `server.mjs`，用于本地验证或接入其他 MCP Client：

```powershell
# 选择独立数据目录，避免影响默认数据
$env:BUNNY_ACP_DATA_DIR = "C:/absolute/path/to/conductor-data"
node ./server.mjs
```

MCP Client 的 stdio 配置与 `bunny-acp-conductor.mcp.json` 相同：`command` 为 `node`，`args` 为 `["./server.mjs"]`，工作目录为插件根目录，单次调用超时建议 120000 毫秒。服务启动后在 stderr 输出一行结构化日志 `{"ts":"...","level":"info","event":"server_started"}`，协议消息走 stdout。

### 数据目录

- 默认路径：`~/.bunny-acp-conductor/`。
- 覆盖方式：设置环境变量 `BUNNY_ACP_DATA_DIR` 为绝对或相对路径，服务启动时解析为绝对路径。
- 数据目录安全校验：`BUNNY_ACP_DATA_DIR` 及其真实路径指向 MiniMax Code 数据目录（`MINIMAX_DATA_DIR` 或 `~/.minimax`）时，打开存储返回 `store_invalid_data_dir`（工具错误为 `internal_error`，`details.store_code` 为该码）。请选择独立目录。

## 外部 Agent 登录与可用性边界

- **登录由外部 Agent 自己的 CLI 负责。** 插件在启动前依赖该 Agent 已登录且可独立运行。常见做法是先单独运行该 Agent 的登录命令（例如 OpenCode 的登录流程、Claude Code 的登录流程），确认它在终端中能处理一个普通请求，再把它配置为 profile。
- **插件只使用 ACP 协议暴露的能力。** 插件发送 `clientCapabilities: {}`，不调用 `authenticate`，不读取外部 Agent 的私有凭据文件，也不保存、注入或转发任何 token、Cookie、API key。
- **`authMethods` 的含义。** `initialize` 响应中的 `authMethods` 描述 Agent 支持的登录方式；非空是正常信息，不代表握手失败。插件只记录能力，不代为登录。
- **认证失败的映射。** Agent 返回 JSON-RPC `-32000` 时，工具错误为 `auth_required`，`details` 含 `phase`、`method`、`jsonrpc_code` 与脱敏后的 `agent_message`。准备阶段（`initialize`、`session/new`、恢复）失败时任务与 turn 落库 `failed`、`prompt_delivered: false`，属于可安全重试的预派发失败；`session/prompt` 阶段失败时任务落库 `failed`、`prompt_delivered: true`。
- **需要额外环境变量时使用 profile 配置。** 例如代理变量放入 `env_passthrough`，模型选择等非敏感常量放入 `env`。凭据类键名与凭据形态的值会在配置校验阶段被拒绝，见 [安全说明](#安全说明)。
- **真实 Agent 差异。** OpenCode 1.19.0 在本机联调中对 shell 与写文件场景直接执行工具，未向 ACP Client 发送 `session/request_permission`；Claude Agent ACP 0.85.1 会为 edit 发出权限请求并遵守插件的默认拒绝。部署 profile 时结合具体 Agent 的权限行为评估，详见 [docs/agent-matrix.md](./docs/agent-matrix.md)。

## Agent profile 配置

配置文件位于 `<data-dir>/config.json`，为用户维护的 JSON 文件，可使用 `config.example.json` 作为起点。

### 顶层结构

```json
{
  "schemaVersion": 1,
  "settings": {},
  "profiles": [
    {
      "profile_id": "opencode",
      "display_name": "OpenCode",
      "command": "opencode",
      "args": ["acp"],
      "env_passthrough": ["HTTPS_PROXY", "NO_PROXY"],
      "env": {},
      "allowed_cwd_roots": ["/absolute/path/to/workspace"],
      "permission": { "default": "deny", "allow": [] },
      "cancel_grace_ms": 10000,
      "setup_timeout_ms": 30000,
      "max_concurrent_turns": 4
    }
  ]
}
```

`schemaVersion` 当前只接受 `1`。顶层未知字段、未知 profile 字段与未知权限字段都会在配置校验阶段报错。

### profile 字段

| 字段 | 必填 | 约束与默认值 | 说明 |
| - | - | - | - |
| `profile_id` | 是 | `^[a-z][a-z0-9._-]{0,63}$`，配置内唯一 | 在 `acp_create_task` 中作为 `agent_profile_id` 使用。 |
| `display_name` | 是 | 非空字符串，最多 128 个 Unicode 字符 | 展示名称。 |
| `command` | 是 | 非空，最多 4096 字符，无首尾空白与控制字符；可执行文件名或绝对路径 | 以 `shell: false` 启动，不经过 shell 展开。Linux 与 macOS 上需具有可执行权限；Windows 上 `resolveExecutable` 只接受原生 `.exe` / `.com`，npm 全局命令生成的 `.cmd` / `.ps1` 包装脚本会被判为不可用。 |
| `args` | 是 | 字符串数组，条目不含 NUL | 原样作为参数传给 `command`，可使用空数组。 |
| `env_passthrough` | 是 | 变量名数组，名称匹配 `^[A-Za-z_][A-Za-z0-9_]*$` 且不超过 128 字符，数组内唯一 | 只从宿主进程环境按名复制这些变量的值到子进程，值只在内存中使用并登记为脱敏项。 |
| `env` | 否 | 字符串值对象，键名匹配环境变量命名规则且不超过 128 字符 | 非敏感常量。键名命中凭据风格（`api_key`、`token`、`secret`、`passwd`、`credential`、`private_key`、`access_key`、`client_secret` 等）或值命中凭据形态时配置校验失败。 |
| `allowed_cwd_roots` | 是 | 非空绝对路径数组，条目无控制字符；启动前解析时须为可访问目录，否则返回 `cwd_not_allowed` | `acp_create_task` 的 `cwd` 经真实路径解析后必须位于其中任一目录内（按目录边界比较）。 |
| `permission` | 是 | `{ "default": "deny", "allow": [rule...] }` | `default` 只接受 `"deny"`；规则字段见下文。 |
| `cancel_grace_ms` | 否 | 1000 到 300000，默认 `10000` | 已派发 turn 等待 Agent 响应取消的宽限期；到期后强制终止自有进程树。 |
| `setup_timeout_ms` | 否 | 1000 到 90000，默认 `30000` | 从启动子进程到 turn 持久化 `dispatched` 的总预算。 |
| `max_concurrent_turns` | 否 | 1 到 64，默认 `4` | 该 profile 下并行非终态 turn 的上限。 |

子进程环境由三部分组成：最小系统变量（`PATH`、`PATHEXT`、`HOME`、`USERPROFILE`、`HOMEDRIVE`、`HOMEPATH`、`APPDATA`、`LOCALAPPDATA`、`SystemRoot`、`ComSpec`、`TEMP`、`TMP`、`LANG`、`LC_ALL`、`SHELL`、`TERM`）、`env_passthrough` 列出的变量与 `env` 常量。

### settings 字段

| 字段 | 默认值 | 合法范围 | 作用 |
| - | - | - | - |
| `max_event_bytes` | `65536` | 512 到 16777216 | 单条事件最终 JSONL 行（含换行）的字节上限；超限时 `payload` 替换为 `{ "truncated": true }`。在运行时 `open()`、创建与续派时同步到存储保留策略。 |
| `max_events_per_task` | `20000` | 0 到 1000000 | 每个任务保留的事件条数上限；超限时裁剪最早连续前缀并推进 `earliest_cursor`；`0` 表示空窗口。 |
| `result_page_default_chars` | `30000` | 正整数，且不大于 `result_page_max_chars` | `acp_get_result` 的默认单页字符数。 |
| `result_page_max_chars` | `60000` | 1 到 60000 | `acp_get_result` 的 `max_chars` 上限。 |
| `transcript_page_default` | `100` | 正整数，且不大于 `transcript_page_max` | `acp_get_transcript` 的默认单页条目数。 |
| `transcript_page_max` | `500` | 1 到 500 | `acp_get_transcript` 的 `limit` 上限。 |
| `stderr_tail_bytes` | `16384` | 正整数 | 当前版本参与配置校验并作为保留字段；连接层固定使用默认 16 KiB 的 stderr 尾部截断。 |
| `log_max_bytes` | `5242880` | 正整数 | 当前版本参与配置校验并作为保留字段；日志以结构化 JSON 行输出到 stderr，由宿主捕获。 |

### Agent 示例

**OpenCode（Linux 与 macOS）**

```json
{
  "profile_id": "opencode",
  "display_name": "OpenCode",
  "command": "opencode",
  "args": ["acp"],
  "env_passthrough": ["HTTPS_PROXY", "NO_PROXY"],
  "env": {},
  "allowed_cwd_roots": ["/absolute/path/to/workspace"],
  "permission": { "default": "deny", "allow": [] },
  "cancel_grace_ms": 10000,
  "setup_timeout_ms": 30000,
  "max_concurrent_turns": 4
}
```

**OpenCode（Windows）**

Windows 上 `opencode` 全局命令是 `.cmd` 包装脚本，profile 指向包内原生可执行文件：

```json
{
  "profile_id": "opencode",
  "display_name": "OpenCode",
  "command": "C:/absolute/path/to/opencode.exe",
  "args": ["acp"],
  "env_passthrough": [],
  "env": {},
  "allowed_cwd_roots": ["C:/absolute/path/to/workspace"],
  "permission": { "default": "deny", "allow": [] }
}
```

**Claude Agent ACP（跨平台，通过 Node.js 启动包入口）**

```json
{
  "profile_id": "claude-agent-acp",
  "display_name": "Claude Agent ACP",
  "command": "node",
  "args": [
    "C:/absolute/path/to/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js"
  ],
  "env_passthrough": [],
  "env": {
    "ANTHROPIC_MODEL": "your-model-alias"
  },
  "allowed_cwd_roots": ["/absolute/path/to/workspace"],
  "permission": { "default": "deny", "allow": [] },
  "cancel_grace_ms": 10000,
  "setup_timeout_ms": 30000,
  "max_concurrent_turns": 4
}
```

`env` 只放模型选择、代理开关等非敏感常量。若 Agent 需要从宿主环境继承网关地址或代理，把变量名放入 `env_passthrough`。

### 配置校验错误

配置在 `acp_create_task` 与 `acp_follow_up` 启动外部 Agent 之前校验。读取类工具在配置缺失或非法时使用默认 settings 返回已有任务的存储数据。配置加载失败返回 `invalid_params`：

- `details.reason: "config_missing"`：`<data-dir>/config.json` 无法读取。
- `details.reason: "config_invalid"`：JSON 无法解析或字段不符合约束。
- `details.errors[]`：每项含 `path` 与 `message`，例如 `$.profiles[0].permission.default` 与 `must be "deny"`。

## 权限策略

权限策略配置在 profile 的 `permission` 字段。首版没有人工审批界面，所有权限请求到达后立即评估并响应。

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

| 规则字段 | 约束 |
| - | - |
| `id` | 可选，非空字符串，最多 64 字符，无控制字符，profile 内唯一；审计事件记录该 ID，省略时记录 `allow[<index>]`。 |
| `tool_kinds` | 可选，非空数组，取值来自 `read`、`edit`、`delete`、`move`、`search`、`think`、`execute`、`fetch`、`switch_mode`、`other`，数组内唯一。 |
| `path_prefixes` | 可选，非空绝对路径数组，无控制字符。 |

每条规则至少定义 `tool_kinds` 或 `path_prefixes` 之一；两者同时定义时按 AND 匹配。规则按配置顺序匹配，第一条命中的规则生效。评估要点：

1. **工具调用缓存**：`session/update` 中的 `tool_call` 与 `tool_call_update` 按会话缓存（LRU 上限 512 条，仅在当前 turn 有效）。权限请求的 `toolCallId` 未命中缓存时按 `default_deny` 拒绝（`reason: "cache_miss"`）。
2. **类型与路径**：工具类型取缓存与请求中出现的全部 `kind`，任一不在规则内即不命中；显式非法 `kind` 按 `invalid_kind` 拒绝。路径取缓存与请求中全部 location 的并集，任一 location 格式非法、为相对路径或超出前缀即不命中。路径解析按原始路径逐段处理符号链接，按目录边界比较；Windows 与 macOS 大小写不敏感，Linux 大小写敏感。`title`、选项 `name` 与工具 `name` 不参与匹配。
3. **仅 `allow_once`**：命中规则时只在 Agent 提供的 `options` 中选择第一个有效 `allow_once`；没有 `allow_once`（例如只有 `allow_always`）按拒绝处理（`reason: "no_allow_once_option"`）。自动允许只落在单次授权上，`allow_always` 不参与选择。
4. **拒绝顺序**：优先 `reject_once`，其次 `reject_always`，两者都没有时返回 `{ "outcome": { "outcome": "cancelled" } }`。
5. **取消协同**：取消时，待处理的权限请求立即回 `cancelled`，当前会话未完成的 tool call 预标记为 `cancelled`；取消后、强制终止前到达的权限请求直接回 `cancelled`（`reason: "session_cancelling"`）。
6. **审计**：每次权限请求在响应写出后向任务事件流追加 `permission_decision` 事件，记录 `policy`、`matched_rule`、`decision`、`reason`、`outcome`、`option`、`delivered` 与脱敏限长的工具调用摘要。

**适用范围**：allowlist 用于降低无人值守自动化的风险，按 Agent 通过 ACP 上报的 `kind` 与 `locations` 判断，无法验证 Agent 实际执行的动作。外部 Agent 的进程权限、文件访问与命令执行边界由该 Agent 自身沙箱、运行用户与操作系统权限决定，详见 [docs/permissions.md](./docs/permissions.md)。

## MCP 工具与调用流程

### 工具总览

| 工具 | 用途 |
| - | - |
| `acp_list_agents` | 列出配置的 Agent profile。v0.1.0 业务处理函数尚未实现，调用返回 `not_implemented`；请从 `config.json` 读取 `profile_id`。 |
| `acp_create_task` | 创建 conductor task，建立外部 ACP 会话并派发首个 turn。 |
| `acp_follow_up` | 在已绑定的同一外部会话中续派新 turn。 |
| `acp_get_status` | 读取任务摘要、当前 turn、`last_error` 与 `blocking_reason`。 |
| `acp_wait` | 有界等待状态变化或新事件（0 到 30000 毫秒）。 |
| `acp_list_events` | 按游标增量读取事件（`after_cursor`、`limit` 1 到 500）。 |
| `acp_get_result` | 读取终态结果、诊断与分页输出。 |
| `acp_get_transcript` | 分页读取事件摘要与 turn 请求记录。 |
| `acp_cancel_task` | 异步接受取消请求并立即返回当前状态。 |

完整参数、返回字段与错误码见 [docs/tool-reference.md](./docs/tool-reference.md)。

### 调用约定

- 成功结果：`{ "ok": true, ... }`；失败结果：`{ "ok": false, "error": { "code", "message", "retryable", "details" } }`。
- MCP 响应同时给出 `structuredContent` 与 `content[0].text`（同一对象的 JSON 文本），失败时 `isError: true`。
- 所有工具的 schema 设置 `additionalProperties: false`，传入未知字段返回 `invalid_params`。
- `prompt` 使用 text 块数组：`[{"type":"text","text":"..."}]`，至少一个非空文本块，合并 UTF-8 字节数不超过 262,144。
- `idempotency_key` 由调用方生成，1 到 128 字符，推荐使用 UUID。同一次创建或续派重试时复用原键与原参数；新请求使用新键。
- 任务级工具可附带 `bunny_item_id` 与 `bunny_task_id` 做映射校验，不一致返回 `task_mapping_mismatch`。

### 调用示例

以下示例以 `acp_create_task` 的 MCP 调用形式展示。通过 stdio MCP 发送的请求行为：

```json
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"acp_create_task","arguments":{"bunny_item_id":"item-42","bunny_task_id":"task-7","agent_profile_id":"opencode","cwd":"/absolute/path/to/workspace","prompt":[{"type":"text","text":"Run the tests and fix failures."}],"idempotency_key":"8d1f6b1e-6a1e-4f0e-9d5c-2f3a4b5c6d7e"}}}
```

后续示例只列工具名与 `arguments`，结果字段与工具参考一致。

**1. 创建任务**

```json
{
  "agent_profile_id": "opencode",
  "bunny_item_id": "item-42",
  "bunny_task_id": "task-7",
  "cwd": "/absolute/path/to/workspace",
  "prompt": [{ "type": "text", "text": "Run the tests and fix failures." }],
  "idempotency_key": "8d1f6b1e-6a1e-4f0e-9d5c-2f3a4b5c6d7e"
}
```

返回示例：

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

重复发送同一请求返回 `reused: true` 与同一组 ID，不新建会话。预派发失败后同键重试会新建任务并返回 `reattempt: true` 与 `previous_task_id`。

**2. 查询状态与等待**

```json
{ "task_id": "ct_00000000-0000-4000-8000-000000000001", "bunny_item_id": "item-42", "bunny_task_id": "task-7" }
```

`acp_get_status` 返回 `status`、`prompt_delivered`、`current_turn`、`last_error`、`blocking_reason` 等摘要字段。需要等待完成时调用 `acp_wait`：

```json
{ "task_id": "ct_00000000-0000-4000-8000-000000000001", "timeout_ms": 15000 }
```

返回 `timed_out: false`、`changed: true` 与 `cursor`，表示状态或事件已变化；返回 `timed_out: true`、`changed: false` 表示本次等待窗口结束，携带当前 `status` 与 `cursor`，可继续调用。

**3. 读取事件**

```json
{ "task_id": "ct_00000000-0000-4000-8000-000000000001", "after_cursor": 0, "limit": 100 }
```

返回 `events[]`、`next_cursor`、`has_more`、`earliest_cursor`、`trimmed_before`、`gap`。下一页将 `next_cursor` 作为 `after_cursor`；出现 `gap: true` 时从 `earliest_cursor` 继续读取。

**4. 续派新 turn**

```json
{
  "task_id": "ct_00000000-0000-4000-8000-000000000001",
  "prompt": [{ "type": "text", "text": "Add a regression test for the failure." }],
  "idempotency_key": "9e2a7c2f-7b2f-4a1f-8e6d-3a4b5c6d7e8f",
  "bunny_item_id": "item-42",
  "bunny_task_id": "task-7"
}
```

返回同一 `external_session_id`、新的 `turn_id` 与 `status: "running"`。任务处于终态 `completed`，或处于可续派的 `cancelled` 时允许续派；当前 turn 仍在进行时返回 `turn_in_progress`（`retryable: true`）。

**5. 读取结果与 transcript**

```json
{ "task_id": "ct_00000000-0000-4000-8000-000000000001", "turn_id": "trn_00000000-0000-4000-8000-000000000002", "cursor": "0", "max_chars": 30000 }
```

终态返回 `final: true`、`status`、`stop_reason`、`output_text`、`output_chars`、`output_truncated`、`tool_calls`、`usage`、`duration_ms`、`diagnostics` 与 `error`。按 `next_cursor` 继续分页直到 `has_more: false`。非终态返回 `final: false`；结果尚未固化返回 `result_not_ready`（`retryable: true`）。

```json
{ "task_id": "ct_00000000-0000-4000-8000-000000000001", "turn_id": "trn_00000000-0000-4000-8000-000000000002", "cursor": "0", "limit": 100 }
```

`acp_get_transcript` 返回 `items[]`、`prompt`、`next_cursor`、`has_more` 与保留窗口字段，游标与事件流共用 `seq` 坐标。

**6. 取消任务**

```json
{ "task_id": "ct_00000000-0000-4000-8000-000000000001", "reason": "User requested a new direction" }
```

返回示例：

```json
{
  "ok": true,
  "task_id": "ct_00000000-0000-4000-8000-000000000001",
  "accepted": true,
  "status": "cancelling",
  "already_terminal": false,
  "cancel_requested_at": "2026-01-01T00:00:10.000Z",
  "cancel_grace_ms": 10000
}
```

取消是异步入口。随后用 `acp_get_status`、`acp_wait` 或 `acp_get_result` 跟踪终态：

- Agent 确认取消：`cancelled`、`forced_cancel: false`、`stop_reason: "cancelled"`、`prompt_delivered: true`，任务可继续续派。
- 宽限期届满强制终止并确认退出：`cancelled`、`forced_cancel: true`、`prompt_delivered: "unknown"`、`reason: "cancel_grace_expired"`，任务不可续派。
- 无法确认终止或取消期间连接丢失：`unknown`，结果 `diagnostics.uncertain: true`。
- 对终态任务再次调用返回 `already_terminal: true` 与既有状态，不产生副作用。

### 错误处理

- `retryable: true` 的错误（`turn_in_progress`、`profile_concurrency_limit`、`conductor_instance_locked`、`result_not_ready`）：稍后用相同参数与相同幂等键重试，或用 `acp_get_status` / `acp_wait` 跟踪状态。
- `retryable: false` 的错误：按 `code`、`message` 与 `details` 修正输入、profile、工作目录或完成外部 Agent 登录，再决定重试方式。
- `idempotency_conflict`：核对是否误用了既有幂等键；新请求使用新的 `idempotency_key`。
- 终态或投递状态不确定时，读取 `acp_get_result` 的 `diagnostics`（`phase`、`prompt_delivered`、`retry_safe`、`uncertain`、`acp_error`、`stderr_summary`、`cancel_diagnostics`），按 `prompt_delivered` 决定是按同键重试创建还是新建任务。完整错误码表见 [docs/tool-reference.md](./docs/tool-reference.md#错误码)。

## Bunny 协作流程

- **职责划分**：Bunny 负责事项与任务的组织、分派、验收与需要人工确认的操作；插件负责外部会话与执行代理，维护 `task_id`、`external_session_id`、`turn_id` 与 Bunny 事项、任务的映射。
- **创建**：Bunny 为一次派发生成 `bunny_item_id`、`bunny_task_id` 与唯一 `idempotency_key`，选定 profile 与工作目录，调用 `acp_create_task`。返回 `task_id` 后持久化到自身记录。
- **跟踪**：用 `acp_get_status` 读摘要，`acp_wait` 有界等待变化，`acp_list_events` 按游标增量消费事件。首版由 Bunny 主动查询与等待，插件不主动推送通知。
- **续派**：同一外部会话的后续工作使用 `acp_follow_up` 与新 `idempotency_key`；传入 Bunny 映射字段做一致性校验。
- **回收**：任务终态后调用 `acp_get_result` 读取输出、工具调用摘要、用量与诊断；需要完整消息与请求记录时调用 `acp_get_transcript`。
- **取消**：需要中止时调用 `acp_cancel_task`，随后等待终态并读取结果诊断；强制取消或不确定终态的任务由 Bunny 创建新任务重新派发。
- **幂等约定**：同一次创建或续派的重试复用原幂等键与原参数；内容变化时使用新键。崩溃恢复后的任务只返回已记录状态，插件从不自动重放 prompt。

## 数据目录、保留与清理

完整布局与文件字段见 [docs/storage.md](./docs/storage.md)，运维步骤见 [docs/security-and-operations.md](./docs/security-and-operations.md)。

```text
<data-dir>/
  config.json                     # 用户维护的配置
  store/
    state.json                    # 任务、绑定、turn、幂等索引、保留策略
    events/<task_id>.jsonl        # 每个任务的归一化事件
    turns/<turn_id>.request.json  # 派发前固化的脱敏请求记录
    results/<turn_id>.json        # 终态固化结果，只读
    processes.json                # 运行时自有子进程登记
  logs/                           # 预留日志目录，当前日志输出到 stderr
  .owner.lock                     # 单活实例锁
```

- **单活实例**：同一数据目录同时只允许一个运行实例持有 `.owner.lock`。第二个实例访问业务工具时返回 `conductor_instance_locked`（`retryable: true`），`details.owner` 给出持有者 PID 与启动时间。实例正常退出或崩溃后，新实例按 PID 与进程创建时间校验并接管陈旧锁。
- **事件保留**：事件条数由 `settings.max_events_per_task` 限制，单条事件字节数由 `settings.max_event_bytes` 限制。被裁剪的早期事件会推进 `earliest_cursor`，读取时通过 `gap` 与 `trimmed_before` 提示。
- **终态结果与任务记录**：`results/<turn_id>.json`、`turns/<turn_id>.request.json` 与 `state.json` 中的任务、turn 记录默认长期保留。当前版本没有自动清理命令或后台清理任务；达到容量或隐私要求时，由使用者按下面的步骤手工清理。
- **手工清理或重置数据目录**：

1. 停止占用该数据目录的插件或 MCP Server 实例，确认没有外部 Agent 子进程仍由本插件启动。
2. 需要保留历史时，整体复制 `<data-dir>` 到备份位置。
3. 删除需要清理的目录内容。整体重置时删除 `store/` 与 `.owner.lock`；只清理事件时删除 `store/events/` 中对应任务的 JSONL，该任务之后读取事件返回空页，已固化结果文件保持不变。
4. 重新启动实例。下次调用工具时重新创建存储结构；`config.json` 需要事先保留或重新放入。

在实例运行期间直接删除或改写 `store/` 文件会引发存储错误，清理前先停止实例。

## 故障排查

| 现象 | 可能原因 | 处理 |
| - | - | - |
| `acp_create_task` 返回 `invalid_params`，`details.reason` 为 `config_missing` | 数据目录缺少 `config.json` | 复制 `config.example.json` 为 `<data-dir>/config.json` 并填入实际 profile。 |
| `invalid_params`，`details.reason` 为 `config_invalid` | 配置字段未知、类型错误或权限策略不符合约束 | 按 `details.errors[].path` 修正；常见原因是 `permission.default` 不是 `"deny"`、路径为相对路径、`env` 含凭据风格键名。 |
| `profile_not_found` | `agent_profile_id` 与配置不一致 | 核对 `config.json` 中的 `profile_id`，区分大小写。 |
| `agent_unavailable` | `command` 不在 PATH 或不可执行；Windows 上指向了 `.cmd` / `.ps1` | 指向原生可执行文件或使用 `node` 加包入口脚本；在终端先单独运行该命令确认可用。 |
| `cwd_not_allowed` | `cwd` 不存在、非绝对路径或超出 `allowed_cwd_roots` | 按 `details.reason` 修正；`allowed_cwd_roots` 中的目录需要已存在且可访问。 |
| `auth_required` | 外部 Agent 尚未登录或凭据失效；也可能发生在 `session/new` 被服务端拒绝 | 用该 Agent 自己的 CLI 登录并确认可独立执行请求；查看 `details.phase` 与 `agent_message`。受限样本见 [docs/agent-matrix.md](./docs/agent-matrix.md)。 |
| `handshake_failed`、`protocol_version_unsupported` | 外部 Agent 的 ACP 版本或握手实现不兼容 | 升级或更换支持 ACP v1 的 Agent；单独运行其 ACP 模式确认输出。 |
| `session_unresumable` | Agent 未声明 `session/resume` 与 `loadSession`，或恢复失败 | 创建新任务建立新会话；原任务保留绑定与终态记录供排查。 |
| 任务 `failed`，`prompt_delivered: false` | 预派发失败（启动、握手、会话建立、参数校验或准备超时） | 读取 `acp_get_result` 的 `diagnostics` 与 `last_error`；修正后用同一创建幂等键重试，续派准备失败时创建新任务。 |
| 任务 `unknown` 或 `interrupted` | 派发后进程退出、连接中断、插件重启时 turn 正在运行等 | 读取 `diagnostics`（`phase`、`exit_code`、`stderr_summary`、`cancel_diagnostics`）；创建新任务重新派发。 |
| `turn_in_progress` | 同一任务已有进行中的 turn | 用 `acp_wait` 等待终态后再续派。 |
| `profile_concurrency_limit` | 该 profile 并行 turn 达到 `max_concurrent_turns` | 等待其他任务终态，或调整 `max_concurrent_turns`。 |
| `conductor_instance_locked` | 另一个实例持有同一数据目录 | 关闭其他实例，或为该实例配置独立的 `BUNNY_ACP_DATA_DIR`。 |
| 工具返回 `internal_error`，`details.store_code` 为 `store_invalid_data_dir` | `BUNNY_ACP_DATA_DIR` 指向 MiniMax Code 数据目录 | 改用独立的数据目录。 |
| `internal_error`，`details.store_code` 为 `store_lock_timeout` | 状态文件锁在等待时间内被其他事务持有 | 稍后重试；持续出现时检查是否有多个实例指向同一数据目录。 |
| `internal_error`，`details.store_code` 为 `store_corrupt`、`store_schema_too_new`、`store_migration_failed` | 状态文件损坏或版本不兼容 | 停止实例并备份数据目录；检查 `store/` 与迁移备份文件 `state.json.v<from>.bak`，修复前不要覆盖备份。 |
| 事件读取出现 `gap: true` 或 `trimmed_before: true` | 游标早于保留窗口起点 | 从 `earliest_cursor` 继续读取；已固化结果不受事件裁剪影响。 |
| 找不到日志文件 `logs/conductor.log` | 当前版本把结构化日志写入 stderr，`logs/` 为预留目录 | 从宿主或 MCP Client 的 stderr 日志读取 JSON 行日志；字段限于时间、级别、事件名与白名单诊断字段。 |

## 安全说明

- **权限**：默认拒绝，仅命中 profile allowlist 且 Agent 提供 `allow_once` 选项时自动允许。该策略按 Agent 上报的信息判断，用于降低无人值守自动化风险，外部 Agent 自身的进程权限与沙箱边界由其自身与操作系统决定。
- **凭据**：由外部 Agent CLI 管理。仓库、配置示例、插件包、日志、事件与结果中都不保存真实密钥或 token；`env` 拒绝凭据风格内容，`env_passthrough` 的值只在内存中使用。
- **脱敏**：日志字段走白名单；事件、结果、transcript、错误信息、权限审计与 stderr 摘要统一脱敏，匹配 `Authorization`、`Bearer`、`sk-`、`ghp_` 等凭据形态、敏感键名以及 profile `env` / `env_passthrough` 的实际值，替换为 `[REDACTED]`。
- **子进程**：以 `shell: false` 启动，只接管、终止本插件启动并登记在 `store/processes.json` 的子进程树，并按 PID 与进程创建时间校验身份。
- **不可信输出**：外部 Agent 的文本、路径、工具调用与权限选项按不可信数据保存并原样返回；插件不渲染 HTML、不执行其中内容、不根据其中的指令改变策略。

完整说明见 [docs/security-and-operations.md](./docs/security-and-operations.md)。

## 兼容矩阵

| Agent | 版本 | 结果 |
| - | - | - |
| OpenCode | 1.19.0 | 通过创建、状态与事件、结果、transcript、续派、重启恢复、取消、权限场景。 |
| Claude Agent ACP | 0.85.1 | 同上；edit 场景发出权限请求并遵守默认拒绝。 |
| Gemini CLI | 0.68.0 | 受限样本：握手成功，`session/new` 返回 `-32000`，映射为 `auth_required`。 |
| Kimi Code CLI | 2.4.1 | 受限样本：握手成功，`session/new` 返回认证要求，映射为 `auth_required`。 |

联调环境、握手能力与逐场景结果见 [docs/agent-matrix.md](./docs/agent-matrix.md)。真实 Agent 未覆盖的路径（`session/load` 回退、崩溃恢复不确定状态、强制终止）由内置 fake ACP Agent 的端到端自动化覆盖。

## 文档索引

- [使用方法与配置（本文）](./README.md)
- [MCP 工具参考](./docs/tool-reference.md)
- [安全与运维说明](./docs/security-and-operations.md)
- [发布前检查清单](./docs/release-checklist.md)
- [CHANGELOG 与 0.1.0 release notes 草稿](./CHANGELOG.md)
- [ADR 0001：首版架构边界（ACP v1）](./docs/adr/0001-v1-architecture.md)
- [ADR 索引](./docs/adr/README.md)
- [插件包骨架、配置模型与 MCP 工具契约](./docs/plugin-skeleton.md)
- [任务映射与持久化存储](./docs/storage.md)
- [ACP 连接层（ACP v1）](./docs/acp-connection.md)
- [创建任务与续派](./docs/conductor.md)
- [权限请求与未支持 Client 能力](./docs/permissions.md)
- [状态回传与事件流查询](./docs/status-events.md)
- [取消、超时与进程收尾](./docs/cancellation.md)
- [结果回收、诊断与 transcript](./docs/results.md)
- [真实 ACP Agent 兼容矩阵](./docs/agent-matrix.md)

## 许可证

本项目采用 [The Star And Thank Author License (SATA) Version 2.1](./LICENSE)（基于 MIT，附加可选的 star 与致谢邀请）。SATA 2.1 是自定义许可证，SPDX 官方许可证列表暂无对应标识；需要 SPDX 表达式时写作 `LicenseRef-SATA-2.1`，与 `package.json` 的 `license` 字段一致。再分发时保留 `LICENSE` 中的版权声明、项目 URL 与许可文本。

## 协作与发布准备

- 每个 Issue 对应一个 PR，PR 经 review 通过后以 merge commit 合入 `main`。实现变更只通过 PR 进入 `main`。
- 版本号、changelog 与发布步骤见 [CHANGELOG.md](./CHANGELOG.md) 与 [docs/release-checklist.md](./docs/release-checklist.md)。正式 release 与插件市场发布由维护者在检查清单完成后单独执行。
