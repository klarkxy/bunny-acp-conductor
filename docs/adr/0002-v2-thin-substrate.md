# ADR 0002：v2 薄协议底座、自动发现与动态放权架构

- 状态：Accepted
- 日期：2026-12-19
- 对应 Issue：[#24 制定 ADR 0002 v2 薄协议底座、自动发现与动态放权架构规范](https://github.com/klarkxy/bunny-acp-conductor/issues/24)
- 父 Epic：[#23 转向薄协议底座、本机 CLI 自发现、非标适配与动态放权给 Bunny 的 v2 架构](https://github.com/klarkxy/bunny-acp-conductor/issues/23)
- 修订关系：本文部分取代 [ADR 0001：首版架构边界（ACP v1）](./0001-v1-architecture.md)。第 1 节列出被废止或修订的条款；ADR 0001 中未被修订的插件包形态、Node.js `>=20` 与零第三方依赖、默认数据目录（`~/.bunny-acp-conductor/`，可用 `BUNNY_ACP_DATA_DIR` 覆盖）、ACP v1 协议基线与 `clientCapabilities: {}`、MCP 声明 `timeout: 120000` 等约束继续有效。
- 适用范围：v2 子 Issue #25–#31 的实现与验收以本文为唯一架构契约；与 ADR 0001 冲突时以本文为准。本文已与 #26、#27、#28、#29、#30 的接口字段、错误码、默认值与生命周期约定对齐。

## 1. 修订范围（相对于 ADR 0001 的变更清单）

下表列出 v1 约束与 v2 契约的对应关系。除明确列为“继续有效”的条款外，表内被废止的 v1 约束不再作为 v2 实现依据。

| 主题 | ADR 0001 v1 约束（废止） | ADR 0002 v2 契约 |
| - | - | - |
| 配置与 Agent 接入 | 必须预先手写 `<data-dir>/config.json` 的静态 `profiles`；缺失返回 `config_missing`；`profile_id` 必填才能派发；不能按命令名动态启动 | `config.json` 变为**可选覆盖文件**。缺失是正常开箱状态，不返回 `config_missing`；仅当文件存在但 JSON 语法或 schema 非法时返回 `config_invalid`。运行时完全依赖内置探针表的本机自动探测、`<data-dir>/discovery-cache.json` 缓存与调用时动态参数；`config.json` 用于覆盖内置探针的 command/args/env/driver、默认设置或非敏感环境常量，不承载任何必填字段。派发可通过 `agent_id` 引用已发现 CLI，或直接传 `command`/`args`/`driver` 现场启动 |
| 工作目录授权 | `allowed_cwd_roots` 必填白名单，所有 `cwd` 必须位于其内 | 废弃静态 `allowed_cwd_roots` 必填拦截。信任 Bunny 按任务传入的 `cwd`；校验其为非空字符串、解析真实路径后存在、为目录且可访问，否则返回 `invalid_cwd`。派发省略 `cwd` 时新建任务取插件进程当前工作目录，续派沿用任务已存 `cwd`。存量配置若显式保留非空 `allowed_cwd_roots`，仅作为可选的兼容校验，不是 v2 授权前提 |
| 权限模型 | `permission.default = "deny"` 静态 fail-closed allowlist，只自动选择 `allow_once`，无上浮审批通道 | 改为任务级 `permission_mode`，合法值固定为 `readonly`、`workspace-write`、`full-auto`、`on-request`，默认 `workspace-write`。`on-request` 仅自动放行 `cwd` 内部只读与 `cwd` 内部 `edit`，越界读写、删除/移动、`execute`、`fetch`/`other` 与缺失 `locations` 的文件变更一律挂起在内存 `Map`，通过 `acp_inspect` 暴露 `pending_permissions`，由 Bunny 调用 `acp_respond_permission` 下发 `allow_once`、`allow_always`、`reject_once`、`reject_always` 或 `cancel`。完整判定表与选项回退规则见第 3.2 节 |
| 存储层 | 约 101 KB 重型手写存储：全量 `state.json` 快照、每任务逐字流式 chunk JSONL 日志与裁剪压缩、`CreateIdempotencyIndex` 与幂等 `bindings` 账本、`.owner.lock` 排他心跳锁 | 明确宿主 Bunny 全局唯一单实例，且外部 CLI 自身已在本地持久化完整会话上下文。运行中的子进程句柄、driver 会话、流式事件缓冲与挂起权限全部仅驻留内存 `Map`，流式输出期间零磁盘写入；磁盘仅保留每任务一个轻量 JSON `<data-dir>/tasks/<task_id>.json`、`discovery-cache.json`、可选 `config.json` 与插件自身 stderr 日志。彻底移除 `state.json`、`events/`、`turns/`、`results/`、幂等 `bindings` 账本与 `.owner.lock`。运行期 `active_child` PID 仅用于宿主异常崩溃重启时兜底清理孤儿 CLI 子进程并将未完成记录标为 `interrupted` |
| 子进程生命周期 | 同一 task 的多个 turn 复用同一子进程与连接 | 每轮 turn 独立拉起子进程，turn 进入终态后关闭并回收该轮子进程与连接，`active_child` 立即置为 `null`；续派以任务记录中的 `external_session_id` 通过驱动恢复（ACP `session/load`、Codex `resume <thread_id>`），不存在跨 turn 存活的活跃子进程 |
| 脱敏边界 | `collectSecrets` / `collectProfileSecrets` 把 `profile.env` 所有值加入替换词表，并在事件归一化与 `assembleTurnResult()` 中对 `output_text`、代码片段、工具输出执行全局替换 | 废弃对 `output_text`、代码片段、transcript 消息正文、工具结果与 `profile.env` 非敏感常量的文本替换。脱敏严格限制在插件自身 stderr 结构化日志、子进程 `stderr_summary` 与插件生成的错误诊断摘要内；`redactText()` 只作用于这些位置。见第 6 节 |
| 执行环境与动态参数 | `MINIMAL_SYSTEM_ENV_KEYS` 白名单剥离宿主开发环境；调用参数不能按任务覆盖模型或模式 | 子进程默认继承宿主环境变量字符串值，仅剔除键名匹配 `/^(BUNNY_ACP_|MINIMAX_|NODE_TEST_)/i` 的插件内部控制变量；可选 `config.json`/profile `env` 常量随后覆盖合并且不得为敏感凭据。`acp_dispatch` 开放可选 `model`、`mode`、`mcp_servers`；`AcpDriver` 通过 `session/set_config_option` 传递 `model`、通过 `session/set_mode` 设置 `mode`，方法不支持时记非致命诊断并继续 |
| 工具面与外键绑定 | 9 个细碎工具：`acp_list_agents`、`acp_create_task`、`acp_follow_up`、`acp_get_status`、`acp_wait`、`acp_list_events`、`acp_get_result`、`acp_get_transcript`、`acp_cancel_task`、`acp_health`；创建强制 `bunny_item_id`、`bunny_task_id`、`idempotency_key`；无 `wait_ms`；`interrupted`/`forced_cancel` 后永久禁止续派 | 收敛为 5 个 v2 核心工具：`acp_discover_agents`、`acp_dispatch`、`acp_inspect`、`acp_respond_permission`、`acp_cancel`。业务外键降级为可选 `metadata`（`bunny_item_id`、`bunny_task_id`、`idempotency_key` 均可省略；任务文件只固定保存 `bunny_item_id` 与 `bunny_task_id` 两个可空键，`idempotency_key` 仅用于单次进程生命周期内的内存轻量幂等命中，不落盘为固定字段、不建立持久化账本）。`acp_dispatch` 统一承接新建与续派，内置可选同步等待 `wait_ms`（默认 `25000`，范围 `0..90000`）直出短任务终态结果。`interrupted`、`unknown` 或曾发生 `forced_cancel` 的任务允许 Bunny 显式传 `force_resume: true` 复用原 `external_session_id` 自主恢复 |

### 1.1 继续有效的 ADR 0001 约束

- 插件仍是本地 MiniMax Code 插件（ID `bunny-acp-conductor`），由 stdio MCP 工具面与通用 Skill 组成；不新增 Mini App、Hook、Extension、子 Agent 或远程 MCP。
- 运行时保持 Node.js `>=20`、零第三方依赖；`package.json` 的 `engines.node` 与依赖面在 v2 各 PR 中保持不变。
- 标准 ACP 接入仍只支持 ACP v1（`protocolVersion: 1`），返回非 1 版本时关闭连接并报 `protocol_version_unsupported`；不发送 ACP v2 参数。
- `clientCapabilities` 仍固定发送 `{}`；对未声明的 Agent→Client 请求（`fs/*`、`terminal/*`、`elicitation/create` 等）返回 `-32601`。
- 插件不读写 Bunny 的 `context.md`、`meta.json`，不读取外部 Agent 私有任务/会话文件；凭据由外部 CLI 自行管理，不进入包体、配置文件、任务记录或日志。
- 包体规则（ASCII 相对路径、UTF-8 无 BOM、无符号链接/硬链接/安装脚本/平台二进制、无真实用户路径或密钥）与 `scripts/validate-package.mjs` 校验继续有效。

## 2. 跨平台可执行解析与本机 CLI 自动发现契约

### 2.1 内置探针表（`BUILTIN_AGENT_SPECS`）

`acp_discover_agents` 与运行时按 `agent_id` 解析 CLI 时共用以下内置探针表，字段固定为 `id`、`name`、`driver`、`command`、`args`：

| `id` | `name` | `driver` | `command` | `args` | 探测方式 |
| - | - | - | - | - | - |
| `opencode` | `OpenCode` | `acp` | `opencode` | `["acp"]` | 使用解析出的启动入口执行 ACP v1 `initialize` 握手 |
| `claude-agent-acp` | `Claude Agent ACP` | `acp` | `claude-agent-acp` | `[]` | 使用解析出的启动入口执行 ACP v1 `initialize` 握手 |
| `gemini` | `Gemini CLI` | `acp` | `gemini` | `["--acp"]` | 使用解析出的启动入口执行 ACP v1 `initialize` 握手 |
| `kimi` | `Kimi CLI` | `acp` | `kimi` | `["acp"]` | 使用解析出的启动入口执行 ACP v1 `initialize` 握手 |
| `codex` | `Codex CLI` | `codex` | `codex` | `[]` | 探测时在 spec `args` 后追加 `--version`，实际执行 `codex --version` |

说明：`codex` 内置 spec 的 `args` 固定为 `[]`，`--version` 仅由版本探测追加，不写入 `BUILTIN_AGENT_SPECS`。

探测规则：

- `discoverAgents({ dataDir, configPath, refresh = false, customAgent = null, env = process.env, platform = process.platform, probeTimeoutMs = 8000, cacheTtlMs = 600_000 })` 为统一探测入口；`probeTimeoutMs` 默认 `8000` ms，`cacheTtlMs` 默认 `600000` ms。
- 每个候选项先经 2.2 节可执行解析器定位入口。未找到可执行文件时记录 `installed: false`、`available: false`、`reason: "executable_not_found"`，不中断整批扫描、不抛出整批错误。
- `driver: "acp"` 的探针使用与正式连接一致的 `initialize` 请求（`protocolVersion: 1`、`clientCapabilities: {}`、`clientInfo` 为插件名与包版本），在 `probeTimeoutMs`（默认 `8000` ms）内解析响应：成功时记录 `protocol_version`、`agent_info`（名称与版本）、`capabilities`（至少含 `loadSession`、`promptCapabilities`、`mcpCapabilities`）与 `auth_methods`，标记 `available: true`；握手超时、失败或非零退出记录 `installed: true`、`available: false`、`reason: "probe_failed"` 与限长脱敏的 `error_message`。探针子进程无论成败都在 `finally` 中关闭 stdin 并调用 `src/acp/process-kill.mjs` 清理整个进程树。
- `driver: "codex"` 的探针执行 `codex --version`（超时同上），从 stdout 首行提取版本字符串（如 `codex-cli 0.172.0`），标记 `available: true`，并使用固定归一化能力快照：`capabilities = { loadSession: true, promptCapabilities: { image: false, embeddedContext: false }, supportsResume: true }`。
- 认证状态字段 `auth_status` 取值固定为 `ready`、`auth_required`、`unknown`：ACP 握手成功但未获得权威登录状态时记 `unknown`（不虚报已登录）；探针明确收到认证要求时记 `auth_required`；能够确认可用时记 `ready`。Codex 版本探针不验证登录态，固定记 `unknown`。实际派发遇到鉴权失败以任务诊断 `auth_required` 返回。

### 2.2 跨平台可执行解析与安全启动

统一解析函数契约：`resolveCommandLaunch({ command, args = [], env = process.env, cwd = process.cwd(), platform = process.platform })`，返回 `{ spawnCommand, spawnArgs, spawnOptions, resolvedPath, shimType }`，其中 `shimType` 固定为 `native`、`npm-node-shim`、`cmd-wrapper` 或 `ps1-wrapper`。

- **输入安全校验**：`command` 必须为非空字符串且不得包含空字节 `\0`、回车 `\r` 或换行 `\n`；`args` 每项必须为字符串且不含空字节；违反时抛出带稳定错误码 `invalid_command` 的错误。当 `command` 等于 `process.execPath` 或指向真实存在的 `.js`/`.mjs`/`.cjs` 脚本时按真实路径直接解析。
- **POSIX（Linux/macOS）**：`command` 含路径分隔符 `/` 时按相对 `cwd` 或绝对路径解析，校验文件存在、非常规目录且具备可执行权限（`X_OK`）；不含分隔符时按 `env.PATH` 分隔符顺序查找首个满足 `X_OK` 的文件。未找到抛出 `executable_not_found`。以 `spawnCommand: resolvedPath`、`spawnArgs: [...args]`、`spawnOptions: {}` 直接启动，`shell: false`，`shimType: "native"`。
- **Windows 搜索**：`command` 含 `\` 或 `/` 时按指定路径定位；仅命令名时按 `PATH`（或 `Path`）以 `;` 分割查找，忽略空项与首尾引号，**不**隐式把当前工作目录置于 `PATH` 之前。扩展名不区分大小写：读取 `PATHEXT`，缺失时默认 `[".exe", ".com", ".cmd", ".bat"]`；命令已显式带受支持扩展名（含 `.ps1`）时直接匹配该文件；不带扩展名时同目录优先 `.exe`/`.com`，其次 `.cmd`/`.bat`。未找到抛出 `executable_not_found`。
- **`.exe` / `.com`**：`spawnCommand: resolvedPath`、`spawnArgs: [...args]`、`spawnOptions: {}`，`shell: false`，`shimType: "native"`。
- **npm/pnpm/yarn `.cmd` shim 解包**：读取 `.cmd` 文件（UTF-8，上限 16 KB），识别引用同目录或相对目录下 Node.js 脚本入口的包装模板（`%~dp0` 或 `%dp0%` 后接 `node_modules/...` 的 `.js`/`.mjs`/`.cjs`，如 `bin/cli.js`、`index.mjs` 或 `%~dp0\..\...\cli.js`）。将 `%~dp0` / `%dp0%` 替换为 `path.dirname(resolvedPath)` 后规范化路径；若目标脚本真实存在，返回 `spawnCommand: process.execPath`、`spawnArgs: [resolvedJsPath, ...args]`、`spawnOptions: {}`、`shimType: "npm-node-shim"`。该路径完全绕开 `cmd.exe`，以 `shell: false` 直接启动真实 Node 子进程并上报真实子进程 PID。
- **通用 `.cmd` / `.bat` 回退**：先拒绝 `resolvedPath` 或任一 `args` 含回车/换行的输入（`invalid_command`）；使用 `const comspec = env.ComSpec || env.COMSPEC || "cmd.exe"`，对可执行路径和每个参数做 Windows `cmd` 双引号包裹与内部双引号转义，并在外层按 `cmd.exe /d /s /c "<...>"` 规则封装，返回 `spawnArgs: ["/d", "/s", "/c", wrappedCommandLine]`、`spawnOptions: { windowsVerbatimArguments: true }`、`shimType: "cmd-wrapper"`。绝不使用 `shell: true` 或未转义字符串拼接。
- **显式 `.ps1` 包装**：定位 `pwsh.exe` 或 `powershell.exe`，返回 `spawnArgs: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", resolvedPath, ...args]`，`shell: false`，`shimType: "ps1-wrapper"`；参数含换行/回车时拒绝。
- **子进程环境**：默认复制宿主 `process.env` 中所有字符串值，剔除键名匹配 `/^(BUNNY_ACP_|MINIMAX_|NODE_TEST_)/i` 的内部控制变量；再合并非敏感覆盖常量。禁止把凭据写入配置、任务记录或日志。

### 2.3 探测缓存与候选源合并

- 缓存文件固定为 `<data-dir>/discovery-cache.json`，结构固定为 `{ "schema_version": 1, "discovered_at": "<ISO-8601 UTC>", "agents": [AgentProbeSnapshot...] }`。
- 写入协议：先写同目录临时文件再原子重命名到最终路径；损坏的缓存文件视为过期并重新探测，不导致插件启动失败。
- 缓存有效期默认 `600000` ms（10 分钟，`cacheTtlMs = 600_000`）。当 `refresh === false` 且 `customAgent === null` 时，若缓存存在且距离 `discovered_at` 未超过 `cacheTtlMs`，直接返回缓存结果并标记 `from_cache: true`；缓存缺失或过期时重新探测全部候选项并原子写回缓存。`refresh: true` 强制重新探测并重写缓存。
- 候选源合并顺序：① 以 `BUILTIN_AGENT_SPECS` 为基线；② 调用 `loadOptionalProfilesConfig` 读取可选 `config.json`，同名 `id` 用用户配置的 `command`、`args`、`env`、`driver`（默认 `acp`）覆盖默认项，新 `id` 追加为候选并标记 `source: "config"`；文件不存在时跳过，存在但非法时返回 `config_invalid`；③ 传入 `customAgent`（结构 `{ id?, name?, driver?: "acp" \| "codex", command, args?: string[], env?: Record<string, string> }`）时忽略缓存现场探测，未传 `id` 时取 `path.basename(command)` 去扩展名的小写形式并清洗为合法 ID，未传 `driver` 默认 `acp`，未传 `args` 默认 `[]`，结果以 `source: "custom"` 合并进本次响应，成功探测结果写入缓存供后续 `acp_dispatch` 按 `agent_id` 直接调用。
- 缓存返回结构固定为 `{ discovered_at, from_cache, agents, available_ids }`。

## 3. 双轨 AgentDriver 接口契约

### 3.1 统一 AgentDriver 接口

所有驱动实例通过工厂 `createAgentDriver({ driver = "acp", launchPlan, logger })` 创建，`driver` 只接受 `"acp"` 或 `"codex"`，其他值抛出 `unsupported_driver`。接口方法与字段固定如下：

```js
await driver.runTurn({
  cwd,                    // 已校验存在的真实工作目录路径
  promptBlocks,           // normalizePromptBlocks 产出的标准内容块数组：text | image | resource_link | resource
  externalSessionId,      // null 表示新建外部会话；非空字符串表示恢复既有会话
  permissionMode,         // "readonly" | "workspace-write" | "full-auto" | "on-request"
  model,                  // 可选模型名 string | null
  mode,                   // 可选模式名 string | null
  mcpServers,             // 可选透传列表 Array | undefined
  onChildSpawned,         // ({ pid, startedAt, command }) => void
  onSessionId,            // (externalSessionId) => void
  onSessionUpdate,        // (normalizedEvent) => void，与 src/conductor/events.mjs 格式一致
  onPermissionRequest,    // (permissionReq) => Promise<outcome>，仅 AcpDriver 使用
});
// 返回: { externalSessionId, stopReason, usage, capabilities, diagnostics }

await driver.cancel({ reason, graceMs = 3000 });
// 返回: { cancelled, forcedCancel }

await driver.close();
```

生命周期约定：每次 `runTurn` 独立拉起本轮子进程并立即经 `onChildSpawned` 上报真实 `pid`；turn 进入终态后上层调用 `driver.close()` 释放该轮连接并回收子进程，将任务记录 `active_child` 置为 `null`。下一次续派重新创建驱动并用任务记录的 `externalSessionId` 恢复会话，不存在跨 turn 复用的存活子进程。

统一归一化事件类型固定为：`agent_message_chunk`、`agent_thought_chunk`、`tool_call`、`tool_call_update`、`usage_update`、`end_turn`、`auth_required`、`agent_error`；外部会话 ID 统一经 `onSessionId` 上报，不混入事件文本。事件载荷字段沿用 ADR 0001 第 7.6 节的归一化语义，但不再对业务字段做脱敏替换。

**Prompt 内容块规则**：

- 入参 `prompt` 为字符串时先去除首尾空白校验非空，并规范化为 `[{ "type": "text", "text": <原始字符串> }]`；为数组时必须非空，每个元素按 `type` 校验。
- `text`：`{ type: "text", text: string }`，所有驱动始终允许。
- `image`：`{ type: "image", mimeType: string, data?: string, uri?: string }`（须含 `data` 或 `uri`），仅当协商 `promptCapabilities.image === true` 时允许。
- `resource_link`：`{ type: "resource_link", uri: string, name?: string, title?: string, description?: string, mimeType?: string, size?: number }`，ACP 基线能力，始终允许。
- `resource`：`{ type: "resource", resource: { uri: string, mimeType?: string, text?: string, blob?: string } }`，仅当协商 `promptCapabilities.embeddedContext === true` 时允许。
- 不满足能力或结构非法时抛出稳定错误码 `unsupported_prompt_block`，不静默丢弃、不降级。
- `flattenPromptBlocksToText(blocks)` 按顺序拼接 `text`；`resource_link` 格式化为 `[Resource: <name || uri>] (<uri>)`；`image` 与 `resource` 因纯文本 stdin 通道不接受而返回 `unsupported_prompt_block`。

### 3.2 AcpDriver

- **协议边界**：标准 ACP v1 stdio JSON-RPC（`protocolVersion: 1`），只接受 v1；`clientCapabilities: {}`；拒绝未声明能力的方法。
- **会话建立与恢复**：`externalSessionId` 为空时调用 `session/new`（参数 `{ cwd, mcpServers: mcpServers ?? [] }`），以响应返回的 `sessionId` 经 `onSessionId` 上报并进入任务映射。`externalSessionId` 非空时检查 `agentCapabilities?.loadSession`，并调用 `session/load`（参数 `{ sessionId, cwd, mcpServers: mcpServers ?? [] }`）恢复会话；即使未声明 `loadSession` 也按要求尝试调用，若对端返回方法不支持错误（JSON-RPC `-32601`）则映射为清晰错误码 `session_resume_unsupported`。v2 不使用 `session/resume`。
- **能力门控**：按最近一次 `initialize` 协商出的 `promptCapabilities` 放行 `text`、`image`、`resource_link`、`resource` 内容块（规则见 3.1）。
- **可选 `mcpServers` 透传**：`mcpServers` 原样传入 `session/new` 与 `session/load`；未提供时固定为 `[]`。
- **会话 `mode` 与 `model` 通道**：在 `session/prompt` 之前，对非空 `mode` 尝试发送 `session/set_mode`（参数 `{ sessionId, modeId: mode }`），对非空 `model` 尝试发送 `session/set_config_option`（参数 `{ sessionId, configId: "model", value: model }`）。若对端返回 `Method not found`（`-32601`），仅在 `diagnostics` 记录一条非致命诊断（如 `mode_not_supported: true` 或 `model_not_supported: true`）并继续派发主任务，不中断、不置失败；其他协议错误按准备阶段错误处理（`session_setup_failed`）。
- **ACP 权限判定**：评估 `session/request_permission` 前，先把请求体自带的 `params.toolCall`（`kind`、`title`、`locations`、`rawInput`）与先前 `session/update` 按 `toolCallId` 缓存的信息合并；请求体自带可判定字段即可直接评估，不因缺少前置缓存拒绝。路径归属以 `cwd` 的真实路径为基准校验：已存在路径用 `fs.realpathSync.native`，尚不存在的目标对最近已存在祖先目录做 `realpath` 后拼接剩余路径段，防御符号链接越界。四档规则如下：

| `permission_mode` | 只读类（`read`、`search`、`think`） | 文件变更类（`edit`、`delete`、`move`） | 命令执行（`execute`） | 其他（`fetch`、`other`、缺失 `kind`） |
| - | - | - | - | - |
| `readonly` | 自动允许 | 自动拒绝 | 自动拒绝 | 自动拒绝 |
| `workspace-write` | 无 `locations` 或所有 `locations` 不在系统凭据敏感目录外泄禁区时自动允许，否则自动拒绝 | `locations` 非空且全部位于 `cwd` 内时自动允许，否则自动拒绝 | 自动允许（明显越界破坏性命令如递归删除根目录除外，命中则自动拒绝） | 携 `locations` 且存在越出 `cwd` 的路径时自动拒绝，否则自动允许 |
| `full-auto` | 自动允许 | 自动允许 | 自动允许 | 自动允许 |
| `on-request` | 无 `locations` 或所有 `locations` 位于 `cwd` 内时自动允许；任一 `location` 越出 `cwd` 时挂起等待审批 | `edit` 的 `locations` 非空且全部位于 `cwd` 内时自动允许，否则挂起；`delete`、`move` 一律挂起 | 一律挂起等待审批 | 一律挂起等待审批（缺失 `locations` 的文件变更同样挂起） |

选项选择与回退规则（严格与 #29 一致）：

- **自动允许**：优先选择 `allow_once`；仅当 Agent 未提供 `allow_once` 时选择 `allow_always`。
- **自动拒绝**：选择 `reject_once`；若 Agent 未提供 `reject_once`，直接返回 `{ outcome: { outcome: "cancelled" } }`，**不**反向回退为 `reject_always`。
- **手动审批映射**：优先查找与 `decision` 同 `kind` 的选项；仅允许 `allow_always` 无匹配时回退 `allow_once`、`reject_always` 无匹配时回退 `reject_once`；`allow_once` 与 `reject_once` 只做精确匹配，不向 `allow_always`/`reject_always` 反向回退；`decision === "cancel"`、无精确匹配或回退后仍无匹配时返回 `{ outcome: { outcome: "cancelled" } }`。

`on-request` 挂起项进入内存 `PermissionCoordinator`，快照字段与 `pending_permissions[]` 一致；默认兜底超时 `300000` ms，超时自动按 `reject_once` 结算（无 `reject_once` 时返回 `cancelled` outcome）；任务取消或子进程异常退出时通过 `cancelTaskRequests(taskId)` 将所有挂起项立即以 `{ outcome: { outcome: "cancelled" } }` 结算并清理定时器。
- **取消**：`cancel()` 发送 `session/cancel` 通知，预标记当前 turn 未完成 tool call 为 `cancelled`，并对所有待处理权限请求回 `cancelled`；等待 prompt 响应至多 `graceMs`（默认 `3000` ms）。宽限期内 Agent 以 stopReason `cancelled` 确认时返回 `{ cancelled: true, forcedCancel: false }`；宽限期届满或 Agent 未确认时终止本插件拥有的整个子进程树并返回 `{ cancelled: true, forcedCancel: true }`；进程退出无法确认时返回 `{ cancelled: false, forcedCancel: true }` 并由上层记 `unknown`。

### 3.3 CodexDriver

CodexDriver 适配 Codex CLI 非交互 `codex exec --json` 的 JSONL 事件流，将其翻译为与 AcpDriver 相同的 Session、Turn、Event、Cancel 语义。

**权限模式到沙箱参数映射**：

| `permission_mode` | `--sandbox` 参数 | 诊断 |
| - | - | - |
| `readonly` | `read-only` | 无回退 |
| `workspace-write` | `workspace-write` | 无回退 |
| `full-auto` | `danger-full-access` | 无回退 |
| `on-request` | `workspace-write` | 非交互 `codex exec` 无法挂起审批，回退映射为 `workspace-write`，并在返回 `diagnostics` 中写入 `permission_mode_fallback: "codex exec runs non-interactively; downgraded on-request to workspace-write"` |

**启动命令行**（参数数组直接启动，`shell: false`，不经过 shell 拼接；全局选项一律位于 `resume` 之前）：

- 首轮（`externalSessionId` 为空）：`["exec", "--json", "--skip-git-repo-check", "-C", cwd, "--sandbox", mappedMode, ...(model ? ["-m", model] : []), "-"]`，即 `codex exec --json --skip-git-repo-check -C <cwd> --sandbox <mode> [-m <model>] -`。
- 续派（`externalSessionId` 非空）：`["exec", "--json", "--skip-git-repo-check", "-C", cwd, "--sandbox", mappedMode, ...(model ? ["-m", model] : []), "resume", externalSessionId, "-"]`，即 `codex exec --json --skip-git-repo-check -C <cwd> --sandbox <mode> [-m <model>] resume <thread_id> -`。
- 严禁传递不存在的 `--full-auto` 或 `-a` 参数。
- prompt 经 `flattenPromptBlocksToText()` 转为纯文本后以 UTF-8 写入子进程 stdin，随即调用 `child.stdin.end()`。`mode` 对 Codex 不生效，传入时在 `diagnostics` 记录非致命诊断 `mode_ignored: true`。

**JSONL 事件映射**：

| Codex JSONL 事件 | 归一化输出 | 规则 |
| - | - | - |
| `thread.started` | `external_session_id` | 读取 `thread_id`，保存为外部会话 ID 并经 `onSessionId` 立即上报 |
| `item.started` 且 `item.type` 为 `command_execution`、`file_change`、`mcp_tool_call`、`web_search` | `tool_call` | `toolCallId = item.id`；`kind` 依次映射 `execute`、`edit`、`other`、`fetch`；`status: "in_progress"`；`title` 取命令摘要或文件路径 |
| `item.updated` / `item.completed` 且 `item.type === "agent_message"` 且含字符串 `item.text` | `agent_message_chunk` | 按 `item.id` 维护 `pending`/`finished` 快照（缺 ID 时跳过连续重复的 `item.completed`），只发增量后缀到事件流；最终答复优先取带显式 `final` 标记的 `agent_message`，否则取最后一条完成的 `agent_message` |
| `item.updated` / `item.completed` 且 `item.type === "reasoning"` 且含字符串 `item.text` | `agent_thought_chunk` | 同快照增量与去重规则 |
| `item.completed` 且 `item.type` 为 `command_execution`、`file_change`、`mcp_tool_call`、`web_search` 或其他工具项 | `tool_call` 与 `tool_call_update` | 若之前已有同 ID 的 `item.started`，只发 `tool_call_update`；否则先补发 `tool_call` 再发 `tool_call_update`。`status` 为 `item.status === "failed" ? "failed" : "completed"`，保留 `exit_code`、`aggregated_output` 或变更路径列表 |
| `turn.completed` | `usage_update`（收尾时发 `end_turn`） | 累加并发送 `usage_update`，封存最终答复并启动有界收尾计时器；在进程 `close` 或收尾超时后若无硬失败，发 `end_turn`、`stopReason = "end_turn"`，turn 终态 `completed` |
| `error`（顶层可恢复事件） | `codex_warning` | 脱敏限长并去重后记入有界 `diagnostics.warnings`（最多 8 条）同时继续消费后续流；若整轮未收到 `turn.completed` 而退出，作为无终态失败原因参与归类 |
| `turn.failed` | `auth_required` 或 `agent_error` | 硬失败优先（即使在 `turn.completed` 之后收尾窗口内到达亦覆盖完成态）；提取脱敏 `event.error?.message || event.message`，匹配 `/api[_ -]?key|unauthorized|authentication|login|401/i` 归类 `auth_required`，否则 `agent_error`；启动有界收尾后以 `failed`、`stop_reason = null` 结束 |

- stdout 按 `\n` 流式切分，非 JSON 杂讯行忽略或写入有界诊断缓冲；单行 `JSON.parse` 用 `try/catch` 包裹，不导致进程崩溃。
- 退出与取消：`cancel()` 设置取消标志，先尝试温和终止信号，若在 `graceMs`（默认 `3000` ms）内未退出则调用 `src/acp/process-kill.mjs` 强制回收整个进程树，返回 `{ cancelled: true, forcedCancel: true }`，turn 终态 `cancelled`、`stop_reason: "cancelled"`、`diagnostics.forced_cancel = true`。
- 进程非主动取消的非零退出且未收到 `turn.completed` 时，turn 终态 `failed`，错误码固定为 `agent_process_exited`（结合限长脱敏的 stderr 摘要）或其他结构化 `agent_error`，不使用 `process_exited`。
- CodexDriver 不产生挂起权限请求，因此对 Codex 任务的 `acp_respond_permission` 返回 `permission_request_not_found`。

## 4. v2 五个核心工具完整输入输出契约

### 4.1 通用约定

- 工具名固定为 `acp_discover_agents`、`acp_dispatch`、`acp_inspect`、`acp_respond_permission`、`acp_cancel`。旧 9 工具名不再暴露。
- 成功响应固定为 `{ "ok": true, ...payload }`；请求级失败固定为 `{ "ok": false, "error": { "code": "<机器可读错误码>", "message": "<可读说明>", "retryable": <boolean>, "details": { ... } } }`。
- 请求级错误码固定如下（出现于 `ok: false` 信封）：

| 错误码 | 含义 | `retryable` |
| - | - | - |
| `invalid_params` | 入参结构、类型、范围、互斥规则非法 | false |
| `invalid_command` | 自定义命令或参数含非法字符/换行，或无法安全转义 | false |
| `executable_not_found` | 直接传入的 `command` 未在 PATH 或指定路径找到 | false |
| `agent_not_available` | `agent_id` 未命中内置探针、配置覆盖或缓存，或本机未安装；`details` 必须附当前 `available_ids` | false |
| `invalid_cwd` | `cwd` 非字符串、不存在、不是目录或不可访问 | false |
| `unsupported_prompt_block` | 内容块类型、结构或 Agent 能力不支持 | false |
| `unsupported_driver` | `driver` 不是 `acp` 或 `codex` | false |
| `config_invalid` | 可选 `config.json` 存在但 JSON 或 schema 非法 | false |
| `task_not_found` | 指定 `task_id` 不存在 | false |
| `task_busy` | 任务已有活跃 turn；`details` 附当前活跃 `turn_id` 与 `pending_permissions` | true |
| `task_resume_confirmation_required` | 任务为 `interrupted`、`unknown` 或曾 `forced_cancel`，需要显式 `force_resume: true`；`details` 固定附 `task_id`、`external_session_id`、`lifecycle_state`、`forced_cancel`、`last_turn_summary` | false |
| `external_session_id_missing` | 需要恢复但任务没有非空 `external_session_id` | false |
| `permission_request_not_found` | 指定 `task_id` 与 `request_id` 无挂起权限请求 | false |

- 任务已创建并落盘后，运行期结果（包括外部 Agent 鉴权失败、协议失败、会话不可恢复、超时、取消、中断）通过 `ok: true` 的任务状态与诊断字段表达，不使用工具失败信封；这些运行期诊断错误码固定包含 `auth_required`、`agent_error`、`agent_process_exited`、`session_resume_unsupported`、`session_setup_failed`、`protocol_version_unsupported`、`request_timeout`、`spawn_failed`。
- 任务与 turn 的 `state` 取值固定为：进行中 `starting`、`running`、`waiting_permission`、`cancelling`；终态 `completed`、`cancelled`、`failed`、`interrupted`、`unknown`。工具返回的 `state` 等于任务记录 `lifecycle_state`，并等于最新 turn 的 `state`。
- 所有 `wait_ms` 为整数毫秒，越界或非整数返回 `invalid_params`；等待超时返回当前快照且不视为错误。`acp_dispatch` 的 `wait_ms` 默认 `25000`、范围 `0..90000`；`acp_inspect` 的 `wait_ms` 默认 `0`、范围 `0..90000`；`acp_respond_permission` 的 `wait_ms` 默认 `25000`、范围 `0..90000`。所有同步等待上限严格小于 MCP 声明的 `120000` ms 超时。
- 所有字段名在工具面固定使用 snake_case；除明确说明外，缺省的可选字段按各工具所述默认值生效。

### 4.2 `acp_discover_agents`

输入字段固定为：

| 字段 | 类型 | 默认 | 说明 |
| - | - | - | - |
| `refresh` | boolean 可选 | `false` | `true` 时忽略探测缓存强制重新探测全部内置项并重写缓存 |
| `custom_agent` | object 可选 | 无 | `{ id?: string, name?: string, driver?: "acp" \| "codex", command: string, args?: string[], env?: Record<string, string> }`；现场探测自定义命令，`command` 必填非空，`id` 缺省按 2.3 节规则派生，`driver` 缺省 `acp`，`args` 缺省 `[]`；`env` 仅放非敏感环境常量 |

`custom_agent` 结构非法（如缺少 `command` 或类型错误）返回 `ok: false` + `invalid_params`/`invalid_command`；命令未找到不返回工具错误，而是在对应 Agent 条目记 `available: false` 与 `reason: "executable_not_found"`。

成功响应字段固定为：

```json
{
  "ok": true,
  "discovered_at": "2026-12-19T00:00:00.000Z",
  "from_cache": false,
  "available_ids": ["opencode", "codex"],
  "agents": [
    {
      "id": "opencode",
      "name": "OpenCode",
      "driver": "acp",
      "command": "opencode",
      "args": ["acp"],
      "resolved_path": "/absolute/path/to/opencode",
      "installed": true,
      "available": true,
      "reason": null,
      "version": "1.19.0",
      "capabilities": { "loadSession": true, "promptCapabilities": { "image": true, "embeddedContext": false }, "mcpCapabilities": { "http": false, "sse": false } },
      "auth_status": "unknown",
      "auth_methods": [],
      "source": "builtin",
      "error_message": null
    }
  ]
}
```

`AgentProbeSnapshot` 字段：`id`、`name`、`driver`、`command`、`args`、`resolved_path`（string 或 null）、`installed`（bool）、`available`（bool）、`reason`（`null`、`executable_not_found` 或 `probe_failed`）、`version`（string 或 null）、`capabilities`（对象或 null）、`auth_status`（`ready`、`auth_required`、`unknown`）、`auth_methods`（string 数组，缺省 `[]`）、`source`（`builtin`、`config`、`custom`）、`error_message`（限长脱敏 string 或 null）。`available_ids` 为 `available === true` 的条目 `id` 列表。

### 4.3 `acp_dispatch`

输入字段固定为：

| 字段 | 类型 | 默认 | 约束与说明 |
| - | - | - | - |
| `task_id` | string 可选 | 无 | 传入时表示对既有任务续派新一轮 turn；缺省表示新建任务并生成 `task_<uuid>`。传入 `task_id` 时与新建启动字段 `agent_id`、`command`、`args`、`driver`、`resume_session_id` 互斥，任一同时出现返回 `invalid_params` |
| `agent_id` | string 可选 | 无 | 新建任务时指定内置探针、配置覆盖或缓存中的 Agent ID；先查可选 `config.json` 与 `discovery-cache.json`，缓存缺失或未命中则自动触发一次 `discoverAgents()`；仍未找到或本机未安装返回 `agent_not_available`，`details.available_ids` 附当前本机已发现 ID 列表 |
| `command` | string 可选 | 无 | 新建任务时直接指定启动命令，经 `resolveCommandLaunch` 构造动态 `launchPlan`；与 `agent_id` 同时提供时 `command` 作为启动入口，`agent_id` 仅作为任务记录标识 |
| `args` | string[] 可选 | `[]` | 配合 `command` 的启动参数，元素必须为字符串 |
| `driver` | `"acp"` \| `"codex"` 可选 | 无 | 自定义启动时缺省 `acp`；引用 `agent_id` 时缺省取该 Agent 探测记录的 `driver` |
| `resume_session_id` | string 可选 | 无 | 仅新建任务可用：以已知外部 CLI `session_id` / `thread_id` 直接附着恢复，不调用 `session/new` 或首轮 `thread.started` 创建 |
| `force_resume` | boolean 可选 | `false` | 仅续派有效：允许在任务为 `interrupted`、`unknown` 或 `forced_cancel === true` 时显式复用原 `external_session_id` 恢复 |
| `cwd` | string 可选 | 新建取插件进程当前工作目录；续派沿用任务记录 `cwd` | 非空字符串，解析真实路径后必须存在、为目录且可访问；续派显式传值时其真实路径必须与任务记录 `cwd` 相同，否则 `invalid_params` |
| `prompt` | string \| ContentBlock[] | 无（必填） | 字符串须去除首尾空白后非空；数组须非空并按 3.1 节校验内容块，不符合驱动/能力时返回 `unsupported_prompt_block` |
| `permission_mode` | `"readonly"` \| `"workspace-write"` \| `"full-auto"` \| `"on-request"` | 新建 `workspace-write`；续派沿用任务当前值 | 续派显式传值时覆盖并持久化到任务记录 |
| `model` | string 可选 | 无 | 新建存入任务记录；续派传值时覆盖并持久化，省略时沿用任务已存值；空字符串视为 null |
| `mode` | string 可选 | 无 | 同上；AcpDriver 经 `session/set_mode` 应用，CodexDriver 记录非致命诊断 `mode_ignored: true` |
| `mcp_servers` | array 可选 | 无 | 透传给支持该能力的标准 ACP 会话（`session/new` 与 `session/load` 的 `mcpServers`）；CodexDriver 不消费该字段 |
| `wait_ms` | integer 可选 | `25000` | 范围 `0..90000`；控制在本次调用内同步等待的毫秒数，`0` 表示派发起始后立即返回 |
| `max_chars` | integer 可选 | `32000` | 范围 `1..60000`；终态内联返回 `output_text` 的单页最大字符数 |
| `metadata` | object 可选 | 无 | 仅允许键 `bunny_item_id`、`bunny_task_id`、`idempotency_key`，值均为非空字符串（可选或 null）；未知键返回 `invalid_params`。`bunny_item_id`/`bunny_task_id` 存入任务记录并在续派提供时按提供的键覆盖；`idempotency_key` 仅用于单次进程生命周期内内存轻量幂等命中，不写入任务记录固定字段 |

**模式与校验顺序**：

1. 入参结构、范围、互斥规则与 prompt 结构校验在任何任务记录变更前完成；失败返回 `ok: false`，不创建任务、不启动进程。
2. 新建模式（无 `task_id`）：按 `command` 动态启动或按 `agent_id` 从可选 `config.json` / `discovery-cache.json` 解析（缓存缺失或未命中自动触发 `discoverAgents()`）；`agent_id` 与 `command` 都未提供，或 `agent_id` 未命中/未安装时返回 `agent_not_available` 并附 `available_ids`。`cwd` 校验失败返回 `invalid_cwd`。生成新 `task_id` 与 `turn_id`，初始状态 `starting`，创建任务记录（含 `agent_id`、`profile_id`、`driver`、`launch: { command, args }` 等）后按驱动约定建立新会话或恢复 `resume_session_id`。
3. 续派模式（有 `task_id`）：任务不存在返回 `task_not_found`；续派传入新建启动字段（`agent_id`、`command`、`args`、`driver`、`resume_session_id`）任一返回 `invalid_params`。任务状态为 `starting`、`running`、`waiting_permission` 或 `cancelling` 时返回 `task_busy`（`details` 含当前活跃 `turn_id` 与 `pending_permissions`）。
4. 续派恢复资格：任务拥有非空 `external_session_id` 且状态为 `completed`、`failed` 或 `cancelled`（`forced_cancel !== true`）时可直接续派（`force_resume` 可省略，传 `true` 同样合法且无额外副作用）；状态为 `interrupted`、`unknown` 或 `cancelled` 且 `forced_cancel === true` 时，未传 `force_resume: true` 返回 `task_resume_confirmation_required`，其 `details` 固定为 `{ task_id, external_session_id, lifecycle_state, forced_cancel, last_turn_summary }`。传 `force_resume: true` 时校验非空 `external_session_id`，为空返回 `external_session_id_missing`；通过后调用 Store 的 `reopenTaskForForceResume(taskId)` 重置激活态，再由对应 Driver 恢复（ACP `session/load`，Codex `exec ... resume`）。任何需要恢复但任务 `external_session_id` 为空的续派返回 `external_session_id_missing`。
5. 续派执行：复用任务记录映射并按需更新 `permission_mode`/`model`/`mode`/`metadata`/`cwd`，创建新 turn（`turn_index` 递增）并将状态置 `starting`；本轮重新拉起独立子进程，以 `external_session_id` 通过驱动恢复会话（ACP `session/load`，Codex `resume <thread_id>`），不存在跨 turn 复用的子进程。
6. 派发后调用驱动 `runTurn`；收到 `onChildSpawned` 写回 `active_child: { pid, started_at, command }`；收到 `onSessionId` 写回 `external_session_id`；权限挂起时状态置 `waiting_permission`；取消时置 `cancelling`；turn 进入终态后关闭驱动与子进程，清空 `active_child`、`active_turn_id`，更新 `latest_turn_id` 并原子落盘该轮历史摘要。

**`wait_ms` 等待与返回**：

- 派发受理后最多阻塞 `wait_ms`。等待以下任一条件最先发生即刻返回（不空等满 `wait_ms`）：a）当前 turn 进入终态（`completed`、`failed`、`cancelled` 或 `interrupted`/`unknown`）；b）当前 turn 进入 `waiting_permission`；c）达到 `wait_ms` 超时；超时后任务仍在后台继续运行。
- 返回 `ok: true`，公共字段固定为：`task_id`、`turn_id`、`external_session_id`（string 或 null，新会话尚未建立时为 null）、`state`、`pending_permissions`（数组，无挂起时为 `[]`）、`next_cursor`（当前内存事件游标整数，初始为 `0`）。
- 当 `state` 为 `running`/`starting`/`cancelling`（含 `wait_ms` 超时）：额外返回 `partial_output_text`（当前内存已拼接文本；未产生输出时为 `""`；Codex 驱动将过程/草稿消息保留在事件流中，运行期 `partial_output_text` 与非终态结果游标保持为空/`"0"`，以免草稿长度遮蔽或跳过较短的最终答复），不视为错误。
- 当 `state` 为 `waiting_permission`：额外返回 `pending_permissions` 条目（见 4.5 节）与 `partial_output_text`。
- 当 `state` 为终态：额外内联完整结果字段 `stop_reason`、`output_text`、`truncated`、`next_result_cursor`、`tool_calls_summary`、`usage`、`diagnostics`、`error`；`output_text` 按本次 `max_chars`（默认 `32000`）内联，超出时 `truncated: true` 并通过 `next_result_cursor` 供 `acp_inspect` 续读。
- 运行期失败（如 `auth_required`、`session_resume_unsupported`、`agent_process_exited`、`agent_error`）同样以 `ok: true` 返回终态字段，`error` 携带 `{ code, message, retryable, details }`，`diagnostics` 含 `error_class`、`stderr_summary`、`phase` 等。

### 4.4 `acp_inspect`

输入字段固定为：

| 字段 | 类型 | 默认 | 说明 |
| - | - | - | - |
| `task_id` | string 可选 | 无 | 查询单任务详情；未传 `task_id` 时返回历史任务摘要列表 |
| `list_history` | boolean 可选 | `false` | 当未传 `task_id` **或** `list_history === true` 时，返回最近历史任务摘要列表（即使同时传了 `task_id`，只要 `list_history === true` 也走列表模式） |
| `limit` | integer 可选 | `20` | 范围 `1..100`；用于历史列表条数或事件条数上限 |
| `wait_ms` | integer 可选 | `0` | 范围 `0..90000`；任务仍在 `running` 时最多等待指定毫秒直至状态变化、进入终态或 `waiting_permission` |
| `include_events` | boolean 可选 | `false` | 为 `true` 时附带内存事件缓冲中 `cursor > after_cursor` 的增量事件 |
| `after_cursor` | integer 可选 | `0` | 范围 `>= 0`；事件游标，只返回 `cursor > after_cursor` 的事件 |
| `include_result` | boolean 可选 | `true` | 为 `true` 时附带最新轮次的 `output_text` 与工具调用摘要分页对象 |
| `result_cursor` | string 可选 | `"0"` | 结果字符偏移游标，取自上次返回的 `next_result_cursor`；非法格式返回 `invalid_params` |
| `max_chars` | integer 可选 | `32000` | 单页 `output_text` 最大字符数 |

**分派规则**：

- **列表模式**：`task_id` 未提供，或 `list_history === true`。返回 `ok: true`、`tasks: [TaskSummary...]`（按 `updated_at` 倒序，最多 `limit` 条；单个损坏的任务 JSON 文件记录 stderr 告警并跳过）。`wait_ms` 在列表模式忽略。
- **详情模式**：仅在提供了 `task_id` 且 `list_history !== true` 时进入；任务不存在返回 `task_not_found`。

**详情模式响应字段**：

- `timed_out`（等待到期未发生目标变化时为 true，否则 false）
- `task`：`TaskSummary` 对象，字段固定为 `task_id`、`agent_id`、`profile_id`、`driver`、`launch`（`{ command, args }`）、`cwd`、`external_session_id`、`state`、`permission_mode`、`model`、`mode`、`metadata`（固定含 `bunny_item_id`、`bunny_task_id` 两个可空键）、`active_child`（`{ pid, started_at, command }` 或 `null`）、`active_turn_id`、`latest_turn_id`、`forced_cancel`（bool）、`last_error`（对象或 null）、`created_at`、`updated_at`、`turns`（`TurnSummary[]`，每项含 `turn_id`、`turn_index`、`state`、`stop_reason`、`error`、`diagnostics`、`forced_cancel`、`started_at`、`completed_at`）。
- `pending_permissions`：数组，始终返回；条目字段固定为 `request_id`、`task_id`、`turn_id`、`tool_call_id`、`kind`、`title`、`locations`、`available_decisions`（每项 `{ option_id, kind, name }`）、`created_at`。
- `events`（仅 `include_events: true` 时出现）：`{ events: [{ cursor, turn_id, seq, kind, replay, late, payload, created_at }], next_cursor, has_more }`。`replay: true` 表示 `session/load` 历史回放，`late: true` 表示真实 prompt 窗口外更新（`turn_id` 为 `null`）；正文聚合仅取本轮且两者均为 `false` 的消息。事件仅来自内存缓冲；历史终态任务或缓冲区已释放时 `events: []`、`next_cursor` 等于 `after_cursor`、`has_more: false`。
- `result`（仅 `include_result: true` 时出现）：`{ final, turn_id, state, stop_reason, output_text, result_cursor, next_result_cursor, has_more, truncated, tool_calls_summary, usage, diagnostics, error }`。非终态时 `final: false`、`output_text` 为当前内存部分输出（按 `max_chars` 分页）、`has_more` 表示是否还有未返回字符；终态时 `final: true`，`output_text` 从任务记录的 `output_text` 按 `result_cursor`/`max_chars` 切片，`has_more` 与 `next_result_cursor` 指示后续分页，`tool_calls_summary`、`usage`、`diagnostics`、`error` 取自该轮摘要。
- 当任务非终态且 `wait_ms > 0` 时等待：进入终态、进入 `waiting_permission`、产生新事件或挂起权限集合变化即提前返回；超时仅置 `timed_out: true` 并返回当前快照，不报错。

### 4.5 `acp_respond_permission`

输入字段固定为：

| 字段 | 类型 | 约束 |
| - | - | - |
| `task_id` | string 必填 | 目标任务 ID；不存在或已终态时按无挂起处理 |
| `request_id` | string 必填 | `pending_permissions[].request_id` |
| `decision` | `"allow_once"` \| `"allow_always"` \| `"reject_once"` \| `"reject_always"` \| `"cancel"` 必填 | 按 3.2 节手动审批映射规则匹配选项：仅 `allow_always` 可回退 `allow_once`、`reject_always` 可回退 `reject_once`；`allow_once`/`reject_once` 只做精确匹配；`cancel` 或无匹配时结算为 `cancelled` outcome |
| `wait_ms` | integer 可选 | 默认 `25000`，范围 `0..90000`；下发审批决策后顺带等待任务继续推进 |

语义与返回：

- 在内存挂起表中按 `task_id` + `request_id` 定位条目；不存在（含已被响应、已取消、任务终态、Codex 任务）返回 `ok: false` + `permission_request_not_found`。
- 定位成功后立即从挂起表移除、清理兜底定时器、向 Agent 返回选定选项或 `cancelled` outcome；若该任务已无挂起项且原状态为 `waiting_permission`，状态恢复为 `running` 并唤醒等待者。
- 重复调用同一 `request_id` 返回 `permission_request_not_found`。
- 返回 `ok: true`，字段固定为 `task_id`、`request_id`、`applied: true`、`state`、`timed_out`、`pending_permissions`、`next_cursor`。`wait_ms` 等待规则同 `acp_inspect`：任务完结或触发下一个待审批请求时直接返回最新快照，超时返回当前快照且不视为错误。终态时内联与 `acp_dispatch` 相同的终态结果字段（`output_text`、`truncated`、`next_result_cursor`、`stop_reason`、`tool_calls_summary`、`usage`、`diagnostics`、`error`）；非终态时附 `partial_output_text`。

### 4.6 `acp_cancel`

输入字段固定为：

| 字段 | 类型 | 约束 |
| - | - | - |
| `task_id` | string 必填 | 目标任务 ID |
| `reason` | string 可选 | 简短取消原因，写入该轮 `diagnostics.cancel_reason` |

语义与返回：

- 任务不存在返回 `ok: false` + `task_not_found`。
- 任务已处于终态（`completed`/`cancelled`/`failed`/`interrupted`/`unknown`）：无副作用 no-op，返回 `{ ok: true, task_id, accepted: false, already_terminal: true, state }`。
- 任务有活跃 turn：立即将状态置 `cancelling`，先调用 `permissionCoordinator.cancelTaskRequests(task_id)` 将该任务所有挂起权限请求以 `cancelled` outcome 结算并清理定时器，再调用 `driver.cancel({ reason })`，工具立即返回 `{ ok: true, task_id, accepted: true, already_terminal: false, state: "cancelling" }`，不阻塞等待宽限期。后台继续收敛并更新任务历史文件：Agent 以 `stop_reason: "cancelled"` 确认时终态 `cancelled` 且 `diagnostics.forced_cancel = false`；宽限期届满或驱动强制回收进程树成功时终态 `cancelled` 且 `diagnostics.forced_cancel = true`；进程退出无法确认时终态 `unknown`。终态与诊断通过 `acp_inspect` 读取。
- 任务已处于 `cancelling`：重复调用幂等返回 `{ ok: true, task_id, accepted: true, already_terminal: false, state: "cancelling" }`，不重复发送取消或重启宽限期。
- 任务同时有挂起权限请求时，取消必须优先结算权限请求，严禁留下悬空 Promise 或定时器。

## 5. 极简存储分层（内存运行态 + 单任务轻量 JSON 历史记录）

### 5.1 宿主前提与分层职责

- **宿主前提**：Bunny 全局唯一单实例运行本插件；外部 Coding CLI 自身已在本地存储中持久化完整会话上下文。v2 不提供跨进程排他锁协议。
- **内存态（`Map`，流式输出期间零磁盘写入）**：
  - 活跃运行时表：按 `task_id` 保存当前活跃子进程句柄与 driver 会话（仅当前 turn 存活）、当前 turn 的拼接状态（`currentOutputChunks: string[]`、`toolCallsMap: Map`）以及取消上下文；状态变更通知等待器也仅驻留内存。
  - 事件缓冲：`activeEventsByTask: Map<task_id, Array<{ cursor, turn_id, seq, kind, payload, created_at }>>`；`cursor` 在插件进程生命周期内对每个任务单调递增，从 1 开始；单个已完结任务在内存中最多保留最近 500 条事件或随进程自然释放，供 `acp_inspect` 增量读取；终态任务的历史事件在缓冲区释放后不再可读。
  - 挂起权限表：键为 `${task_id}:${request_id}`，值为待审批快照与 Promise 结算器；仅保存于内存，响应、取消或进程退出即删除。
  - 进程内轻量幂等表：仅当调用方显式传入非空 `metadata.idempotency_key` 时在内存 `Map` 记录去重；插件进程重启即丢失，不写入任务文件，未传时完全跳过。
- **落盘态**：仅 `<data-dir>/tasks/<task_id>.json`、`<data-dir>/discovery-cache.json`、可选 `<data-dir>/config.json` 与插件自身 stderr 结构化日志。不创建 `state.json`、`events/`、`turns/`、`results/`、`bindings` 账本或 `.owner.lock`。

### 5.2 单任务轻量 JSON 历史记录

- 一个任务一个文件：`<data-dir>/tasks/<task_id>.json`。`task_id` 在拼入文件名前必须通过白名单 `[a-zA-Z0-9_-]` 校验，防止路径穿越。
- **原子写入**：调用 `writeJsonAtomic(filePath, data)`，先写入同目录临时文件 `${filePath}.${process.pid}.tmp`，再以 `fs.renameSync` 原子重命名覆盖目标文件；文件为 UTF-8 无 BOM JSON。
- **写盘时机**：仅在关键生命周期节点写入（创建任务、获得 `external_session_id`、登记或清空运行中子进程 `active_child`、turn 进入终态或中断）；流式输出期间（每收到一条 chunk/事件）严禁写盘。
- 单个任务记录结构固定为（与 #27 确定性结构一致，包含 `profile_id` 与 `launch`）：

```json
{
  "schema_version": 2,
  "task_id": "task_...",
  "agent_id": "opencode",
  "profile_id": "opencode",
  "driver": "acp",
  "launch": { "command": "opencode", "args": ["acp"] },
  "cwd": "/abs/path/to/repo",
  "external_session_id": "sess_...",
  "lifecycle_state": "completed",
  "permission_mode": "workspace-write",
  "model": null,
  "mode": null,
  "forced_cancel": false,
  "metadata": {
    "bunny_item_id": null,
    "bunny_task_id": null
  },
  "active_child": null,
  "active_turn_id": null,
  "latest_turn_id": "turn_...",
  "last_error": null,
  "created_at": "2026-12-19T00:00:00.000Z",
  "updated_at": "2026-12-19T00:00:05.000Z",
  "turns": [
    {
      "turn_id": "turn_...",
      "turn_index": 1,
      "prompt": [{ "type": "text", "text": "..." }],
      "state": "completed",
      "stop_reason": "end_turn",
      "output_text": "...",
      "tool_calls_summary": [],
      "usage": null,
      "error": null,
      "diagnostics": null,
      "forced_cancel": false,
      "started_at": "2026-12-19T00:00:00.000Z",
      "completed_at": "2026-12-19T00:00:05.000Z"
    }
  ]
}
```

字段契约：

- 顶层固定字段：`schema_version`（恒为 `2`）、`task_id`、`agent_id`、`profile_id`、`driver`、`launch`、`cwd`、`external_session_id`、`lifecycle_state`、`permission_mode`、`model`、`mode`、`forced_cancel`、`metadata`、`active_child`、`active_turn_id`、`latest_turn_id`、`last_error`、`created_at`、`updated_at`、`turns`。
- 会话映射字段固定为 `agent_id`、`profile_id`、`driver`、`launch`、`cwd`、`external_session_id`、`permission_mode`。`profile_id` 为解析该任务时使用的配置/探测条目 ID（通常与 `agent_id` 相同；动态 `command` 启动时等于派生的 `agent_id`）；`launch` 固定为 `{ "command": "<启动命令>", "args": ["<参数>", ...] }`，记录原始启动定义（不包含探测时追加的 `--version`）。`external_session_id` 在首个外部会话建立前为 `null`。
- `lifecycle_state` 与最新 turn 的 `state` 取值固定为 `starting`、`running`、`waiting_permission`、`cancelling`、`completed`、`cancelled`、`failed`、`interrupted`、`unknown`。
- `forced_cancel` 镜像最新 turn 的 `diagnostics.forced_cancel`，无强制取消史为 `false`。
- `metadata` 固定只含 `bunny_item_id`、`bunny_task_id` 两个可空键；`idempotency_key` 由工具入参接受但仅用于进程内轻量幂等命中，不是任务记录的固定字段、不落盘。
- `turns[]` 每项保存该轮完成后的历史摘要，固定字段：`turn_id`、`turn_index`（从 1 递增）、`prompt`（提交时的字符串或内容块数组原样）、`state`、`stop_reason`、`output_text`（无损原文）、`tool_calls_summary`、`usage`、`error`、`diagnostics`、`forced_cancel`、`started_at`、`completed_at`。进行中的 turn 以非终态 `state` 写入记录，完成后覆盖为终态；结构化诊断字段（`stderr_summary`、`error_message`、`acp_error`、`cancel_reason`）写盘前经脱敏，其余业务字段原样保存。
- `active_child` 固定为 `null` 或 `{ "pid": <number>, "started_at": "<ISO-8601 UTC>", "command": "<string>" }`。仅在外部 CLI 子进程启动后写入；一旦该轮 turn 正常完成、失败或取消退出，立即将 `active_child` 置回 `null` 并写盘；`active_turn_id` 仅在存在活跃 turn 时非空。每轮子进程独立，turn 终态后关闭，不存在跨 turn 复用的存活子进程。
- 不保存流式逐字 chunk 日志、事件数组、幂等 `bindings` 账本、`CreateIdempotencyIndex` 或 `.owner.lock`。

### 5.3 启动恢复与历史列表

- 插件启动并在开始响应业务工具前扫描 `<data-dir>/tasks/*.json`；目录不存在时自动 `fs.mkdirSync(..., { recursive: true })`。单个损坏的 JSON 文件记录一条插件 stderr 告警并跳过，不阻断服务启动。
- 任一任务记录的 `lifecycle_state` 或最新 turn 的 `state` 属于非终态（`starting`、`running`、`waiting_permission`、`cancelling`）时，执行孤儿兜底：
  1. 若 `active_child?.pid` 存在，复用 `src/store/process-identity.mjs` 与 `src/acp/process-kill.mjs` 按 PID 与进程启动时间校验其确为本插件启动的子进程；身份匹配时终止其整个进程树；身份不匹配（PID 已被系统复用）时不终止任何进程。
  2. 将未完成 turn 与任务的 `lifecycle_state` 更新为 `interrupted`，保留已有的 `external_session_id` 与历史输出，写入诊断 `interrupted_reason: "host_restarted"`，将 `active_child` 清空为 `null` 后原子落盘。
  3. 不自动续派、不重放 prompt；后续由 Bunny 检查工作区后决定传 `force_resume: true` 恢复或新建任务。
- 历史列表：`listTasks({ limit = 50, state = null, cwd = null } = {})` 扫描 `<data-dir>/tasks/*.json`，按 `updated_at` 倒序返回任务摘要，支持 `limit`、`state`、`cwd` 过滤；`acp_inspect({ list_history: true })` 使用其默认 `limit: 20` 路径调用，不读取外部 Agent 私有存储。
- `reopenTaskForForceResume(taskId)` 允许将拥有非空 `external_session_id` 的 `interrupted` / `unknown` / `forced_cancel` 任务重置激活态，以便后续 Driver 以原 `external_session_id` 恢复并开启新 turn。

## 6. 无损输出与日志脱敏边界

- **业务输出零篡改**：以下字段原样返回、原样落盘，不经过 `redactText()`、`redactStructuredValue()` 或任何全局字符串替换：
  - `output_text` 与 `acp_inspect`/`acp_dispatch` 返回的结果分页文本；
  - 任务记录中的 `prompt`、transcript 消息正文（`agent_message_chunk`、`agent_thought_chunk`、`user_message_chunk`、`plan` 等事件文本）与工具结果；
  - `tool_calls_summary` 中的工具名称、标题、文件路径、命令文本与输出摘要；
  - `usage`、`stop_reason` 与业务错误文本。
- 正常业务代码中出现的 `const token = lexer.next();`、`api_key = cfg.apiKey`、`secret = ...`、`password = ...` 等标识符与字面量必须完整保留，不得替换为 `[REDACTED]` 或丢弃。
- **脱敏唯一适用范围**：`redactText()` / `redactStructuredValue()` 仅用于插件自身写往 stderr 的结构化日志，以及子进程与错误诊断摘要字段：`diagnostics.stderr_summary`、`diagnostics.error_message`、`diagnostics.acp_error`、`diagnostics.cancel_reason` 与错误 `message` 中的插件诊断文本。
- 脱敏词表不得把 `profile.env`、`config.json` 环境常量或非敏感配置值加入业务文本替换；精确替换项默认空，仅在调用方显式提供凭据型 `extraSecrets` 时用于上述日志/诊断位置。
- 子进程 stderr 仅保留固定大小环形尾部（默认 16 KiB，UTF-8 安全截断），不把 stderr 当协议消息解析；失败诊断中的 `stderr_summary` 脱敏后限长输出。
- 凭据（API Key、Token、Cookie、私钥）由外部 CLI 自行管理，不写入 `config.json` 示例、任务记录、事件缓冲、日志或错误消息；脱敏摘要识别到凭据形态时替换为 `[REDACTED]`，识别不确定时宁少输出不原样泄露。

## 7. 对后续子 Issue 的实施约束

| 子 Issue | 直接引用的 ADR 0002 契约 |
| - | - |
| #25 移除过度脱敏、继承开发环境、放开静态目录限制 | 第 1 节脱敏与执行环境条款；第 2.2 节子进程环境剔除/继承规则；第 6 节无损输出与脱敏边界 |
| #26 跨平台可执行解析与本机 CLI 自动发现 | 第 2 节 `BUILTIN_AGENT_SPECS`、POSIX/Windows 解析与 shim 安全启动、`discoverAgents` 默认参数（`probeTimeoutMs: 8000`、`cacheTtlMs: 600000`）、`discovery-cache.json` 结构与候选源合并；4.2 节 `acp_discover_agents` 输入输出 |
| #27 内存运行态加单任务轻量 JSON 历史记录 | 第 5 节内存 `Map`、`<data-dir>/tasks/<task_id>.json` 确定性结构（含 `profile_id`、`launch` 与两键 `metadata`）、原子写、启动恢复与历史列表 |
| #28 统一 AgentDriver 接口与 AcpDriver/CodexDriver | 第 3 节接口签名、内容块能力门控、ACP `session/load` 恢复与 `session_resume_unsupported`、`session/set_mode`/`session/set_config_option` 非致命 Method not found 诊断、Codex 参数顺序与 JSONL 事件映射、`permission_mode_fallback` 字符串与 `agent_process_exited` |
| #29 任务级动态权限模式与内存挂起审批 | 第 3.2 节四档判定表（`on-request` 仅自动放行 cwd 内读取与 cwd 内 `edit`）、仅 `always→once` 的手动回退、自动拒绝不升级 `reject_always`、挂起超时与清理；第 4.5 节 `acp_respond_permission` 契约 |
| #30 收敛为 5 个 v2 核心工具 | 第 4 节五个工具完整输入输出（含 `acp_dispatch` 的 `mcp_servers`/`max_chars`、`acp_inspect` 列表分派、`acp_respond_permission.wait_ms` 默认 `25000`）、错误码（`agent_not_available` 附 `available_ids`、恢复确认 details 含 `lifecycle_state`）、`force_resume` 与 `reopenTaskForForceResume` 规则；第 5 节任务记录结构 |
| #31 放权导向文档与双轨联调脚本 | 全文术语与工具名；第 1 节与第 4 节字段名；第 2 节探针与双轨能力描述 |

## 8. 参考与关联

- [ADR 0001：首版架构边界（ACP v1）](./0001-v1-architecture.md)
- [ADR 索引](./README.md)
- 父 Epic：[klarkxy/bunny-acp-conductor#23](https://github.com/klarkxy/bunny-acp-conductor/issues/23)
- 本 ADR 对应 Issue：[klarkxy/bunny-acp-conductor#24](https://github.com/klarkxy/bunny-acp-conductor/issues/24)
