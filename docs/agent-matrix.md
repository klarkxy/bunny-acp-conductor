# 双轨 ACP / Codex Agent 兼容矩阵

本文说明 Bunny ACP Conductor 在 v2 的零配置自动发现、标准 `AcpDriver` 与内置非标 `CodexDriver` 双轨支持矩阵、Windows `.cmd` shim 解析、真实 CLI 联调脚本用法与已有实测背景。架构契约见 [ADR 0002](./adr/0002-v2-thin-substrate.md)，工具细节见 [tool-reference.md](./tool-reference.md)，快速上手见 [README](../README.md)。

## 结论摘要

- v2 默认不需要静态 `config.json`：`acp_discover_agents` 自动探测本机内置 CLI，`acp_dispatch` 按 `agent_id` 或直接 `command` + `args` 派发，`acp_inspect` 检查状态与结果，`acp_respond_permission` 处理 `on-request` 挂起审批，`acp_cancel` 取消任务并结算挂起请求。
- 标准 ACP 轨道由 `AcpDriver` 接入 `opencode`、`claude-agent-acp`、`gemini`、`kimi`；非标轨道由 `CodexDriver` 适配 Codex CLI 的非交互 `codex exec --json`。
- Windows 上 npm / pnpm / yarn 生成的 `.cmd` shim 由可执行解析器识别并解包为“当前 Node.js 进程直接启动目标脚本”，无需再手工指向包内原生可执行文件；通用 `.cmd` / `.bat` 通过转义后的 `cmd.exe` 包装启动，`.ps1` 通过 PowerShell 启动。
- `scripts/run-agent-matrix.mjs` 与纯判定模块 `scripts/agent-matrix-eval.mjs` 已升级为 v2.1 分场景判定与严格模式：按 `discovery`、`create`、`idempotency`、`follow_up`、`restore`、`cancel`、`permission`、`cleanup` 分别输出 `passed` / `failed` / `skipped` / `auth_required` / `unsupported` 与可辨分类，支持进程内 `runtime` 与真实 stdio MCP 服务（`--stdio`）双模式，阻止会话换号、空输出、漏记上下文、审批超时、取消未确认或残留进程被误判为通过。
- **历史 v1 联调记录（2026-12-19，v1 工具面）**与**本轮 v2.1 实机验收记录（2026-12-24，Windows x64，`--transport stdio`）**严格区分：本轮已在 Windows 隔离环境对五款真实 CLI 运行 `scripts/run-agent-matrix.mjs --transport stdio` 与真实 `server.mjs` 双实例 / 升级回退演练，`opencode`、`kimi`、`codex` 全部通过首轮、幂等、同会话续派、重启恢复、取消与零残留清理；`gemini` 与 `claude-agent-acp` 为本机认证/上游模型配置环境受阻（零产品缺陷）；Windows `MiniMax Code 3.1.30.266` 桌面端实机 UI 会话/刷新/重启生命周期仍待人工宿主确认。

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

脚本只依赖本机已安装的 CLI 与仓库运行时，不安装插件、不修改 MiniMax Code 配置、不创建 release/tag，也不代替用户登录。默认 CI 只通过假 CLI 夹具验证脚本逻辑，禁止使用真实账号或发起远程付费调用。

### 运行方式

```powershell
node scripts/run-agent-matrix.mjs --out <结果目录>\matrix.json
node scripts/run-agent-matrix.mjs --out <结果目录>\matrix.json --only opencode,codex --stdio --strict
node scripts/run-agent-matrix.mjs --out <结果目录>\matrix.json --require opencode,codex --cwd <工作区父目录> --timeout-ms 90000
```

- `--out` 必填，写入结构化 JSON 报告（即使初始化或发现阶段失败仍会落盘报告并清理临时目录）。
- `--only` 可选，逗号分隔的 `agent_id` 过滤列表；未发现的 ID 会以 `skipped`（`classification: "not_installed"`）写入报告。
- `--require` 可选，逗号分隔的必选目标列表；无论是否启用 `--strict`，任一必选目标未达到 `passed` 均令总体 `failed` 且退出码为 `1`。
- `--cwd` 可选，指定临时工作区父目录；脚本为每个目标创建独立的 `targets/<agent_id>/workspace/` 与 `targets/<agent_id>/data/`，互不串库。
- `--timeout-ms` 可选，默认 `90000`，控制每个任务等待终态或审批的总窗口。
- `--transport <runtime|stdio>`（或 `--stdio` 简写）：默认 `runtime`（进程内 `createConductorRuntime`）；`stdio` 启动真实 `node server.mjs` 通过 MCP JSON-RPC stdio 调用五工具并记录服务 PID；非法值返回退出码 `2`。
- `--strict`：严格模式；无任何 `passed` 目标（如全部跳过或 `auth_required`）时将总体结果从默认模式的 `unverified`（退出码 `0`）收紧为 `failed`（退出码 `1`）。
- `--config <config.json>`：可选配置文件路径，会被复制到发现与各目标独立临时数据目录中（用于本地假 CLI 联调验证，报告不保留原始路径）。

### 分场景判定与执行链路

1. `discovery`：在独立 `discovery-data/` 调用 `acp_discover_agents({ refresh: true })`。未安装记 `skipped`（`not_installed`），环境阻断记 `skipped`（`env_blocked`），认证缺失记 `auth_required`，已安装但探针/初始化失败记 `failed`（`case_failed`）。
2. `create`：为每个目标生成随机 `createNonce` 与 `memoryToken`，验证终态 `completed`、`result.final === true`、非空 `external_session_id`、非空正文同时包含两个标记，且任务出现在 `acp_inspect({ list_history: true })`。
3. `idempotency`：使用相同 `metadata.idempotency_key` 重放派发，验证命中原 `task_id` 与原 `turn_id`。
4. `follow_up`：在同任务续派，prompt 只包含新随机 `followNonce`（**不含** `memoryToken`），要求同时满足 `completed`、`same_external_session === true`、`turn_changed === true` 且正文包含 `followNonce` 与首轮 `memoryToken`。
5. `restore`：关闭当前 runtime / stdio 服务后，仅复用该目标的 `data/` 重新启动新服务实例，记录新服务 PID，再续派并要求回忆首轮 `memoryToken`、保持原 `external_session_id` 且轮次递增。
6. `cancel`：派发长文本任务后调用 `acp_cancel`，验证 `accepted === true`、未超时、终态为 `cancelled` 且非强制回收（`forced_cancel !== true`；忽略取消被强制终止、提前终态或 `unknown` 均判 `failed`）。
7. `permission`：
   - 标准 ACP Agent：使用 `permission_mode: "on-request"` 派发需要 shell 工具的短任务；若触发审批则响应 `allow_once`（后续 `reject_once`）并验证完成、无残留挂起项与无超时（通过记 `passed`，超时或响应失败记 `failed`）；未触发审批且能力表未强制要求时记 `skipped`（`permission_not_triggered`），与无能力/失败清晰区分。
   - Codex（及无交互审批能力目标）：验证 `on-request` 降级诊断 `permission_mode_fallback`、挂起数为 0，且 `acp_respond_permission` 必须返回 `permission_request_not_found`（预期报错却成功记 `failed`）；降级全部验证通过时记为 **`unsupported`**（`codex_on_request_fallback`），**不计作审批 `passed`**。
8. `cleanup`：关闭服务（`stdio` 模式检查服务退出码与存活状态，`runtime` 模式检查 `getTrackedProcessCount()`），核查观测到的子进程 PID 无残留，并删除临时目录；任一清理异常均记 `cleanup=failed` 并令总体失败。

### 报告结构与退出码

| 字段 | 说明 |
| - | - |
| `schemaVersion`、`startedAt`、`finishedAt`、`duration_ms`、`node`、`platform`、`transport` | 报告元数据（当前 `schemaVersion: 3`）。 |
| `options` | 本次运行的 `timeoutMs`、`only`、`require`、`strict` 与 `transport`。 |
| `discovery` | `server_pid`、`discovered_at`、`duration_ms`、`from_cache`、`available_ids` 与脱敏后的 Agent 列表。 |
| `summary` | `discovered`、`passed`、`failed`、`skipped`、`auth_required`、`unsupported` 计数。 |
| `overall` | `{ status, exit_code, reason, strict, failed_targets, missing_required_targets, cleanup_failed, duration_ms }`；`status` 为 `passed`（退出码 `0`）、`unverified`（非严格模式下无失败且无已通过目标，退出码 `0`）或 `failed`（任一必测场景失败、清理/发现服务关闭失败、缺 `--require` 目标或严格模式下无通过目标，退出码 `1`）。 |
| `agents[]` | 每个目标的 `id`、`driver`、`capabilities`、`server_pids`、`status`、`classification`、`reason`、`failed_scenarios`、`duration_ms` 与按场景组织的 `scenarios.{discovery,create,idempotency,follow_up,restore,cancel,permission,cleanup}`（含 `status`、`classification`、`phase`、`duration_ms`、`failed_checks`、`diagnostics`）。 |
| `tracked_processes_after_close`、`residual_processes`、`cleanup` | 全局清理核查结果；报告经路径、凭据脱敏且不包含完整 prompt 或原始环境变量。 |

## 本轮 v2.1 Windows 实机联调与受控演练记录（2026-12-24）

以下结果在 Windows x64（`win32`、Node.js `v26.10.0`、代码基线 `fd237e6`，文档同步于 `223fc58`）的隔离临时工作区与临时 `<data-dir>` 中执行，全部走真实 `node server.mjs` stdio MCP 五工具入口，未修改本机用户配置、未代替用户登录，也未驱动在运行的桌面端 GUI。

### 1. 五款真实 CLI 矩阵结果（`--transport stdio`）

运行命令：

```powershell
node scripts/run-agent-matrix.mjs --transport stdio --only opencode,claude-agent-acp,gemini,kimi,codex --timeout-ms 90000 --out <临时报告路径>\matrix-stdio-results.json
```

运行窗口 `startedAt: 2026-12-24T22:28:37.479Z` 至 `finishedAt: 2026-12-24T22:31:22.306Z`，总耗时 `164.8s`（全局共享发现阶段耗时 `12.2s`）；报告顶层汇总 `summary: { discovered: 5, passed: 3, failed: 1, skipped: 0, auth_required: 1, unsupported: 0 }`、`overall: { status: "failed", reason: "target_scenarios_failed", exit_code: 1, failed_targets: ["claude-agent-acp"], cleanup_failed: false }`（命令退出码为 `1`）。5 款 CLI 均完成协议探测（`protocol_ready: true`），全部目标退出后**残留进程数为 `0`**、临时目录已删除。

注：下表 `耗时` 对应报告 `record.duration_ms`（不含共享发现耗时 `12.2s`，包含目标内两次 `server.mjs` 启停、`cleanup` 以及完整执行轮次的 `permission` 场景耗时；即使 `permission` 最终被判为 `skipped` 或 `unsupported`，脚本仍真实派发并执行了一轮以核验触发/降级行为）。`classification` 列为脚本原始枚举值，人工归因单列在明细中说明。

| `agent_id` | 驱动 | 实测版本 | `status` | `classification` | 耗时 | 逐场景结果与脱敏诊断 |
| - | - | - | - | - | - | - |
| `opencode` | `acp` | `1.19.6` | **passed** | `verified` | `60.0s` | `discovery` ✅、`create` ✅（`16.8s`，双随机标记命中）、`idempotency` ✅（`1ms`）、`follow_up` ✅（`12.8s`，同会话召回首轮记忆标记）、`restore` ✅（`13.7s`，重启新 `server.mjs` 后同会话召回）、`cancel` ✅（`2.2s`，`forced_cancel: false`）、`permission` `skipped`（`14.0s`，`permission_not_triggered`，Agent 直接完成未发起权限请求）、`cleanup` ✅（`18ms`，0 残留，退出码 0）。 |
| `kimi` | `acp` | `2.4.1` | **passed** | `verified` | `17.8s` | `discovery` ✅、`create` ✅（`5.4s`，双随机标记命中）、`idempotency` ✅（`1ms`）、`follow_up` ✅（`3.0s`，同会话召回）、`restore` ✅（`3.4s`，重启新 `server.mjs` 后同会话召回）、`cancel` ✅（`1.2s`，`forced_cancel: false`）、`permission` `skipped`（`4.4s`，`permission_not_triggered`）、`cleanup` ✅（`19ms`，0 残留，退出码 0）。 |
| `codex` | `codex` | `codex-cli 0.179.0` | **passed** | `verified` | `50.6s` | `discovery` ✅、`create` ✅（`14.3s`，双随机标记命中）、`idempotency` ✅（`1ms`）、`follow_up` ✅（`11.4s`，同 `thread_id` 召回）、`restore` ✅（`12.1s`，重启新 `server.mjs` 后同 `thread_id` 召回）、`cancel` ✅（`0.6s`，`forced_cancel: false`）、`permission` `unsupported`（`11.9s`，`codex_on_request_fallback` 已核验：降级 `workspace-write` 且 `acp_respond_permission` 返回 `permission_request_not_found`）、`cleanup` ✅（`14ms`，0 残留，退出码 0）。 |
| `gemini` | `acp` | `0.74.1` | **auth_required** | `auth_required` | `14.5s` | **人工归因：环境受阻（0 产品缺陷）**。`discovery` ✅（`protocol_ready: true`）、`create` 返回 `auth_required`（`14.3s`，`session/new` 阶段 JSON-RPC `-32000`，`prompt_delivered: false`，`result.error.details.agent_message` 摘要：`"This client is no longer supported for Gemini Code Assist for individuals. To continue using Gemini, please migrate to the Antigravity suite of products..."`）；`idempotency`、`follow_up`、`restore`、`cancel`、`permission` 均按 `auth_required` 规则记为 `skipped`（`prerequisite_skipped`）、`cleanup` ✅（`3ms`，0 残留，退出码 0）。 |
| `claude-agent-acp` | `acp` | `0.85.1` | **failed** | `case_failed` | `9.6s` | **人工归因：本机默认模型配置环境受阻（0 产品缺陷）**。`failed_scenarios: ["create", "permission"]`；`discovery` ✅（`protocol_ready: true`）、`session/new` 成功；`create` `failed`（`5.3s`，`create_state_failed`、`missing_output_markers:2`），`idempotency` / `follow_up` / `restore` 均 `skipped`（`prerequisite_skipped` / `create_not_passed`）；重启第二个 `server.mjs` 后新派发的 `cancel` ✅（`1.1s`，`forced_cancel: false`），`permission` `failed`（`2.9s`，`permission_turn_state_failed`），`cleanup` ✅（`18ms`，0 残留，退出码 0）。`create` 与 `permission` 的 `result.error` / `diagnostics.acp_error` 均为 `session/prompt` 返回 JSON-RPC `-32603`（`agent_error`，`agent_message`: `"Internal error: There's an issue with the selected model (<redacted-local-model>). It may not exist or you may not have access to it."`），原因为测试机 Claude CLI 默认配置的自定义模型不被上游接受，按验收规则未修改用户本机配置。 |

### 2. 受控双 MCP 实例与 ADR 0003 §7 升级 / 模拟回退 / 禁用复用演练（真实 `server.mjs` stdio + 受控夹具）

在同一 Windows 隔离环境中，通过真实 `node server.mjs` 进程配合仓库内置受控夹具 `test/fixtures/fake-acp-agent.mjs`（非真实外部 CLI），共享临时 `BUNNY_ACP_DATA_DIR`（以下以匿名哈希标识）执行；同类跨实例不误杀、无旧快照、同键幂等去重与升级回退契约亦由仓库自动化套件 `test/v2-stdio-migration.test.mjs` 与 `test/unified-runtime.test.mjs` 可重复复现（`node --test test/v2-stdio-migration.test.mjs test/unified-runtime.test.mjs`）：

| 演练场景 | 派发目标 | 匿名数据目录 ID | 耗时 | 服务退出码 | 残留子进程 | 关键断言与结果 |
| - | - | - | - | - | - | - |
| 双实例先查询后派发（`read_before_dispatch`） | `fake-acp-agent.mjs`（`streaming-slow`） | `3d28346e2bf3` | `2,992ms` | A=`0`, B=`0` | `0` | **passed**：B 先拉取历史后 A 派发运行中任务；B 读取 `snapshot_source: "disk"` 未误杀 A 子进程；B 调用 `acp_cancel` 被拒（`task_owner_conflict` / `foreign_owner`）；A 完成后 B 立即看到 `completed` 与正文（无旧快照粘滞）。同键并发无重复执行由 `test/v2-stdio-migration.test.mjs` 与 `test/conductor-v2.test.mjs` 同步覆验。 |
| 双实例先派发后查询（`read_after_dispatch`） | `fake-acp-agent.mjs`（`streaming-slow`） | `674e068e4cbf` | `2,372ms` | A=`0`, B=`0` | `0` | **passed**：A 派发运行中任务后新启 B；B 启动恢复保护 A 活动子进程不误杀；外部控制被 `task_owner_conflict` 拒绝；A 完成后 B 观测到 `completed` 与正文。 |
| 旧数据升级、备份恢复与禁用复用（ADR 0003 §7） | `fake-acp-agent.mjs`（`resume-session-supported`） | `ec2067b05110` | `1,429ms` | S1=`0`, S2=`0` | `0` | **passed（快照恢复由当前 v2.1 `server.mjs` 校验，未启动旧版二进制包）**：预置旧版 schema v2 `interrupted` 记录、不支持的 `schema_version: 99` 与损坏 JSON；只读 `acp_inspect` 不批量改写且隔离告警、不覆盖坏文件；未传 `force_resume` 续派被 `task_resume_confirmation_required` 拦截；传 `force_resume: true` 成功复用会话并写 `revision: 5`；默认 `acp_idle_unload_ms: 0` 终态后 `active_child` 与 `idle_child` 均为 `null`；将升级前备份目录还原到干净目录并用当前 `server.mjs` 读取后完整还原原始 `interrupted` 记录（旧版二进制与旧序列化器降级兼容待人工按运维文档另行复核）。 |

### 3. Windows MiniMax Code 宿主实机状态（待人工桌面端确认）

- 只读探测到测试机已安装桌面宿主版本：`MiniMax Code 3.1.30.266`（Windows x64）。
- 本轮受控 CLI 验收严格不操作用户正在运行的桌面端 GUI，因此**在 MiniMax Code 桌面端内观察“新会话、并行会话、刷新、宿主重启是否新建 MCP 服务进程”仍标记为待人工实机确认**，不宣称已完成桌面端 UI 实机验收。

## 历史 v1 实测记录（2026-12-19，非本轮 v2.1 真机结果）

以下事实仅属于 2026-12-19 的历史 v1 首轮真实 Agent 联调，不能等同于本轮 v2.1 实机验收结论；本轮 v2.1 的真实结论见上一节实机联调记录。

| Agent | 版本 | 当时的探测与登录情况 | 结果 |
| - | - | - | - |
| OpenCode | 1.19.0 | npm 全局包；本机已有登录，默认配置可用 | 通过创建、状态/事件、结果、续派、重启后续派、取消与权限场景；shell 与写文件场景中 Agent 直接执行工具，未向 Client 发 `session/request_permission`。 |
| Claude Agent ACP | 0.85.1 | 沿用本机 Claude Code 已有登录；默认模型在局部网关不可用时通过 `env` 选择可用模型别名 | 通过同类场景；edit 场景发出 `session/request_permission` 并遵守当时的默认拒绝策略，文件未创建。 |
| Gemini CLI | 0.68.0 | 握手成功；OAuth 凭据存在但 `session/new` 被服务端拒绝（返回 JSON-RPC `-32000`） | 映射为 `auth_required`，未计入通过矩阵；未尝试登录或修改账号配置。 |
| Kimi Code CLI | 2.4.1 | 握手成功；`session/new` 返回认证要求 `Authentication required`，本机 provider 无可用凭据 | 映射为 `auth_required`，未计入通过矩阵；未尝试登录或修改配置。 |

## 已知限制与注意事项

- **Codex 非交互限制**：`codex exec` 无法挂起权限审批，`on-request` 会回退为 `workspace-write` 并在 `diagnostics.permission_mode_fallback` 说明；对 Codex 任务调用 `acp_respond_permission` 返回 `permission_request_not_found`。需要逐条审批时优先使用支持 ACP `session/request_permission` 的标准 ACP CLI。
- **Agent 权限行为差异**：`permission_mode` 的判定只在 Agent 通过 ACP 发起权限请求时生效；本轮实测中 OpenCode `1.19.6` 与 Kimi `2.4.1` 均未在测试 prompt 中发起 `session/request_permission`（报告记为 `skipped` / `permission_not_triggered`）。若某个 ACP Agent 不请求权限而直接执行工具，conductor 无法拦截，部署时应结合具体 Agent 的权限行为与自身沙箱评估风险。
- **探测不等于登录**：`auth_status` 为 `unknown` 是正常结果；登录与默认模型配置由外部 CLI 自己负责。联调脚本仅在终态为 `auth_required` 时跳过其后未执行的场景；若因非鉴权错误（如上游模型拒绝返回 `-32603` / `agent_error`）导致 `create` 失败，则跳过 `idempotency`、`follow_up` 与 `restore`，仍会在重启后的第二个 `server.mjs` 上执行 `cancel` 与 `permission`，并回传经白名单筛选、脱敏与截断的 `diagnostics` 及 `result.error` 摘要。
- **Windows 包装限制**：通用 `.cmd` 包装参数不能含回车、换行或 NUL；Codex 经 `.cmd` 包装启动时参数还不能含 `%` 或 `!`。npm node shim 解包路径绕开这些限制。
- **尚未实机触发的专项组合**：`scripts/run-agent-matrix.mjs` 仅包含 8 个固定场景（无独立超时场景，`--timeout-ms` 仅控制等待窗口），因此真实 CLI 下的静默超时（`stall_timeout_ms`）与整轮总时限（`turn_timeout_ms`）、强制终止、宿主重启中断恢复、连接丢失、挂起权限超时以及显式参数适配（OpenCode `provider/model`、Claude `session/set_model` / `configOptions`、Kimi 选模型后刷新 `configOptions`、Gemini `< 0.33.0` `--experimental-acp` 运行期适配）目前由自动化模拟契约（`test/turn-timeouts.test.mjs`、`test/v2-stdio-migration.test.mjs` 等）覆盖；真实 CLI 下的超时触发、实机交互审批、Gemini 有效商业账号与 Claude 默认可用模型实测标记为**待验**（另因内置发现探针固定使用 `gemini --acp`，若目标机安装 `< 0.33.0` 旧版 Gemini 导致探测失败，可通过直接 `command` 或 `config.json` 覆盖启动参数绕行）。
- **未验证宿主与平台**：Windows `MiniMax Code 3.1.30.266` 桌面端 UI 实机生命周期观测（新会话 / 并行会话 / 刷新 / 宿主重启）待人工确认；macOS 实机尚未验证。

## 本地验证命令

```powershell
node scripts/validate-package.mjs
node --test --test-concurrency=1 test/manifest.test.mjs
node --test --test-concurrency=1
node scripts/run-agent-matrix.mjs --out <结果目录>\matrix.json --only opencode,codex
```
