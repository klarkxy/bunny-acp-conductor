# 安全与运维说明

本文面向部署和维护 Bunny ACP Conductor 的使用者与维护者，说明安全边界、数据保存位置、保留与清理、进程收尾、日志及日常运维步骤。实现细节分别见 [permissions.md](./permissions.md)、[storage.md](./storage.md)、[cancellation.md](./cancellation.md)、[results.md](./results.md) 与 [status-events.md](./status-events.md)。

## 信任边界

| 对象 | 信任假设 |
| - | - |
| `<data-dir>/config.json` | 由使用者维护的本地配置，受信任。其他进程对它的修改会直接影响可启动的命令、工作目录与权限规则。 |
| 外部 ACP Agent 及其输出 | 不受信任。文本、路径、URL、命令、工具调用、权限选项与错误消息都按不可信数据处理，只保存、脱敏并返回给调用方。 |
| MCP Client（Bunny 或宿主） | 受信任的本地调用方，可传入任意工具参数；参数在边界按 schema 校验，危险动作受 profile 配置与工作目录约束。 |
| 数据目录 `<data-dir>/` | 插件自有状态。单活实例锁保证同一时刻一个写入者；目录内容包含任务元数据、脱敏后的事件与结果，需要按敏感运营数据保护。 |

插件运行期只读插件包目录，状态与配置都写入数据目录。数据目录默认 `~/.bunny-acp-conductor/`，用 `BUNNY_ACP_DATA_DIR` 覆盖；指向 MiniMax Code 数据目录（`MINIMAX_DATA_DIR` 或 `~/.minimax`）的路径及其符号链接、目录联接会被拒绝。

## 权限策略

### 默认拒绝与 allowlist

- `permission.default` 只接受 `"deny"`。没有命中 `allow` 规则的权限请求一律拒绝。
- 规则按配置顺序匹配，第一条命中的规则生效；同时定义 `tool_kinds` 与 `path_prefixes` 时按 AND 匹配。
- 允许时必须命中缓存中的工具调用信息，并且 Agent 提供的选项列表中包含 `allow_once`；插件只选择第一个有效 `allow_once`，`allow_always` 不参与自动选择。
- 拒绝时按 `reject_once`、`reject_always` 的顺序选择；两者都缺失时返回 `{ "outcome": { "outcome": "cancelled" } }`。
- 工具调用缓存按会话隔离，容量 512 条，只在当前 turn 有效；重放更新与旧 turn 的调用不进入新 turn 的缓存。请求自身携带的 `kind` 与 `locations` 仅在缓存命中后参与合并判断。

### 审计事件

每个权限请求在响应写出后追加一条 `permission_decision` 事件。审计记录包含 `policy`（`allowlist`、`default_deny`、`cancelled`）、`decision`（`allowed`、`denied`、`cancelled`）、`reason`、`matched_rule`、`option`、`delivered` 与脱敏限长的工具调用摘要。记录中不含完整命令、完整 prompt 或原始请求参数。

### 适用范围与建议

| 建议 | 原因 |
| - | - |
| 只把低风险、可逆的操作放入 allowlist，例如工作区内的 `read` 与 `search`。 | allowlist 只能按 Agent 上报的 `kind` 与 `locations` 判断，无法验证 Agent 实际执行的动作。 |
| 对 `edit`、`delete`、`execute` 等类型，先确认外部 Agent 自身的沙箱、审批与运行用户边界足以承担风险，再授予自动允许。 | 权限策略用于降低无人值守自动化风险，外部 Agent 的进程权限与文件访问边界由该 Agent 自身与操作系统决定。 |
| 在每次权限请求前确认工具调用先形成 `tool_call` / `tool_call_update` 缓存。 | 缓存缺失时按 fail-closed 拒绝；不发出缓存的 Agent 会得到拒绝响应。 |
| 了解 Agent 差异。 | OpenCode 1.19.0 在本机联调中对 shell 与写文件场景直接执行工具；Claude Agent ACP 0.85.1 会发出权限请求并遵守拒绝。 |
| 接受路径检查与真实访问之间存在时间差。 | 路径前缀检查不是文件系统级锁定，符号链接或文件在检查后仍可能被替换。 |

取消期间，待处理权限请求立即回 `cancelled`；取消后、强制终止前新到的请求同样回 `cancelled`，审计原因记为 `session_cancelling`。下一次 turn 派发前会清除取消标记与工具缓存。

## 凭据与环境

- **凭据归外部 Agent CLI 管理。** 插件不调用 `authenticate`，不读取外部 Agent 的凭据文件，不保存、注入或转发凭据。外部 Agent 的登录、刷新与退出通过该 Agent 自己的流程完成。
- **配置中的环境变量。** `env_passthrough` 只列变量名，值从宿主进程环境按名复制，仅在内存中使用并登记为脱敏精确值；`env` 只放非敏感常量，配置校验拒绝凭据风格键名（`api_key`、`apikey`、`token`、`secret`、`passwd`、`credential`、`private_key`、`access_key`、`client_secret` 等）与凭据形态的值（私钥块、`Bearer`、`sk-`、`ghp_`、`github_pat_`、`AKIA`、URL 内嵌用户名与密码）。
- **子进程环境白名单。** 子进程只得到最小系统变量、`env_passthrough` 列出的变量与 `env` 常量，其余宿主环境变量不会传入。最小系统变量包括 `PATH`、`PATHEXT`、`HOME`、`USERPROFILE`、`HOMEDRIVE`、`HOMEPATH`、`APPDATA`、`LOCALAPPDATA`、`SystemRoot`、`ComSpec`、`TEMP`、`TMP`、`LANG`、`LC_ALL`、`SHELL`、`TERM`。
- **进程启动。** 子进程以 `shell: false` 启动，`command` 与 `args` 不经过 shell 展开。`cwd` 必须是已存在目录，经真实路径解析后位于 profile 的 `allowed_cwd_roots` 内。
- **Windows 可执行文件。** `resolveExecutable` 在 Windows 上只接受 `.exe` 与 `.com`。`.cmd`、`.ps1` 包装脚本无法作为 `command`；使用原生可执行文件，或用 `node` 启动包入口脚本。

## 脱敏与持久化数据

### 脱敏规则

- **日志**：字段走白名单，只保留 `ts`、`level`、`event` 与 `task_id`、`turn_id`、`profile_id`、`tool`、`error_code`、`count`、`duration_ms`。日志不写完整 prompt、Agent 正文、环境变量值或凭据。
- **文本脱敏**：统一 `redactText()` 处理 `Authorization`、`Bearer`、`sk-`、URL 内嵌凭据、`token` / `secret` / `api_key` 等赋值式字段以及 JSON 字符串中的敏感键，替换为 `[REDACTED]`；profile `env` 与 `env_passthrough` 的实际值作为精确替换项。
- **结构化脱敏**：事件、结果与 transcript 的 `payload` 逐字段处理。敏感键名（`authorization`、`cookie`、`token`、`secret`、`passwd`、`api_key`、`credential`、`private_key` 等）的值替换为 `"[REDACTED]"`，其余字符串值经过统一文本脱敏。
- **限长**：Agent 错误消息限 512 字符；权限审计 `title` 限 120 字符，`locations` 最多 16 条且每条 200 字符；工具调用摘要 `title` 最多 512 字符、`output_summary` 最多 2048 字符、`locations` 最多 50 条；transcript 单条摘要最多 2048 字符；stderr 摘要保留 16 KiB 尾部并脱敏；结果输出最多 1,000,000 字符。

### 数据目录中保存的内容

| 路径 | 内容 | 敏感程度与说明 |
| - | - | - |
| `config.json` | 使用者维护的 profile 与 settings。 | 含 profile 的 `env` 常量；不放凭据。 |
| `store/state.json` | 任务、外部会话绑定、turn、创建幂等索引、保留策略。 | 含 `cwd`、Bunny 映射 ID、`prompt_summary`（脱敏后最多 200 字符）、`prompt_sha256`、错误对象与时间戳。 |
| `store/events/<task_id>.jsonl` | 归一化事件。 | 含脱敏后的 Agent 文本、工具调用摘要、路径与权限审计；受 `max_event_bytes` 与 `max_events_per_task` 限制。 |
| `store/turns/<turn_id>.request.json` | 派发前固化的请求记录。 | 含脱敏后的 prompt 文本（最多 32 KiB）、`prompt_summary`、`prompt_sha256`、`idempotency_key` 与 `cwd`。 |
| `store/results/<turn_id>.json` | 终态固化结果。 | 含脱敏后的 Agent 输出（最多 1,000,000 字符）、工具调用摘要、用量、时间戳与诊断（含 `stderr_summary` 与 `cancel_diagnostics`）。写入后只读。 |
| `store/processes.json` | 本插件自有子进程登记。 | 含 `task_id`、`pid`、`profile_id`、进程创建时间与记录时间。 |
| `logs/` | 预留日志目录。 | 当前版本日志以 JSON 行写入 stderr，不写入该目录。 |
| `.owner.lock`、`.state.lock` | 单活实例锁与状态事务锁。 | 含 PID、进程启动时间、token 与时间戳。 |
| `store/state.json.v<from>.bak` | schema 迁移前的旧状态备份。 | 迁移成功或失败都可能保留该备份，按敏感数据管理。 |

事件、结果与 transcript 的 Agent 输出按 ACP 协议数据保存并脱敏。脱敏按模式与已知值匹配，无法穷尽所有未知格式的敏感文本；prompt 与 Agent 输出本身也可能包含业务敏感信息，数据目录应按同等敏感级别保护。

## 数据保留与清理

| 数据 | 保留行为 | 清理方式 |
| - | - | - |
| 事件 | 每个任务保留最近 `max_events_per_task` 条（默认 20,000）；单条事件行超过 `max_event_bytes`（默认 65,536 字节）时 `payload` 替换为 `{ "truncated": true }`。超出条数上限时裁剪最早连续前缀并推进 `earliest_cursor`。 | 降低 `max_events_per_task` 会在同步保留策略时立即重新裁剪已有事件文件；也可以停止实例后删除对应 JSONL。 |
| 终态结果 | 默认长期保留；终态后只读。 | 停止实例后删除 `store/results/<turn_id>.json`；缺失的结果在后续启动或读取时按事件与终态重建，需要永久移除时同时清理对应 turn 与任务记录。 |
| turn 请求记录 | 默认长期保留。 | 停止实例后删除 `store/turns/<turn_id>.request.json`。 |
| 任务与幂等记录 | 默认长期保留；安全替代的旧任务写入 `superseded_by_task_id` 后作为历史记录保留。 | 整体重置数据目录，或通过存储模块 API 清理（见下文）。 |
| 迁移备份与锁文件 | 按需保留。 | 停止实例后删除过期的 `state.json.v<from>.bak` 与残留锁文件；实例运行期间由锁协议自动回收陈旧锁。 |

当前版本在运行时没有自动清理任务或 CLI 清理命令，终态结果、turn 请求记录与任务记录依赖使用者治理。存储模块 `src/store.mjs` 提供 `runRetention()`、`purgeSupersededTasks()`、`purgeExpiredResults()`、`repairCreateIdempotencyIndex()` 等维护接口，默认保留策略 `superseded_task_retention_ms` 与 `result_retention_ms` 为 `null`（长期保留），由维护脚本按需调用。

### 手工清理与重置步骤

1. 停止占用数据目录的插件宿主或 MCP Server 进程，确认没有本插件启动的外部 Agent 子进程仍在运行（正常退出会终止自有进程树，异常退出会在下次启动时清理）。
2. 需要留档时，整体复制 `<data-dir>/` 到备份位置，并为备份设置适当的访问权限。
3. 选择性清理：删除对应 `store/events/<task_id>.jsonl`、`store/results/<turn_id>.json`、`store/turns/<turn_id>.request.json`，或降低 `config.json` 中的事件保留上限。
4. 整体重置：删除 `store/`、`.owner.lock` 与 `.owner.lock.reclaim`，保留 `config.json`。下次启动自动重建存储结构。
5. 重新启动实例，调用一次读取工具确认存储可用。

实例运行期间直接删除或改写 `store/` 文件会引发 `store_corrupt`、`store_io_error` 或锁超时。清理与备份都在停止实例后进行。

### 备份与恢复

- 备份：停止实例后复制整个 `<data-dir>/`，包含 `config.json`、`store/` 与锁文件；恢复前删除锁文件，让新实例重新获取锁。
- 恢复：把备份内容放回数据目录后启动实例。实例打开存储时执行启动恢复：按已固化结果补齐终态、把未完成的已派发 turn 置为 `interrupted`、清理不完整事件尾行并对账事件序号。
- 版本兼容：`state.json` 当前 `schemaVersion` 为 `1`。旧版本文件在打开时按迁移表升级并保留 `state.json.v<from>.bak`；遇到更高版本的 `state.json` 返回 `store_schema_too_new`，文件保持原样。

## 进程管理与收尾

- **自有进程登记**：每次启动外部 Agent 子进程后，运行时在 `store/processes.json` 登记 `task_id`、`pid`、`profile_id`、进程创建时间与记录时间。连接退出、被丢弃或因取消、超时回收后删除对应记录。
- **进程树终止**：Windows 使用 `taskkill /PID <pid> /T /F` 并以直接 PID 终止兜底；POSIX 以独立进程组启动子进程，使用 `process.kill(-pid, "SIGKILL")` 并以单 PID 终止兜底。退出确认预算固定为 5,000 毫秒。
- **取消与宽限期**：`acp_cancel_task` 接受后立即返回。已派发 turn 等待 Agent 响应至多 `cancel_grace_ms`；到期后强制终止进程树。准备阶段取消直接终止自有进程树，确认退出后落库 `cancelled`、`prompt_delivered: false`。
- **启动清理**：运行时启动时读取 `store/processes.json`，只处理本插件自有记录：进程仍存活且记录的 `started_at` 与本机进程创建时间匹配（容差 5,000 毫秒）时终止其进程树；PID 被复用、启动时间不符或缺少创建时间时跳过并移除记录。
- **宿主关闭**：`server.mjs` 在 stdin 关闭、收到 `SIGINT` 或 `SIGTERM` 时调用 `runtime.close()`：唤醒等待者，中止取消协调器，终止全部自有连接进程树，等待在途处理函数与后台任务落定后关闭存储并释放 `.owner.lock`。
- **宿主工具超时**：MCP 声明 `timeout: 120000`。准备与派发阶段由 `setup_timeout_ms` 约束（上限 90,000 毫秒），超时回收的进程终止确认另计 5,000 毫秒；`acp_cancel_task` 异步返回；`session/prompt` 的运行时长没有墙钟上限。`acp_wait` 单次最多等待 30,000 毫秒。

## 日志与诊断

- 运行日志是写入 stderr 的 JSON 行，例如 `{"ts":"...","level":"info","event":"turn_dispatched","task_id":"ct_...","turn_id":"trn_...","profile_id":"opencode","count":1}`。字段限于时间、级别、事件名与白名单诊断字段，值经过脱敏。
- `<data-dir>/logs/conductor.log` 是 ADR 预留的日志路径，当前版本把日志写到 stderr，由 MiniMax Code 或其他 MCP Client 捕获。`settings.log_max_bytes` 与 `settings.stderr_tail_bytes` 当前参与配置校验并作为保留字段，运行时分别使用 stderr 日志输出与 16 KiB 尾部截断。
- 终态诊断在 `acp_get_result` 的 `diagnostics` 中给出：`phase`、`error_class`、`error_code`、`error_message`、`acp_error`、`prompt_delivered`、`retry_safe`、`uncertain`、`exit_code`、`signal`、`stderr_summary`、`cancel_diagnostics`。`stderr_summary` 是子进程 stderr 的脱敏尾部，非失败路径通常为空。
- 常见生命周期日志事件包括 `server_started`、`turn_dispatched`、`task_cancel_requested`、`task_cancel_pre_dispatch`、`task_cancel_forced`、`task_cancel_dispatch_timeout`、`prompt_response_ignored_after_forced_cancel`、`legacy_process_cleaned`、`legacy_process_skipped`、`permission_audit_failed`。

## 日常运维步骤

### 修改配置

- 编辑 `<data-dir>/config.json` 后，配置在下次 `acp_create_task`、`acp_follow_up` 或 runtime `open()` 时重新读取。
- `settings.max_event_bytes` 与 `settings.max_events_per_task` 在每次打开、创建与续派时同步到存储保留策略；配置非法时相关工具返回 `invalid_params`（`details.reason: "config_invalid"`），校验失败发生在启动外部 Agent 之前。
- 读取类工具在配置缺失或非法时使用默认 settings 读取既有任务。

### 监控磁盘与状态

- 观察 `<data-dir>/store/` 的体积增长，主要由 `events/`、`results/` 与 `state.json` 贡献。事件体积受 `max_events_per_task` 与 `max_event_bytes` 约束，结果文件与任务记录随任务数增长。
- 定期检查 `acp_get_status` 或 `acp_get_result` 中的终态分布。`failed`、`unknown`、`interrupted` 任务保留诊断，便于排查外部 Agent 的登录、版本与稳定性问题。

### 实例与锁

- 一个数据目录只运行一个实例。第二个实例访问业务工具时返回 `conductor_instance_locked`（`retryable: true`），`details.owner` 给出持有者 PID、启动时间与进程创建时间。
- 持有者退出后，新实例校验 PID 与进程启动时间并接管陈旧锁；PID 被其他进程复用时视为陈旧锁。
- 需要并行运行多个 Bunny 会话时，为每个实例配置不同的 `BUNNY_ACP_DATA_DIR`。

### 升级

1. 停止实例，备份数据目录。
2. 更新插件包目录到新版本，确认 `.minimax-plugin/plugin.json` 与 `package.json` 的版本一致。
3. 启动新版本。存储打开时按 `schemaVersion` 顺序迁移并保留旧文件备份；遇到高于当前支持版本的存储文件时返回 `store_schema_too_new`，此时回退插件版本或按发布说明处理。
4. 读取一个既有任务的状态与结果，确认迁移后数据可读。

### 疑似凭据泄露的响应

1. 立即在外部 Agent 侧轮换或撤销对应凭据，并检查该 Agent 自身的配置与日志。
2. 停止实例并备份数据目录，检查 `store/events/`、`store/results/`、`store/turns/` 与宿主 stderr 日志中是否出现未脱敏内容。
3. 若需要继续派发，使用新的独立数据目录或清理受影响任务的记录后重启。
4. 记录复现方式并提交问题，附上脱敏后的字段与事件类型。

## 已知运维边界

- 当前版本没有自动清理任务、CLI 清理命令或日志文件轮转；`logs/` 为预留目录，日志写到 stderr，`stderr_tail_bytes` 与 `log_max_bytes` 为保留 settings 字段。
- 真实 Agent 未覆盖的路径（`session/load` 回退、崩溃恢复不确定状态、强制终止）由内置 fake ACP Agent 的自动化测试覆盖；真实 Agent 兼容矩阵见 [agent-matrix.md](./agent-matrix.md)。
- 发布前的未决问题与检查项见 [release-checklist.md](./release-checklist.md)。
