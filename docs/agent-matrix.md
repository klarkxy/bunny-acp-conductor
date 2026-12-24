# 双轨 ACP / Codex Agent 兼容矩阵

本文说明 Bunny ACP Conductor 在 v2 的零配置自动发现、标准 `AcpDriver` 与内置非标 `CodexDriver` 双轨支持矩阵、Windows `.cmd` shim 解析、真实 CLI 联调脚本用法与已有实测背景。架构契约见 [ADR 0002](./adr/0002-v2-thin-substrate.md)，工具细节见 [tool-reference.md](./tool-reference.md)，快速上手见 [README](../README.md)。

## 结论摘要

- v2 默认不需要静态 `config.json`：`acp_discover_agents` 自动探测本机内置 CLI，`acp_dispatch` 按 `agent_id` 或直接 `command` + `args` 派发，`acp_inspect` 检查状态与结果，`acp_respond_permission` 处理 `on-request` 挂起审批，`acp_cancel` 取消任务并结算挂起请求。
- 标准 ACP 轨道由 `AcpDriver` 接入 `opencode`、`claude-agent-acp`、`gemini`、`kimi`；非标轨道由 `CodexDriver` 适配 Codex CLI 的非交互 `codex exec --json`。
- Windows 上 npm / pnpm / yarn 生成的 `.cmd` shim 由可执行解析器识别并解包为“当前 Node.js 进程直接启动目标脚本”，无需再手工指向包内原生可执行文件；通用 `.cmd` / `.bat` 通过转义后的 `cmd.exe` 包装启动，`.ps1` 通过 PowerShell 启动。
- `scripts/run-agent-matrix.mjs` 已迁移到 v2 五工具契约与零配置自动发现：未安装或探测不可用的 CLI 标记为 `skipped`，已安装但登录态缺失的 CLI 标记为 `auth_required`，不会误报脚本崩溃，也不代替用户登录。
- 首轮真实 Agent 联调（2026-12-19，v1 工具面）的事实仍可作为 v2 兼容背景参考：OpenCode 1.19.0 与 Claude Agent ACP 0.85.1 通过当时的规定场景；Gemini CLI 0.68.0 与 Kimi Code CLI 2.4.1 在 `session/new` 返回认证要求，映射为 `auth_required`。本次文档与脚本升级没有重新执行真实 CLI 联调，详见下文“已实测背景”。

## 双轨支持矩阵

| `agent_id` | 驱动 | 内置探测命令 | 外部会话建立 | 续派恢复 | `prompt` 能力 | 权限模式处理 |
| - | - | - | - | - | - | - |
| `opencode` | `acp` | `opencode acp` | ACP `session/new` | 按能力优先 `session/resume`，仅 `-32601` 且支持 `loadSession` 时回退 `session/load` | `text`、`resource_link` 始终允许；`image`、`resource` 按 Agent 协商能力 | `provider/model` 解析（支持唯一无前缀名匹配）；ACP `session/request_permission` 按四档 `permission_mode` 判定，不自动放行 |
| `claude-agent-acp` | `acp` | `claude-agent-acp` | ACP `session/new` | 同上 | 同上 | 经 `configOptions` 或 `session/set_model` 设置模型、经 `session/set_mode` 设置模式；不发送 `bypassPermissions`；遵守四档 `permission_mode` |
| `gemini` | `acp` | `gemini --acp` | ACP `session/new` | 同上 | 同上 | 运行期在版本明确 `< 0.33.0` 时将 `--acp` 适配为 `--experimental-acp`；会话与配置鉴权失败如实映射 `auth_required`；遵守四档 `permission_mode` |
| `kimi` | `acp` | `kimi acp` | ACP `session/new` | 同上 | 同上 | 选模型后按回执刷新 `configOptions`（含每模型 `thinking` 选项）；不强制切 `yolo`；遵守四档 `permission_mode` |
| `codex` | `codex` | `codex --version`（版本探测，不验证登录） | `codex exec --json` 并从 `thread.started` 读取 `thread_id` | `codex exec ... resume <thread_id> -` | 仅 `text` 与 `resource_link`；`image`、`resource` 返回 `unsupported_prompt_block` | 映射到 `--sandbox`：`readonly` → `read-only`，`workspace-write` → `workspace-write`，`full-auto` → `danger-full-access`；`on-request` 非交互回退为 `workspace-write` 并写 `diagnostics.permission_mode_fallback` |

### 探测与认证状态

- 探测缓存位于 `<data-dir>/discovery-cache.json`，默认有效期 10 分钟；需要刷新时调用 `acp_discover_agents({ refresh: true })`。
- 可执行解析失败记录 `installed: false`、`available: false`、`reason: "executable_not_found"`；可执行但握手失败或超时记录 `installed: true`、`available: false`、`reason: "probe_failed"`。
- `auth_status` 取值固定为 `ready`、`auth_required`、`unknown`。ACP 握手成功但无法确认登录态时记 `unknown`；Codex 版本探针固定记 `unknown`。它不是权威登录校验，真实登录失败会在任务终态以 `auth_required` 返回。
- 使用未内置的 CLI 时，可在 `acp_discover_agents` 传 `custom_agent` 现场探测，或在 `acp_dispatch` 中直接传 `command` + `args`（可选 `driver`）。可选 `config.json` 可覆盖内置探针或追加 Agent，详见 README 的“高级可选自定义覆盖”。

## Windows 可执行解析与 `.cmd` shim

v2 的可执行解析器以 `shell: false` 安全启动命令，各平台统一返回解析路径、启动参数与 `shimType`：

| 形态 | `shimType` | 启动方式 |
| - | - | - |
| 原生可执行文件（Windows `.exe` / `.com`，POSIX 可执行文件） | `native` | 直接以解析到的路径与参数启动。 |
| npm / pnpm / yarn `.cmd` shim | `npm-node-shim` | 读取 `.cmd` 模板，识别 `%~dp0` 或 `%dp0%` 后引用 `node_modules/...` 下 `.js` / `.mjs` / `.cjs` 入口的包装；替换目录后以 `process.execPath` 直接启动目标脚本，绕开 `cmd.exe` 并上报真实子进程 PID。 |
| 通用 `.cmd` / `.bat` | `cmd-wrapper` | 使用 `ComSpec` 与转义后的参数行，按 `cmd.exe /d /s /c "<...>"` 启动；拒绝包含回车、换行或 NUL 的输入。 |
| 显式 `.ps1` | `ps1-wrapper` | 定位 `pwsh.exe` 或 `powershell.exe`，以 `-NoProfile -NonInteractive -ExecutionPolicy Bypass -File` 启动；参数包含换行或回车时拒绝。 |

Windows 搜索顺序按 `PATH`（或 `Path`）分割，扩展名不区分大小写，读取 `PATHEXT`（缺失时默认 `.exe`、`.com`、`.cmd`、`.bat`）。同目录优先 `.exe` / `.com`，其次 `.cmd` / `.bat`；不会隐式把当前工作目录置于 `PATH` 之前。因此 `agent_id: "opencode"` 或配置中直接写 `command: "opencode"` 在 Windows 上也能解析到 npm 全局 shim 并安全启动。

## 联调脚本 `scripts/run-agent-matrix.mjs`

脚本只依赖本机已安装的 CLI 与仓库运行时，不安装插件、不修改 MiniMax Code 配置、不创建 release/tag，也不代替用户登录。

### 运行方式

```powershell
node scripts/run-agent-matrix.mjs --out <结果目录>\matrix.json
node scripts/run-agent-matrix.mjs --out <结果目录>\matrix.json --only opencode,codex
node scripts/run-agent-matrix.mjs --out <结果目录>\matrix.json --cwd <工作区父目录> --timeout-ms 90000
```

- `--out` 必填，写入结构化 JSON 报告。
- `--only` 可选，逗号分隔的 `agent_id` 过滤列表；未发现的 ID 也会以 `skipped`（`not_discovered`）写入报告。
- `--cwd` 可选，指定工作区父目录；脚本仍为每个 Agent 在临时根目录下创建独立 `workspaces/<agent_id>/`。
- `--timeout-ms` 可选，默认 `90000`，控制每个任务等待终态或审批的总窗口。

### 执行链路

1. 启动一个临时数据目录上的 `ConductorRuntime`，调用 `acp_discover_agents({ refresh: true })` 枚举内置与可选配置中的 CLI。
2. 对每个已安装且可用的 Agent：
   - `lifecycle`：`acp_dispatch` 以 `agent_id` 新建任务并等待终态；`acp_inspect` 读取任务摘要、事件与结果；用相同 `metadata.idempotency_key` 再派发验证同任务命中；`acp_inspect({ list_history: true })` 验证历史；再以 `task_id` 调 `acp_dispatch` 做第二轮续派并检查 `external_session_id` 保持一致。
   - `restore`：关闭并重新打开同一数据目录上的 runtime（模拟宿主重启后的任务记录恢复），再以 `task_id` 续派观察 `session/load`（ACP）或 `resume <thread_id>`（Codex）是否恢复同一外部会话。
   - `cancel`：派发长文本任务后调用 `acp_cancel`，记录受理状态、是否已经终态、最终终态与 `forced_cancel`。
   - `permission`：ACP Agent 使用 `permission_mode: "on-request"` 派发需要 shell 工具的短任务；若进入 `waiting_permission`，读取 `pending_permissions` 并通过 `acp_respond_permission` 下发决定（首条 `allow_once`，后续 `reject_once`），随后用 `acp_inspect` 跟踪终态。Codex 使用 `on-request` 派发纯文本任务，验证 `diagnostics.permission_mode_fallback`、挂起数为 0，并验证 `acp_respond_permission` 返回 `permission_request_not_found`。
3. 未安装或探测不可用的条目直接写入 `status: "skipped"` 与 `skip_reason`；派发任务终态错误为 `auth_required` 的 Agent 写入 `status: "auth_required"`，不继续场景且不误报崩溃。
4. 结束前关闭 runtime、记录受管进程计数、删除临时数据目录与工作区。报告中的路径经 home/临时目录替换，错误与预览经脱敏并限长；不保存 token、凭据或原始日志。

### 报告结构

| 字段 | 说明 |
| - | - |
| `schemaVersion`、`startedAt`、`finishedAt`、`node`、`platform` | 报告元数据。 |
| `options` | 本次运行的 `timeoutMs` 与 `only` 过滤。 |
| `discovery` | `discovered_at`、`from_cache`、`available_ids` 与脱敏后的 Agent 列表（不含本机绝对路径）。 |
| `summary` | `discovered`、`passed`、`skipped`、`auth_required`、`failed` 计数。 |
| `agents[]` | 每个 Agent 的 `id`、`name`、`driver`、`source`、`installed`、`available`、`version`、`auth_status`、`status`（`passed` / `skipped` / `auth_required` / `failed`）、`skipped`、`skip_reason`、`auth_required`、`scenarios` 与 `error`。 |
| `tracked_processes_after_close`、`cleanup` | 关闭 runtime 后的受管进程计数与临时目录清理结果。 |

`status: "passed"` 表示 `lifecycle` 的创建与二轮续派都到达 `completed`；其他场景的详细观察仍记录在 `scenarios` 中供排查。

## 已实测背景（2026-12-19，v1 工具面）

以下事实来自首轮真实 Agent 联调，用于说明各 CLI 的协议能力、登录边界与权限行为差异；v2 文档升级没有重新运行真实 CLI 联调，目标机器上的最新结论以 `scripts/run-agent-matrix.mjs` 生成的报告为准。

| Agent | 版本 | 当时的探测与登录情况 | 结果 |
| - | - | - | - |
| OpenCode | 1.19.0 | npm 全局包；本机已有登录，默认配置可用 | 通过创建、状态/事件、结果、续派、重启后续派、取消与权限场景；shell 与写文件场景中 Agent 直接执行工具，未向 Client 发 `session/request_permission`。 |
| Claude Agent ACP | 0.85.1 | 沿用本机 Claude Code 已有登录；默认模型在局部网关不可用时通过 `env` 选择可用模型别名 | 通过同类场景；edit 场景发出 `session/request_permission` 并遵守当时的默认拒绝策略，文件未创建。 |
| Gemini CLI | 0.68.0 | 握手成功；OAuth 凭据存在但 `session/new` 被服务端拒绝（返回 JSON-RPC `-32000`） | 映射为 `auth_required`，未计入通过矩阵；未尝试登录或修改账号配置。 |
| Kimi Code CLI | 2.4.1 | 握手成功；`session/new` 返回认证要求 `Authentication required`，本机 provider 无可用凭据 | 映射为 `auth_required`，未计入通过矩阵；未尝试登录或修改配置。 |

这些记录说明：ACP 握手能力解析、`session/load` 或 `session/resume` 类恢复路径与 `auth_required` 错误映射在真实 CLI 上可用；v2 统一改为每轮独立子进程并以 `session/load` 恢复，相关路径由假 ACP 与假 Codex 夹具的自动化用例覆盖。Codex 非标轨道的 JSONL 事件翻译、`resume` 续派、`--sandbox` 映射与 `on-request` 回退由 `test/codex-driver.test.mjs` 与 `test/conductor-v2.test.mjs` 覆盖；本次没有记录真实 Codex CLI 的联调结果。

## 已知限制与注意事项

- **Codex 非交互限制**：`codex exec` 无法挂起权限审批，`on-request` 会回退为 `workspace-write` 并在 `diagnostics.permission_mode_fallback` 说明；对 Codex 任务调用 `acp_respond_permission` 返回 `permission_request_not_found`。需要逐条审批时优先使用支持 ACP `session/request_permission` 的标准 ACP CLI。
- **Agent 权限行为差异**：`permission_mode` 的判定只在 Agent 通过 ACP 发起权限请求时生效；若某个 ACP Agent 不请求权限而直接执行工具，conductor 无法拦截。部署时应结合具体 Agent 的权限行为与自身沙箱评估风险。
- **探测不等于登录**：`auth_status` 为 `unknown` 是正常结果；登录由外部 CLI 自己负责，脚本遇到任务终态 `auth_required` 只记录并跳过后续场景。
- **Windows 包装限制**：通用 `.cmd` 包装参数不能含回车、换行或 NUL；Codex 经 `.cmd` 包装启动时参数还不能含 `%` 或 `!`。npm node shim 解包路径绕开这些限制。
- **真实 CLI 未覆盖路径**：强制终止、宿主重启中断恢复、连接丢失与挂起权限超时由假 ACP 与假 Codex 用例覆盖；真实 CLI 的对应行为仍按各 Agent 实现而定。
- **真实 CLI 待验组合**：按能力选择 `session/resume` / `session/load`、OpenCode `provider/model`、Claude `session/set_model` / `configOptions`、Kimi 选模型后刷新 `configOptions` 与 Gemini `< 0.33.0` `--experimental-acp` 运行期参数适配目前仅由自动化模拟契约覆盖，真实 CLI 实机组合标记为**待验**（需在目标宿主通过 `scripts/run-agent-matrix.mjs` 实测确认；另因内置发现探针固定使用 `gemini --acp`，若目标机安装 `< 0.33.0` 旧版 Gemini 导致探测失败，可通过直接 `command` 或 `config.json` 覆盖启动参数绕行）。

## 本地验证命令

```powershell
node scripts/validate-package.mjs
node --test --test-concurrency=1 test/manifest.test.mjs
node --test --test-concurrency=1
node scripts/run-agent-matrix.mjs --out <结果目录>\matrix.json --only opencode,codex
```
