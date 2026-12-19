# ADR 0002：v2 薄协议底座、自动发现与动态放权架构

- 状态：Accepted
- 日期：2026-12-19
- 对应 Issue：[#24 制定 ADR 0002 v2 薄协议底座、自动发现与动态放权架构规范](https://github.com/klarkxy/bunny-acp-conductor/issues/24)
- 父 Epic：[#23 转向薄协议底座、本机 CLI 自发现、非标适配与动态放权给 Bunny 的 v2 架构](https://github.com/klarkxy/bunny-acp-conductor/issues/23)
- 修订关系：本文部分取代 [ADR 0001：首版架构边界（ACP v1）](./0001-v1-architecture.md)。第 1 节列出被废止或修订的条款；ADR 0001 中未被修订的插件包形态、Node.js `>=20` 与零第三方依赖、默认数据目录（`~/.bunny-acp-conductor/`，可用 `BUNNY_ACP_DATA_DIR` 覆盖）、ACP v1 协议基线与 `clientCapabilities: {}`、MCP 声明 `timeout: 120000` 等约束继续有效。
- 适用范围：v2 子 Issue #25–#31 的实现与验收以本文为唯一架构契约；与 ADR 0001 冲突时以本文为准。

## 1. 修订范围（相对于 ADR 0001 的变更清单）

下表列出 v1 约束与 v2 契约的对应关系。除明确列为“继续有效”的条款外，表内被废止的 v1 约束不再作为 v2 实现依据。

| 主题 | ADR 0001 v1 约束（废止） | ADR 0002 v2 契约 |
| - | - | - |
| 配置与 Agent 接入 | 必须预先手写 `<data-dir>/config.json` 的静态 `profiles`；缺失返回 `config_missing`；`profile_id` 必填才能派发；不能按命令名动态启动 | `config.json` 变为**可选覆盖文件**。缺失是正常开箱状态，不返回 `config_missing`；仅当文件存在但 JSON 语法或 schema 非法时返回 `config_invalid`。运行时完全依赖内置探针表的本机自动探测、`<data-dir>/discovery-cache.json` 缓存与调用时动态参数；`config.json` 用于覆盖内置探针的 command/args/driver、默认设置或非敏感环境常量，不承载任何必填字段。派发可通过 `agent_id` 引用已发现 CLI，或直接传 `command`/`args`/`driver` 现场启动 |
| 工作目录授权 | `allowed_cwd_roots` 必填白名单，所有 `cwd` 必须位于其内 | 废弃静态 `allowed_cwd_roots` 必填拦截。信任 Bunny 按任务传入的 `cwd`；校验其为非空字符串、解析真实路径后存在、为目录且可访问，否则返回 `invalid_cwd`。派发省略 `cwd` 时新建任务取插件进程当前工作目录，续派沿用任务已存 `cwd`。存量配置若显式保留非空 `allowed_cwd_roots`，仅作为可选的兼容校验，不是 v2 授权前提 |
| 权限模型 | `permission.default = "deny"` 静态 fail-closed allowlist，只自动选择 `allow_once`，无上浮审批通道 | 改为任务级 `permission_mode`，合法值固定为 `readonly`、`workspace-write`、`full-auto`、`on-request`，默认 `workspace-write`。`on-request` 将需要主控判断的 ACP 权限请求挂起在内存 `Map`，通过 `acp_inspect` 暴露 `pending_permissions`，由 Bunny 调用 `acp_respond_permission` 下发 `allow_once`、`allow_always`、`reject_once`、`reject_always` 或 `cancel`。各模式判定规则与 Codex 映射见第 3 节 |
| 存储层 | 约 101 KB 重型手写存储：全量 `state.json` 快照、每任务逐字流式 chunk JSONL 日志与裁剪压缩、`CreateIdempotencyIndex` 与幂等 `bindings` 账本、`.owner.lock` 排他心跳锁 | 明确宿主 Bunny 全局唯一单实例，且外部 CLI 自身已在本地持久化完整会话上下文。运行中的子进程句柄、driver 会话、流式事件缓冲与挂起权限全部仅驻留内存 `Map`，流式输出期间零磁盘写入；磁盘仅保留每任务一个轻量 JSON `<data-dir>/tasks/<task_id>.json`、`discovery-cache.json`、可选 `config.json` 与插件自身 stderr 日志。彻底移除 `state.json`、`events/`、`turns/`、`results/`、幂等 `bindings` 账本与 `.owner.lock`。运行期 `active_child` PID 仅用于宿主异常崩溃重启时兜底清理孤儿 CLI 子进程并将未完成记录标为 `interrupted` |
| 脱敏边界 | `collectSecrets` / `collectProfileSecrets` 把 `profile.env` 所有值加入替换词表，并在事件归一化与 `assembleTurnResult()` 中对 `output_text`、代码片段、工具输出执行全局替换 | 废弃对 `output_text`、代码片段、transcript 消息正文、工具结果与 `profile.env` 非敏感常量的文本替换。脱敏严格限制在插件自身 stderr 结构化日志、子进程 `stderr_summary` 与插件生成的错误诊断摘要内；`redactText()` 只作用于这些位置。见第 6 节 |
| 执行环境与动态参数 | `MINIMAL_SYSTEM_ENV_KEYS` 白名单剥离宿主开发环境；调用参数不能按任务覆盖模型或模式 | 子进程默认继承宿主环境变量字符串值，仅剔除键名匹配 `/^(BUNNY_ACP_|MINIMAX_|NODE_TEST_)/i` 的插件内部控制变量；可选 `config.json`/profile `env` 常量随后覆盖合并且不得为敏感凭据。`acp_dispatch` 开放可选 `model`、`mode`；`AcpDriver` 支持可选 `mcpServers` 透传 |
| 工具面与外键绑定 | 9 个细碎工具：`acp_list_agents`、`acp_create_task`、`acp_follow_up`、`acp_get_status`、`acp_wait`、`acp_list_events`、`acp_get_result`、`acp_get_transcript`、`acp_cancel_task`、`acp_health`；创建强制 `bunny_item_id`、`bunny_task_id`、`idempotency_key`；无 `wait_ms`；`interrupted`/`forced_cancel` 后永久禁止续派 | 收敛为 5 个 v2 核心工具：`acp_discover_agents`、`acp_dispatch`、`acp_inspect`、`acp_respond_permission`、`acp_cancel`。业务外键降级为可选 `metadata`（`bunny_item_id`、`bunny_task_id`、`idempotency_key` 均可省略，仅作关联记录，不强制、不做持久化幂等拦截）。`acp_dispatch` 统一承接新建与续派，内置可选同步等待 `wait_ms`（默认 `25000`，范围 `0..90000`）直出短任务终态结果。`interrupted`、`unknown` 或曾发生 `forced_cancel` 的任务允许 Bunny 显式传 `force_resume: true` 复用原 `external_session_id` 自主恢复 |

### 1.1 继续有效的 ADR 0001 约束

- 插件仍是本地 MiniMax Code 插件（ID `bunny-acp-conductor`），由 stdio MCP 工具面与通用 Skill 组成；不新增 Mini App、Hook、Extension、子 Agent 或远程 MCP。
- 运行时保持 Node.js `>=20`、零第三方依赖；`package.json` 的 `engines.node` 与依赖面在 v2 各 PR 中保持不变。
- 标准 ACP 接入仍只支持 ACP v1（`protocolVersion: 1`），返回非 1 版本时关闭连接并报 `protocol_version_unsupported`；不发送 ACP v2 参数。
- `clientCapabilities` 仍固定发送 `{}`；对未声明的 Agent→Client 请求（`fs/*`、`terminal/*`、`elicitation/create` 等）返回 `-32601`。
- 插件不读写 Bunny 的 `context.md`、`meta.json`，不读取外部 Agent 私有任务/会话文件；凭据由外部 CLI 自行管理，不进入包体、配置文件、任务记录或日志。
- 包体规则（ASCII 相对路径、UTF-8 无 BOM、无符号链接/硬链接/安装脚本/平台二进制、无真实用户路径或密钥）与 `scripts/validate-package.mjs` 校验继续有效。

## 2. 跨平台可执行解析与本机 CLI 自动发现契约

### 2.1 内置探针表

`acp_discover_agents` 与运行时按 `agent_id` 解析 CLI 时共用以下内置探针表，字段固定：

| `agent_id` | `driver` | `command` | `args` | 探测方式 |
| - | - | - | - | - |
| `opencode` | `acp` | `opencode` | `["acp"]` | 启动探针子进程并发送 ACP v1 `initialize` 握手 |
| `claude-agent-acp` | `acp` | `claude-agent-acp` | `[]` | 启动探针子进程并发送 ACP v1 `initialize` 握手 |
| `gemini` | `acp` | `gemini` | `["--acp"]` | 启动探针子进程并发送 ACP v1 `initialize` 握手 |
| `kimi` | `acp` | `kimi` | `["acp"]` | 启动探针子进程并发送 ACP v1 `initialize` 握手 |
| `codex` | `codex` | `codex` | `["--version"]` | 运行版本探针，读取 stdout 首行版本字符串 |

探测规则：

- 每个内置项先经 2.2 节可执行解析器定位入口。未找到可执行文件时记录 `installed: false`、`available: false`、`reason: "executable_not_found"`，不中断整批扫描、不抛出整批错误。
- `driver: "acp"` 的探针使用与正式连接一致的 `initialize` 请求（`protocolVersion: 1`、`clientCapabilities: {}`、`clientInfo` 为插件名与包版本），在探针超时（默认 `15000` ms）内解析响应：成功时记录 `protocol_version`、`agent_info`、`capabilities`（至少含 `loadSession`、`promptCapabilities`、`mcpCapabilities`）与 `auth_methods`，标记 `available: true`；握手失败、超时或非零退出记录 `available: false`、`reason: "probe_failed"` 与限长脱敏的 `error_message`。探针子进程无论成败都在 `finally` 中关闭 stdin 并清理整个进程树。
- `driver: "codex"` 的探针执行 `codex --version`（超时同上），从 stdout 首行提取版本字符串（如 `codex-cli 0.172.0`），标记 `available: true`，并使用固定归一化能力快照：`capabilities = { loadSession: true, promptCapabilities: { image: false, embeddedContext: false }, supportsResume: true }`。
- 认证状态字段 `auth_status` 取值固定为 `ready`、`auth_required`、`unknown`：ACP 握手成功但未获得权威登录状态时记 `unknown`（不虚报已登录）；探针明确收到认证要求时记 `auth_required`；能够确认可用时记 `ready`。Codex 版本探针不验证登录态，固定记 `unknown`。实际派发遇到鉴权失败以任务诊断 `auth_required` 返回。

### 2.2 跨平台可执行解析与安全启动

统一解析函数契约：`resolveCommandLaunch({ command, args = [], env = process.env, cwd = process.cwd(), platform = process.platform })`，返回 `{ spawnCommand, spawnArgs, spawnOptions, resolvedPath, shimType }`，其中 `shimType` 固定为 `native`、`npm-node-shim`、`cmd-wrapper` 或 `ps1-wrapper`。

- **输入安全校验**：`command` 必须为非空字符串且不含空字节、回车、换行；`args` 每项必须为字符串且不含空字节；违反时抛出稳定错误码 `invalid_command`。当 `command` 等于 `process.execPath` 或指向真实存在的 `.js`/`.mjs`/`.cjs` 脚本时按真实路径直接解析。
- **POSIX（Linux/macOS）**：`command` 含路径分隔符时按相对 `cwd` 或绝对路径解析；不含分隔符时按 `env.PATH` 分隔符顺序查找首个可执行文件（`X_OK`）。未找到抛出 `executable_not_found`。以 `spawnCommand: resolvedPath`、`spawnArgs: [...args]`、`spawnOptions: {}` 直接启动，`shell: false`，`shimType: "native"`。
- **Windows 搜索**：`command` 含 `\` 或 `/` 时按指定路径定位；仅命令名时按 `PATH`（或 `Path`）以 `;` 分割查找，忽略空项与首尾引号，**不**隐式把当前工作目录置于 `PATH` 之前。扩展名不区分大小写：读取 `PATHEXT`，缺失时默认 `[".exe", ".com", ".cmd", ".bat"]`；命令已显式带受支持扩展名（含 `.ps1`）时直接匹配该文件；不带扩展名时同目录优先 `.exe`/`.com`，其次 `.cmd`/`.bat`。未找到抛出 `executable_not_found`。
- **`.exe` / `.com`**：`spawnCommand: resolvedPath`、`spawnArgs: [...args]`、`spawnOptions: {}`，`shell: false`，`shimType: "native"`。
- **npm/pnpm/yarn `.cmd` shim 解包**：读取 `.cmd` 文件（UTF-8，上限 16 KB），识别引用同目录或相对目录下 Node.js 脚本入口的包装模板（`%~dp0` 或 `%dp0%` 后接 `node_modules/...` 的 `.js`/`.mjs`/`.cjs`，如 `bin/cli.js`、`index.mjs`、`..` 相对路径）。将 `%~dp0` / `%dp0%` 替换为 `path.dirname(resolvedPath)` 并规范化；若目标脚本真实存在，返回 `spawnCommand: process.execPath`、`spawnArgs: [resolvedJsPath, ...args]`、`spawnOptions: {}`、`shimType: "npm-node-shim"`。该路径完全绕开 `cmd.exe`，直接以 `shell: false` 启动真实 Node 子进程。
- **通用 `.cmd` / `.bat` 回退**：先拒绝 `resolvedPath` 或任一 `args` 含回车/换行的输入（`invalid_command`）；使用 `env.ComSpec || env.COMSPEC || "cmd.exe"`，采用 `cmd.exe /d /s /c` 与 Windows `cmd` 双引号转义规则对可执行路径及每个参数单独包裹并转义内部双引号，绝不使用 `shell: true` 或未转义字符串拼接。`shimType: "cmd-wrapper"`。
- **`.ps1` 包装**：通过系统 PowerShell 可执行文件以 `-NoProfile -NonInteractive -ExecutionPolicy Bypass -File <resolvedPath> ...args` 的参数数组方式直接启动（`shell: false`），参数含换行/回车时拒绝，`shimType: "ps1-wrapper"`。
- **子进程环境**：默认复制宿主 `process.env` 中所有字符串值，剔除键名匹配 `/^(BUNNY_ACP_|MINIMAX_|NODE_TEST_)/i` 的内部控制变量；再合并非敏感覆盖常量。禁止把凭据写入配置、任务记录或日志。

### 2.3 探测缓存

- 缓存文件固定为 `<data-dir>/discovery-cache.json`，结构固定为 `{ "schema_version": 1, "discovered_at": "<ISO-8601 UTC>", "agents": [AgentProbeSnapshot...] }`。
- 写入协议：先写同目录临时文件再原子重命名到最终路径；单个损坏的缓存文件视为缓存失效并重新探测，不导致插件启动失败。
- 缓存有效期默认 24 小时（`86400000` ms）。`acp_discover_agents` 未传 `refresh` 或 `refresh: false` 且未传 `custom_agent` 时：缓存存在且未过期则直接返回缓存结果并标记 `from_cache: true`；缓存缺失或过期时重新探测全部内置项并写回缓存。`refresh: true` 强制重新探测并重写缓存。
- `custom_agent` 忽略缓存现场探测；探测结果以 `source: "custom"` 合并进本次响应的 `agents`，成功项写入缓存供后续 `acp_dispatch` 按 `agent_id` 直接调用。未传 `id` 时取 `path.basename(command)` 去掉扩展名后的小写形式，按 `[^a-z0-9._-]` 清洗并截断为不超过 64 字符，结果为空时使用 `custom`；未传 `driver` 时默认 `acp`；未传 `args` 时默认 `[]`。
- 可选 `config.json` 中与内置项或已缓存项同 `agent_id`/`profile_id` 的覆盖定义合并为 `source: "config"`，覆盖 command、args、driver 与附加非敏感 env；文件不存在时跳过，存在但非法时返回 `config_invalid`。

## 3. 双轨 AgentDriver 接口契约

### 3.1 统一 AgentDriver 接口

所有驱动实例通过工厂 `createAgentDriver({ driver, launchPlan, logger })` 创建，`driver` 只接受 `"acp"` 或 `"codex"`，其他值抛出 `unsupported_driver`。接口方法与字段固定如下：

```js
await driver.runTurn({
  cwd,                    // 已校验存在的真实工作目录路径
  promptBlocks,           // 规范化内容块数组：text | image | resource_link | resource
  externalSessionId,      // null 表示新建外部会话；非空字符串表示恢复既有会话
  permissionMode,         // "readonly" | "workspace-write" | "full-auto" | "on-request"
  model,                  // 可选 string | null
  mode,                   // 可选 string | null
  mcpServers,             // 可选数组，仅 AcpDriver 透传；缺省视为 []
  onChildSpawned,         // ({ pid, startedAt, command }) => void
  onSessionId,            // (externalSessionId) => void
  onSessionUpdate,        // (normalizedEvent) => void
  onPermissionRequest,    // (permissionReq) => Promise<outcome>，仅 AcpDriver 使用
});
// 返回: { externalSessionId, stopReason, usage, capabilities, diagnostics }

await driver.cancel({ reason, graceMs = 3000 });
// 返回: { cancelled, forcedCancel }

await driver.close();
```

统一归一化事件类型固定为：`agent_message_chunk`、`agent_thought_chunk`、`tool_call`、`tool_call_update`、`usage_update`、`end_turn`、`auth_required`、`agent_error`；外部会话 ID 统一经 `onSessionId` 上报，不混入事件文本。事件载荷字段沿用 ADR 0001 第 7.6 节的归一化语义，但不再对业务字段做脱敏替换。

**Prompt 内容块规则**：

- 入参 `prompt` 为字符串时先去除首尾空白校验非空，并规范化为 `[{ "type": "text", "text": <原始字符串> }]`；为数组时必须非空，每个元素按 `type` 校验。
- `text`：`{ type: "text", text: string }`，所有驱动始终允许。
- `image`：`{ type: "image", data: string, mimeType: string }`（或含 `uri`），仅当协商 `promptCapabilities.image === true` 时允许。
- `resource_link`：`{ type: "resource_link", uri: string, name?: string, title?: string, description?: string, mimeType?: string, size?: number }`，ACP 基线能力，始终允许。
- `resource`：`{ type: "resource", resource: { uri: string, mimeType?: string, text?: string, blob?: string } }`，仅当协商 `promptCapabilities.embeddedContext === true` 时允许。
- 不满足能力或结构非法时抛出稳定错误码 `unsupported_prompt_block`，不静默丢弃、不降级。

### 3.2 AcpDriver

- **协议边界**：标准 ACP v1 stdio JSON-RPC（`protocolVersion: 1`），只接受 v1；`clientCapabilities: {}`；拒绝未声明能力的方法。`externalSessionId` 为空时调用 `session/new`（参数 `{ cwd, mcpServers: mcpServers ?? [] }`），以响应返回的 `sessionId` 经 `onSessionId` 上报并进入任务映射。`externalSessionId` 非空时优先调用 `session/resume`（要求 `sessionCapabilities.resume`），否则在 `loadSession === true` 时调用 `session/load`（参数 `{ sessionId, cwd, mcpServers: mcpServers ?? [] }`）；两者均不可用或失败时抛出任务诊断 `session_unresumable`，不静默 `session/new`。
- **能力门控**：按最近一次 `initialize` 协商出的 `promptCapabilities` 放行 `text`、`image`、`resource_link`、`resource` 内容块（规则见 3.1）。
- **可选 `mcpServers` 透传**：`mcpServers` 原样传入 `session/new`、`session/resume` 或 `session/load`；未提供时固定为 `[]`。
- **会话 `mode`**：`mode` 非空时在会话建立后通过 ACP 会话模式设置通道（`session/set_mode`，参数 `{ sessionId, modeId: mode }`）应用；Agent 未声明或不接受该模式时本轮在派发前失败，任务诊断记 `session_setup_failed` 并记录 `mode`。
- **ACP 权限判定**：评估 `session/request_permission` 前，先把请求体自带的 `params.toolCall`（`kind`、`title`、`locations`）与先前 `session/update` 按 `toolCallId` 缓存的信息合并；请求体自带可判定字段即可直接评估，不因缺少前置缓存拒绝。路径归属以 `cwd` 的真实路径为基准校验，目标文件尚不存在时对最近已存在祖先目录做 `realpath` 后拼接剩余路径段，防御符号链接越界。四档规则如下：

| `permission_mode` | 只读类（`read`、`search`、`think`） | 文件变更类（`edit`、`delete`、`move`） | 命令执行（`execute`） | 其他（`fetch`、`other`、缺失 `kind`） |
| - | - | - | - | - |
| `readonly` | 自动 `allow_once`（无则 `allow_always`） | 自动 `reject_once` | 自动 `reject_once` | 自动 `reject_once` |
| `workspace-write` | 自动 `allow_once`（无则 `allow_always`） | `locations` 非空且全部位于 `cwd` 内则 `allow_once`，否则 `reject_once` | 自动 `allow_once`（明显越界破坏性命令如递归删除根目录除外，命中则 `reject_once`） | 携 `locations` 且存在越出 `cwd` 的路径则 `reject_once`，否则 `allow_once` |
| `full-auto` | 自动选中 `allow_once`（无则 `allow_always`） | 同左 | 同左 | 同左 |
| `on-request` | 自动 `allow_once` | `locations` 非空且全部位于 `cwd` 内自动 `allow_once`；否则挂起等待 Bunny 审批 | 挂起等待 Bunny 审批 | 挂起等待 Bunny 审批（缺失 `locations` 的文件变更同样挂起） |

自动拒绝时选项回退顺序：`reject_once` → `reject_always` → `{ outcome: { outcome: "cancelled" } }`。`on-request` 挂起项进入内存 `PermissionCoordinator`，默认兜底超时 `300000` ms，超时自动按 `reject_once` 结算；任务取消或子进程退出时所有挂起项立即以 `{ outcome: { outcome: "cancelled" } }` 结算并清理定时器。`acp_respond_permission` 的决策映射：优先匹配与 `decision` 同 `kind` 的选项；`allow_always` 无匹配时回退 `allow_once`，`allow_once` 无匹配时回退 `allow_always`，`reject_always` 无匹配时回退 `reject_once`，`reject_once` 无匹配时回退 `reject_always`；仍无匹配或 `decision === "cancel"` 时返回 `{ outcome: { outcome: "cancelled" } }`。
- **取消**：`cancel()` 发送 `session/cancel` 通知，预标记当前 turn 未完成 tool call 为 `cancelled`，并对所有待处理权限请求回 `cancelled`；等待 prompt 响应至多宽限期（默认 `10000` ms，可由可选配置 `cancel_grace_ms` 覆盖，范围 `1000..300000`）。宽限期内 Agent 以 stopReason `cancelled` 确认时返回 `{ cancelled: true, forcedCancel: false }`；宽限期届满或 Agent 未确认时终止本插件拥有的整个子进程树并返回 `{ cancelled: true, forcedCancel: true }`；进程退出无法确认时返回 `{ cancelled: false, forcedCancel: true }` 并由上层记 `unknown`。

### 3.3 CodexDriver

CodexDriver 适配 Codex CLI 非交互 `codex exec --json` 的 JSONL 事件流，将其翻译为与 AcpDriver 相同的 Session、Turn、Event、Cancel 语义。

**权限模式到沙箱参数映射**：

| `permission_mode` | `--sandbox` 参数 | 诊断 |
| - | - | - |
| `readonly` | `read-only` | 无回退 |
| `workspace-write` | `workspace-write` | 无回退 |
| `full-auto` | `danger-full-access` | 无回退 |
| `on-request` | `workspace-write` | 非交互 `codex exec` 无法挂起审批，回退映射为 `workspace-write`，并在 `diagnostics` 中记录 `permission_mode_requested: "on-request"`、`permission_mode_effective: "workspace-write"`、`permission_mode_fallback: true` |

所有模式下 `diagnostics` 均记录 `permission_mode_requested` 与 `permission_mode_effective`；不同时额外置 `permission_mode_fallback: true`。

**启动命令行**（参数数组直接启动，`shell: false`，不经过 shell 拼接）：

- 首轮（`externalSessionId` 为空）：`codex exec --json --skip-git-repo-check -C <cwd> --sandbox <mode> [-m <model>] -`
- 续派（`externalSessionId` 非空）：`codex exec --json --skip-git-repo-check -C <cwd> --sandbox <mode> [-m <model>] resume <external_session_id> -`
- 全局选项 `--json`、`--skip-git-repo-check`、`-C`、`--sandbox`、`-m` 一律位于 `resume` 之前；`-m <model>` 仅在传入 `model` 时出现。
- prompt 经 `flattenPromptBlocksToText()` 转为纯文本后以 UTF-8 写入子进程 stdin，随即关闭 stdin。`text` 原样拼接；`resource_link` 格式化为 `[Resource: <name 或 uri>] (<uri>)`；`image`/`resource` 因 Codex 非交互纯文本通道不支持而返回 `unsupported_prompt_block`。`mode` 对 Codex 不生效，传入时在 `diagnostics` 记录 `mode_ignored: true`。

**JSONL 事件映射**：

| Codex JSONL 事件 | 归一化输出 | 规则 |
| - | - | - |
| `thread.started` | `external_session_id` | 读取 `thread_id`，经 `onSessionId` 上报 |
| `item.started` 且 `item.type` 为 `command_execution`、`file_change`、`mcp_tool_call`、`web_search` | `tool_call` | `toolCallId = item.id`；`kind` 依次映射 `execute`、`edit`、`other`、`fetch`；`status: "in_progress"`；`title` 取命令摘要或文件路径 |
| `item.updated` / `item.completed` 且 `item.type === "agent_message"` | `agent_message_chunk` | 按 `item.id` 记录已发射字符长度，只发射新增后缀，避免同一文本重复拼接 |
| `item.updated` / `item.completed` 且 `item.type === "reasoning"` | `agent_thought_chunk` | 同增量后缀规则 |
| `item.completed` 且 `item.type` 为 `command_execution`、`file_change`、`mcp_tool_call`、`web_search` 或其他工具项 | `tool_call` 与 `tool_call_update` | 若之前已有同 ID 的 `item.started`，只发 `tool_call_update`；否则先补发 `tool_call` 再发 `tool_call_update`。`status` 为 `failed` 或 `completed`，保留 `exit_code`、`aggregated_output` 摘要或变更路径列表 |
| `turn.completed` | `usage_update` + `end_turn` | 提取 `input_tokens`、`cached_input_tokens`、`output_tokens` 发 `usage_update`；随后 `end_turn`，`stopReason = "end_turn"`，turn 终态 `completed` |
| `turn.failed` 或 `error` | `auth_required` 或 `agent_error` | 提取错误消息；匹配登录/凭据特征 `/api[_ -]?key|unauthorized|authentication|login|401/i` 时归类 `auth_required`，否则 `agent_error`；turn 终态 `failed`，`stop_reason = null` |

- stdout 按 `\n` 流式切分，非 JSON 杂讯行忽略并写入有界诊断缓冲；单行 `JSON.parse` 失败不导致进程崩溃。
- 取消：Codex 非交互模式无协议级取消通道，`cancel()` 设置取消标志后先温和终止，若在 `graceMs`（默认 `3000` ms）内未退出则强制回收整个进程树，返回 `{ cancelled: true, forcedCancel: true }`。
- 进程非主动取消的非零退出且未收到 `turn.completed` 时，turn 终态 `failed`，`error.code` 为 `agent_error` 或 `process_exited`，`diagnostics` 保留退出码与限长脱敏的 `stderr_summary`。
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
| `executable_not_found` | 自定义命令未在 PATH 或指定路径找到 | false |
| `agent_not_found` | `agent_id` 未命中内置探针、配置覆盖或缓存 | false |
| `invalid_cwd` | `cwd` 非字符串、不存在、不是目录或不可访问 | false |
| `unsupported_prompt_block` | 内容块类型、结构或 Agent 能力不支持 | false |
| `unsupported_driver` | `driver` 不是 `acp` 或 `codex` | false |
| `config_invalid` | 可选 `config.json` 存在但 JSON 或 schema 非法 | false |
| `task_not_found` | 指定 `task_id` 不存在 | false |
| `task_busy` | 任务已有活跃 turn；`details` 附 `active_turn_id` 与 `pending_permissions` | true |
| `task_resume_confirmation_required` | 任务为 `interrupted`、`unknown` 或曾 `forced_cancel`，需要显式 `force_resume: true`；`details` 附 `task_id`、`external_session_id`、`state`、`forced_cancel`、`last_turn_summary` | false |
| `external_session_id_missing` | 需要恢复但任务没有非空 `external_session_id` | false |
| `permission_request_not_found` | 指定 `task_id` 与 `request_id` 无挂起权限请求 | false |

- 任务已创建并落盘后，运行期结果（包括外部 Agent 鉴权失败、协议失败、会话不可恢复、超时、取消、中断）通过 `ok: true` 的任务状态与诊断字段表达，不使用工具失败信封；这些运行期诊断错误码固定包含 `auth_required`、`agent_error`、`process_exited`、`session_unresumable`、`session_setup_failed`、`protocol_version_unsupported`、`request_timeout`、`spawn_failed`。
- 任务与 turn 的 `state` 取值固定为：进行中 `starting`、`running`、`waiting_permission`、`cancelling`；终态 `completed`、`cancelled`、`failed`、`interrupted`、`unknown`。工具返回的 `state` 等于任务记录 `lifecycle_state`，并等于最新 turn 的 `state`。
- 所有 `wait_ms` 为整数毫秒，越界或非整数返回 `invalid_params`；等待超时返回当前快照且不视为错误。所有同步等待上限严格小于 MCP 声明的 `120000` ms 超时。
- 所有字段名在工具面固定使用 snake_case；除明确说明外，缺省的可选字段按各工具所述默认值生效。

### 4.2 `acp_discover_agents`

输入字段固定为：

| 字段 | 类型 | 默认 | 说明 |
| - | - | - | - |
| `refresh` | boolean 可选 | `false` | `true` 时忽略探测缓存强制重新探测全部内置项并重写缓存 |
| `custom_agent` | object 可选 | 无 | `{ id?: string, driver?: "acp" \| "codex", command: string, args?: string[] }`；现场探测自定义命令，`command` 必填非空，`id` 缺省按 2.3 节规则派生，`driver` 缺省 `acp`，`args` 缺省 `[]` |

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

`AgentProbeSnapshot` 字段：`id`、`driver`、`command`、`args`、`resolved_path`（string 或 null）、`installed`（bool）、`available`（bool）、`reason`（`null`、`executable_not_found` 或 `probe_failed`）、`version`（string 或 null）、`capabilities`（对象或 null）、`auth_status`（`ready`、`auth_required`、`unknown`）、`auth_methods`（string 数组，缺省 `[]`）、`source`（`builtin`、`config`、`custom`）、`error_message`（限长脱敏 string 或 null）。`available_ids` 为 `available === true` 的条目 `id` 列表。

### 4.3 `acp_dispatch`

输入字段固定为：

| 字段 | 类型 | 默认 | 约束与说明 |
| - | - | - | - |
| `agent_id` | string 可选 | 无 | 新建任务时指定内置探针、配置覆盖或缓存中的 Agent ID；传 `task_id` 时为非法字段 |
| `command` | string 可选 | 无 | 新建任务时直接指定启动命令；与 `agent_id` 同时提供时 `command` 作为启动入口，`agent_id` 仅作为任务记录标识 |
| `args` | string[] 可选 | 无 | 配合 `command` 的启动参数，元素必须为字符串；默认 `[]` |
| `driver` | `"acp"` \| `"codex"` 可选 | 无 | 自定义启动时缺省 `acp`；引用 `agent_id` 时缺省取该 Agent 探测记录的 `driver` |
| `task_id` | string 可选 | 无 | 传入时表示对既有任务续派新一轮 turn；缺省表示新建任务并生成 `ct_<uuid>` |
| `resume_session_id` | string 可选 | 无 | 仅新建任务可用：以已知外部 `session_id` / `thread_id` 直接附着并恢复，不调用 `session/new` 或首轮 `thread.started` 创建 |
| `force_resume` | boolean 可选 | `false` | 仅续派有效：允许在任务为 `interrupted`、`unknown` 或 `cancelled` 且 `forced_cancel === true` 时显式复用原 `external_session_id` 恢复 |
| `cwd` | string 可选 | 新建取插件进程当前工作目录；续派沿用任务记录 `cwd` | 非空字符串，解析真实路径后必须存在、为目录且可访问；续派显式传值时其真实路径必须与任务记录 `cwd` 相同，否则 `invalid_params` |
| `prompt` | string \| ContentBlock[] | 无（必填） | 字符串须去除首尾空白后非空；数组须非空并按 3.1 节校验内容块，不符合驱动/能力时返回 `unsupported_prompt_block` |
| `permission_mode` | `"readonly"` \| `"workspace-write"` \| `"full-auto"` \| `"on-request"` | 新建 `workspace-write`；续派沿用任务当前值 | 续派显式传值时覆盖并持久化到任务映射 |
| `model` | string 可选 | 无 | 新建存入任务记录；续派传值时覆盖并持久化，省略时沿用任务已存值；可空字符串视为 null |
| `mode` | string 可选 | 无 | 同上；AcpDriver 应用于会话模式，CodexDriver 记录 `mode_ignored: true` |
| `wait_ms` | integer 可选 | `25000` | 范围 `0..90000`；控制在本次调用内同步等待的毫秒数，`0` 表示派发起始后立即返回 |
| `metadata` | object 可选 | 无 | 仅允许键 `bunny_item_id`、`bunny_task_id`、`idempotency_key`，值均为非空字符串（可选或 null）；未知键返回 `invalid_params`。续派提供时按提供的键覆盖，未提供的键保留原值 |

**模式与校验顺序**：

1. 入参结构、范围、互斥规则与 prompt 结构校验在任何任务记录变更前完成；失败返回 `ok: false`，不创建任务、不启动进程。
2. 新建模式（无 `task_id`）：按 `command`（或缓存/配置的 `agent_id` 启动定义）与可执行解析器确定启动计划；`agent_id` 与 `command` 都未提供返回 `agent_not_found`；`cwd` 校验失败返回 `invalid_cwd`。生成新 `task_id` 与 `turn_id`，初始状态 `starting`，创建任务记录后按驱动约定建立新会话或恢复 `resume_session_id`。
3. 续派模式（有 `task_id`）：任务不存在返回 `task_not_found`；续派传入 `agent_id`、`command`、`args`、`driver`、`resume_session_id` 任一字段返回 `invalid_params`。任务状态为 `starting`、`running`、`waiting_permission` 或 `cancelling` 时返回 `task_busy`（`details` 含 `active_turn_id` 与 `pending_permissions`）。
4. 续派恢复资格：任务存在非空 `external_session_id` 时，`completed`、`cancelled`（`forced_cancel !== true`）与 `failed` 可直接续派（`force_resume` 可省略，传 `true` 同样合法且无额外副作用）；`interrupted`、`unknown` 或 `cancelled` 且 `forced_cancel === true` 时，仅在传入 `force_resume: true` 后允许继续，未传时返回 `task_resume_confirmation_required`。任何需要恢复但任务 `external_session_id` 为空的续派（含 `force_resume: true` 遇到空映射）返回 `external_session_id_missing`。
5. 续派执行：复用任务记录映射（`agent_id`、`driver`、`cwd`、`external_session_id`，按需更新 `permission_mode`/`model`/`mode`/`metadata`），创建新 turn（`turn_index` 递增）并将状态置 `starting`；同任务子进程与连接仍存活时直接复用，否则调用驱动按 `external_session_id` 恢复（ACP `session/resume` 或 `session/load`，Codex `resume <thread_id>`）。
6. 派发后调用驱动 `runTurn`；收到 `onChildSpawned` 写回 `active_child: { pid, started_at, command }`；收到 `onSessionId` 写回 `external_session_id`；权限挂起时状态置 `waiting_permission`；取消时置 `cancelling`；终态置 `completed`/`cancelled`/`failed`/`unknown`，清空 `active_child`、`active_turn_id` 并原子落盘该轮历史摘要。

**`wait_ms` 等待与返回**：

- 派发受理后最多阻塞 `wait_ms`。等待期间若进入终态、`waiting_permission`，或到达 `wait_ms` 截止，立即返回。
- 返回 `ok: true`，字段固定为：`task_id`、`turn_id`、`external_session_id`（string 或 null，新会话尚未建立时为 null）、`state`、`stop_reason`（string 或 null）、`pending_permissions`（数组，无挂起时为 `[]`）、`next_cursor`（当前内存事件游标整数，初始为 `0`）、`error`（任务诊断错误对象或 null）、`timed_out`（boolean，等待到期且未进入终态/挂起唤醒时为 true，否则 false）。
- 当 `state` 为 `running`/`starting`/`cancelling`：额外返回 `partial_output_text`（当前内存已拼接文本）；未产生输出时为 `""`。
- 当 `state` 为 `waiting_permission`：额外返回 `pending_permissions` 条目（见 4.5 节）与 `partial_output_text`。
- 当 `state` 为终态（`completed`/`cancelled`/`failed`/`interrupted`/`unknown`）：额外内联完整结果字段 `output_text`、`truncated`、`next_result_cursor`、`tool_calls_summary`、`usage`、`diagnostics`；`output_text` 默认内联前 `32000` 字符，超出时 `truncated: true` 并通过 `next_result_cursor` 供 `acp_inspect` 续读。
- 运行期失败（如 `auth_required`、`session_unresumable`、`agent_error`）同样以 `ok: true` 返回终态字段，`error` 携带 `{ code, message, retryable, details }`，`diagnostics` 含 `error_class`、`stderr_summary`、`phase` 等。

### 4.4 `acp_inspect`

输入字段固定为：

| 字段 | 类型 | 默认 | 说明 |
| - | - | - | - |
| `task_id` | string 可选 | 无 | 查询单任务详情；省略时必须提供 `list_history: true` |
| `list_history` | boolean 可选 | `false` | 省略 `task_id` 且为 `true` 时返回历史任务摘要列表；与 `task_id` 同时提供时以单任务详情为准，不返回历史列表 |
| `limit` | integer 可选 | `20` | 范围 `1..100`；控制历史列表条数与事件返回条数上限 |
| `wait_ms` | integer 可选 | `0` | 范围 `0..90000`；任务非终态时最多等待指定毫秒直到状态变化、进入 `waiting_permission`、产生新事件或挂起权限变化 |
| `include_events` | boolean 可选 | `false` | 为 `true` 时附带内存事件缓冲中 `cursor > after_cursor` 的增量事件 |
| `after_cursor` | integer 可选 | `0` | 范围 `>= 0`；事件游标，只返回 `cursor > after_cursor` 的事件 |
| `include_result` | boolean 可选 | `true` | 为 `true` 时附带最新 turn 的结果分页对象 |
| `result_cursor` | string 可选 | `"0"` | 结果字符偏移游标，取自上次返回的 `next_result_cursor`；非法格式返回 `invalid_params` |
| `max_chars` | integer 可选 | `32000` | 范围 `1..60000`；单页 `output_text` 最大字符数 |

**列表模式**：`task_id` 省略且 `list_history: true`。返回 `ok: true`、`tasks: [TaskSummary...]`（按 `updated_at` 倒序，最多 `limit` 条；单个损坏的任务 JSON 文件记录 stderr 告警并跳过）。`wait_ms` 在列表模式忽略。

**详情模式**：`task_id` 存在，不存在返回 `task_not_found`。返回 `ok: true`，字段固定为：

- `timed_out`（等待到期未发生目标变化时为 true，否则 false）
- `task`：`TaskSummary` 对象，字段固定为 `task_id`、`agent_id`、`driver`、`cwd`、`external_session_id`、`state`、`permission_mode`、`model`、`mode`、`metadata`（含三个可空键）、`active_child`（`{ pid, started_at, command }` 或 `null`）、`active_turn_id`、`latest_turn_id`、`forced_cancel`（bool）、`last_error`（对象或 null）、`created_at`、`updated_at`、`turns`（`TurnSummary[]`，每项含 `turn_id`、`turn_index`、`state`、`stop_reason`、`error`、`diagnostics`、`forced_cancel`、`started_at`、`completed_at`）。
- `pending_permissions`：数组，始终返回；条目字段固定为 `request_id`、`task_id`、`turn_id`、`tool_call_id`、`kind`、`title`、`locations`、`available_decisions`（每项 `{ option_id, kind, name }`）、`created_at`。
- `events`（仅 `include_events: true` 时出现）：`{ events: [{ cursor, turn_id, seq, kind, payload, created_at }], next_cursor, has_more }`。事件仅来自内存缓冲；历史终态任务或缓冲区已释放时 `events: []`、`next_cursor` 等于 `after_cursor`、`has_more: false`。
- `result`（仅 `include_result: true` 时出现）：`{ final, turn_id, state, stop_reason, output_text, result_cursor, next_result_cursor, has_more, truncated, tool_calls_summary, usage, diagnostics, error }`。非终态时 `final: false`、`output_text` 为当前内存部分输出（按 `max_chars` 分页）、`has_more` 表示是否还有未返回字符；终态时 `final: true`，`output_text` 从任务记录的 `output_text` 按 `result_cursor`/`max_chars` 切片，`has_more` 与 `next_result_cursor` 指示后续分页，`tool_calls_summary`、`usage`、`diagnostics`、`error` 取自该轮摘要。
- 当任务非终态且 `wait_ms > 0` 时等待：进入终态、进入 `waiting_permission`、产生新事件或挂起权限集合变化即提前返回；超时仅置 `timed_out: true` 并返回当前快照，不报错。

### 4.5 `acp_respond_permission`

输入字段固定为：

| 字段 | 类型 | 约束 |
| - | - | - |
| `task_id` | string 必填 | 目标任务 ID；不存在或已终态时按无挂起处理 |
| `request_id` | string 必填 | `pending_permissions[].request_id` |
| `decision` | `"allow_once"` \| `"allow_always"` \| `"reject_once"` \| `"reject_always"` \| `"cancel"` 必填 | 按 3.2 节同向回退规则映射到 Agent 选项；`cancel` 结算为 `cancelled` outcome |
| `wait_ms` | integer 可选 | 默认 `0`，范围 `0..90000`；决策下发后是否在本调用内等待任务状态变化或终态 |

语义与返回：

- 在内存挂起表中按 `task_id` + `request_id` 定位条目；不存在（含已被响应、已取消、任务终态、Codex 任务）返回 `ok: false` + `permission_request_not_found`。
- 定位成功后立即从挂起表移除、清理兜底定时器、向 Agent 返回选定选项或 `cancelled` outcome；若该任务已无挂起项且原状态为 `waiting_permission`，状态恢复为 `running` 并唤醒等待者。
- 重复调用同一 `request_id` 返回 `permission_request_not_found`。
- 返回 `ok: true`，字段固定为 `task_id`、`request_id`、`applied: true`、`state`、`timed_out`、`pending_permissions`、`next_cursor`。`wait_ms` 等待规则同 `acp_inspect`：状态变化、进入终态、出现新的挂起请求或超时即返回。终态时内联与 `acp_dispatch` 相同的终态结果字段（`output_text`、`truncated`、`next_result_cursor`、`stop_reason`、`tool_calls_summary`、`usage`、`diagnostics`、`error`）；非终态时附 `partial_output_text`。

### 4.6 `acp_cancel`

输入字段固定为：

| 字段 | 类型 | 约束 |
| - | - | - |
| `task_id` | string 必填 | 目标任务 ID |
| `reason` | string 可选 | 简短取消原因，写入该轮 `diagnostics.cancel_reason` |

语义与返回：

- 任务不存在返回 `ok: false` + `task_not_found`。
- 任务已处于终态（`completed`/`cancelled`/`failed`/`interrupted`/`unknown`）：无副作用 no-op，返回 `{ ok: true, task_id, accepted: false, already_terminal: true, state }`。
- 任务有活跃 turn：立即将状态置 `cancelling`，同步取消该任务所有挂起权限请求（以 `cancelled` outcome 结算并清理定时器），调用驱动 `cancel`，工具立即返回 `{ ok: true, task_id, accepted: true, already_terminal: false, state: "cancelling" }`，不阻塞等待宽限期。后台继续收敛：Agent 以 `stop_reason: "cancelled"` 确认时终态 `cancelled` 且 `diagnostics.forced_cancel = false`；宽限期届满或驱动强制回收进程树成功时终态 `cancelled` 且 `diagnostics.forced_cancel = true`；进程退出无法确认时终态 `unknown`。终态与诊断通过 `acp_inspect` 读取。
- 任务已处于 `cancelling`：重复调用幂等返回 `{ ok: true, task_id, accepted: true, already_terminal: false, state: "cancelling" }`，不重复发送取消或重启宽限期。
- 任务同时有挂起权限请求时，取消必须优先结算权限请求，严禁留下悬空 Promise 或定时器。

## 5. 极简存储分层（内存运行态 + 单任务轻量 JSON 历史记录）

### 5.1 宿主前提与分层职责

- **宿主前提**：Bunny 全局唯一单实例运行本插件；外部 Coding CLI 自身已在本地存储中持久化完整会话上下文。v2 不提供跨进程排他锁协议。
- **内存态（`Map`，流式输出期间零磁盘写入）**：
  - 活跃运行时表：按 `task_id` 保存 driver 实例、子进程句柄与连接、当前 turn 的拼接状态（`currentOutputChunks: string[]`、`toolCallsMap: Map`）以及取消上下文。
  - 事件缓冲：`activeEventsByTask: Map<task_id, Array<{ cursor, turn_id, seq, kind, payload, created_at }>>`；`cursor` 在插件进程生命周期内对每个任务单调递增，从 1 开始；每任务内存最多保留最近 500 条事件，供 `acp_inspect` 增量读取；终态任务的历史事件在缓冲区释放后不再可读。
  - 挂起权限表：键为 `${task_id}:${request_id}`，值为待审批快照与 Promise 结算器；仅保存于内存，响应、取消或进程退出即删除。
- **落盘态**：仅 `<data-dir>/tasks/<task_id>.json`、`<data-dir>/discovery-cache.json`、可选 `<data-dir>/config.json` 与插件自身 stderr 结构化日志。不创建 `state.json`、`events/`、`turns/`、`results/`、`bindings` 账本或 `.owner.lock`。

### 5.2 单任务轻量 JSON 历史记录

- 一个任务一个文件：`<data-dir>/tasks/<task_id>.json`。`task_id` 在拼入文件名前必须通过白名单 `[a-zA-Z0-9_-]` 校验，防止路径穿越。
- **原子写入**：写同目录临时文件 `<file>.<pid>.tmp`，再以 `fs.renameSync` 原子重命名覆盖目标文件；文件为 UTF-8 无 BOM JSON。
- **写盘时机**：仅在关键生命周期节点写入（创建任务、获得 `external_session_id`、登记或清空 `active_child`、turn 进入终态或启动恢复判定 `interrupted`）；流式输出期间（每收到一条 chunk/事件）严禁写盘。
- 任务记录结构固定为：

```json
{
  "schema_version": 2,
  "task_id": "ct_<uuid>",
  "agent_id": "opencode",
  "driver": "acp",
  "cwd": "<absolute-real-path>",
  "external_session_id": "sess_123",
  "permission_mode": "workspace-write",
  "model": null,
  "mode": null,
  "forced_cancel": false,
  "metadata": {
    "bunny_item_id": null,
    "bunny_task_id": null,
    "idempotency_key": null
  },
  "active_child": null,
  "active_turn_id": null,
  "latest_turn_id": "turn_<uuid>",
  "last_error": null,
  "created_at": "2026-12-19T00:00:00.000Z",
  "updated_at": "2026-12-19T00:00:05.000Z",
  "lifecycle_state": "completed",
  "turns": [
    {
      "turn_id": "turn_<uuid>",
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

- 顶层固定字段：`schema_version`（恒为 `2`）、`task_id`、`agent_id`、`driver`、`cwd`、`external_session_id`、`permission_mode`、`model`、`mode`、`forced_cancel`（镜像最新 turn 的 `diagnostics.forced_cancel`，无取消史为 `false`）、`metadata`（固定含 `bunny_item_id`、`bunny_task_id`、`idempotency_key` 三个可空键）、`active_child`、`active_turn_id`、`latest_turn_id`、`last_error`、`created_at`、`updated_at`、`lifecycle_state`、`turns`。
- 会话映射字段固定为 `agent_id`、`driver`、`cwd`、`external_session_id`、`permission_mode`（`external_session_id` 在首个外部会话建立前为 `null`）。
- `turns[]` 每项保存该轮完成后的历史摘要，固定字段：`turn_id`、`turn_index`（从 1 递增）、`prompt`（提交时的字符串或内容块数组原样）、`state`、`stop_reason`、`output_text`（无损原文）、`tool_calls_summary`、`usage`、`error`、`diagnostics`、`forced_cancel`、`started_at`、`completed_at`。进行中的 turn 以 `state: "starting"`/`"running"`/`"waiting_permission"`/`"cancelling"` 写入记录，完成后覆盖为终态；结构化诊断字段（`stderr_summary`、`error_message`、`acp_error`、`cancel_reason`）写盘前经脱敏，其余业务字段原样保存。
- `active_child` 固定为 `null` 或 `{ "pid": <number>, "started_at": "<ISO-8601 UTC>", "command": "<string>" }`。仅在子进程启动后登记，turn 正常完成、失败、取消退出时立即置 `null` 并写盘；`active_turn_id` 仅在存在活跃 turn 时非空。
- 不保存流式逐字 chunk 日志、事件数组、幂等 `bindings` 账本、`CreateIdempotencyIndex` 或 `.owner.lock`。

### 5.3 启动恢复与历史列表

- 插件启动并在开始响应业务工具前扫描 `<data-dir>/tasks/*.json`；目录不存在时自动创建。单个损坏的 JSON 文件记录一条插件 stderr 告警并跳过，不阻断服务启动。
- 任一任务记录的 `lifecycle_state` 或最新 turn 的 `state` 属于非终态（`starting`、`running`、`waiting_permission`、`cancelling`）或 `active_child` 非空时，执行孤儿兜底：
  1. 若 `active_child.pid` 存在，按 PID 与进程启动时间校验其确为本插件启动的子进程；身份匹配时终止其整个进程树；身份不匹配（PID 已被系统复用）时不终止任何进程。
  2. 将最新未完成 turn 与任务状态置为 `interrupted`，`stop_reason` 置 `null`，保留已有的 `external_session_id`、`cwd` 与历史输出，在 `diagnostics` 记录 `interrupted_reason: "host_restarted"` 与兜底清理结果，`forced_cancel` 置 `true`，清空 `active_child` 与 `active_turn_id` 后原子落盘。
  3. 不自动续派、不重放 prompt；后续由 Bunny 检查工作区后决定传 `force_resume: true` 恢复或新建任务。
- 历史列表：扫描 `<data-dir>/tasks/*.json`，按 `updated_at` 倒序返回任务摘要，支持 `limit`；不读取外部 Agent 私有存储。

## 6. 无损输出与日志脱敏边界

- **业务输出零篡改**：以下字段原样返回、原样落盘，不经过 `redactText()`、`redactStructuredValue()` 或任何全局字符串替换：
  - `output_text` 与 `acp_inspect`/`acp_dispatch` 返回的结果分页文本；
  - 任务记录中的 `prompt`、transcript 消息正文（`agent_message_chunk`、`agent_thought_chunk`、`user_message_chunk`、`plan` 等事件文本）与工具结果；
  - `tool_calls_summary` 中的工具名称、标题、文件路径、命令文本与输出摘要；
  - `usage`、`stop_reason` 与业务错误文本。
- 正常业务代码中出现的 `const token = lexer.next();`、`api_key = cfg.apiKey`、`secret = ...`、`password = ...` 等标识符与字面量必须完整保留，不得替换为 `[REDACTED]` 或丢弃。
- **脱敏唯一适用范围**：`redactText()` / `redactStructuredValue()` 仅用于插件自身写往 stderr 的结构化日志，以及子进程与错误诊断摘要字段：`diagnostics.stderr_summary`、`diagnostics.error_message`、`diagnostics.acp_error`、`diagnostics.cancel_reason` 与 `error.message` 中的插件诊断文本。
- 脱敏词表不得把 `profile.env`、`config.json` 环境常量或非敏感配置值加入业务文本替换；精确替换项默认空，仅在调用方显式提供凭据型 `extraSecrets` 时用于上述日志/诊断位置。
- 子进程 stderr 仅保留固定大小环形尾部（默认 16 KiB，UTF-8 安全截断），不把 stderr 当协议消息解析；失败诊断中的 `stderr_summary` 脱敏后限长输出。
- 凭据（API Key、Token、Cookie、私钥）由外部 CLI 自行管理，不写入 `config.json` 示例、任务记录、事件缓冲、日志或错误消息；脱敏摘要识别到凭据形态时替换为 `[REDACTED]`，识别不确定时宁少输出不原样泄露。

## 7. 对后续子 Issue 的实施约束

| 子 Issue | 直接引用的 ADR 0002 契约 |
| - | - |
| #25 移除过度脱敏、继承开发环境、放开静态目录限制 | 第 1 节脱敏与执行环境条款；第 2.2 节子进程环境剔除/继承规则；第 6 节无损输出与脱敏边界 |
| #26 跨平台可执行解析与本机 CLI 自动发现 | 第 2 节内置探针表、POSIX/Windows 解析与 shim 安全启动、`discovery-cache.json` 结构与缓存规则；4.2 节 `acp_discover_agents` 输入输出 |
| #27 内存运行态加单任务轻量 JSON 历史记录 | 第 5 节内存 `Map`、`<data-dir>/tasks/<task_id>.json` 结构、原子写、启动恢复与历史列表 |
| #28 统一 AgentDriver 接口与 AcpDriver/CodexDriver | 第 3 节接口签名、内容块能力门控、ACP 会话/权限/取消、Codex 参数顺序与 JSONL 事件映射 |
| #29 任务级动态权限模式与内存挂起审批 | 第 3.2 节四档判定表、选项回退、挂起超时与清理；第 4.5 节 `acp_respond_permission` 契约 |
| #30 收敛为 5 个 v2 核心工具 | 第 4 节五个工具完整输入输出、错误码、`wait_ms` 直出与 `force_resume` 规则；第 5 节任务记录结构 |
| #31 放权导向文档与双轨联调脚本 | 全文术语与工具名；第 1 节与第 4 节字段名；第 2 节探针与双轨能力描述 |

## 8. 参考与关联

- [ADR 0001：首版架构边界（ACP v1）](./0001-v1-architecture.md)
- [ADR 索引](./README.md)
- 父 Epic：[klarkxy/bunny-acp-conductor#23](https://github.com/klarkxy/bunny-acp-conductor/issues/23)
- 本 ADR 对应 Issue：[klarkxy/bunny-acp-conductor#24](https://github.com/klarkxy/bunny-acp-conductor/issues/24)
