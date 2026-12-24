# 安全与运维说明（v2.1）

本文面向部署和维护 Bunny ACP Conductor 的使用者与维护者，说明 v2.1 的安全边界、数据目录布局、多实例归属排障、计时配置、进程收尾与升降级操作步骤。架构决策见 [ADR 0002](./adr/0002-v2-thin-substrate.md) 与 [ADR 0003](./adr/0003-v2-1-task-ownership.md)，五工具契约见 [tool-reference.md](./tool-reference.md)。

## 信任边界

| 对象 | 信任假设 |
| - | - |
| `<data-dir>/config.json`（可选） | 由使用者维护的本地覆盖配置，受信任。缺失是正常开箱状态；存在且语法或 schema 非法时返回 `config_invalid`。 |
| 外部编码 CLI 及其输出 | 不受信任。`output_text`、路径、URL、工具调用、权限选项与错误消息均按不可信数据原样返回或脱敏诊断，插件不执行其中指令。 |
| MCP Client（Bunny 或宿主） | 受信任的本地调用方；所有五工具参数在边界按 `src/tool-schemas.mjs` 严格校验（`additionalProperties: false`）。 |
| 数据目录 `<data-dir>/` | 插件自有状态，默认 `~/.bunny-acp-conductor/`，可用 `BUNNY_ACP_DATA_DIR` 覆盖；拒绝指向 MiniMax Code 数据目录（`MINIMAX_DATA_DIR` 或 `~/.minimax`）及其符号链接/联接。目录含业务输出与任务历史，需按敏感运营数据保护。 |

插件运行期只读插件包目录，不修改包内任何文件。

## 权限策略与凭据边界

- **四档 `permission_mode`**：`readonly`、`workspace-write`（默认）、`full-auto` 与 `on-request`，详表见 [tool-reference.md](./tool-reference.md)。权限判定基于外部 Agent 通过 ACP 上报的 `kind`、`locations` 与真实路径解析后的 `cwd`，用于降低误操作风险，不能替代外部 Agent 自身与操作系统的沙箱边界。
- **Codex 非交互限制**：`codex exec --json` 无法挂起交互式审批，传 `on-request` 时自动降级为 `workspace-write` 并在 `diagnostics.permission_mode_fallback` 记录；对 Codex 任务调用 `acp_respond_permission` 返回 `permission_request_not_found`。
- **凭据归外部 CLI 管理**：插件不调用 ACP `authenticate`，不读取外部 CLI 私有凭据文件，不在包体、配置示例、任务文件或日志中保存、注入或转发凭据。调用方须避免将密钥写入 `prompt`、`metadata` 或自定义参数。
- **环境继承与隔离**：子进程以 `shell: false` 启动，默认继承宿主开发环境并过滤 `BUNNY_ACP_`、`MINIMAX_`、`NODE_TEST_` 前缀，最后叠加显式非敏感 `env` 常量（拒绝凭据风格键名或值）。Windows 上 npm / pnpm / yarn `.cmd` shim 直接解包为 Node.js 启动目标脚本，通用 `.cmd` / `.bat` 与 `.ps1` 做严格参数校验与转义。

## 无损正文与脱敏诊断

- **无损业务数据**：`output_text`、`tool_calls_summary`、任务记录正文与事件业务载荷按原样返回和保存，避免误伤代码中的 `token` / `secret` 变量名。
- **限长脱敏范围**：仅作用于插件 stderr 结构化 JSON 日志（白名单字段）、子进程 `stderr_summary` 尾部、错误消息与 `cancel_reason`。

## 数据目录布局与保留

```text
<data-dir>/
  config.json                 # 可选覆盖配置（profiles 与可选 settings）
  discovery-cache.json        # acp_discover_agents 自动发现缓存（默认 TTL 10 分钟，原子写入，环境/配置变更自动失效）
  custom-agents.json          # acp_discover_agents 注册的自定义 Agent 独立持久化（不随发现刷新丢失）
  tasks/<task_id>.json        # 每任务一个轻量 JSON 记录（schema_version: 2，含 revision 与 owner）
  tasks/<task_id>.json.lock   # 写入期间的每任务短暂独占锁（wx 创建，仅令牌匹配者释放）
```

- 流式输出、事件缓冲与挂起权限仅驻留拥有者进程内存，不在每个 chunk 写盘；仅在受理、归属变更、外部会话绑定、子进程登记/清空、写前送达标记、终态与恢复等关键节点经每任务短锁原子落盘。
- 当前版本运行时不提供自动过期清理任务或日志文件轮转；运行日志以 JSON 行写入 stderr。需要清理历史时，先停止所有共享该 `<data-dir>` 的实例并确认无残留子进程，再备份后删除不需要的 `tasks/<task_id>.json` 或 `discovery-cache.json`。

## 六类计时与可关闭项（`config.json` `settings`）

所有计时单位均为**毫秒（ms）**，合法整数范围 `0` 到 `2147483647`，非法值返回 `config_invalid`；对直接 `command` 派发同样生效：

| 配置 / 参数 | 默认值 | 含义与关闭方式 |
| - | - | - |
| 工具 `wait_ms` | 派发/审批 `25000`，查询 `0` | 范围 `0..90000`；仅限制本次 MCP 调用等待，到期返回当前快照，任务继续运行 |
| 握手 / 准备 RPC 超时 | `30000`（profile `setup_timeout_ms`） | 独立于执行静默，超时报 `request_timeout` |
| 挂起审批兜底超时 | `300000`（5 分钟） | 超时自动按 `reject_once`（无匹配则 `cancelled`）结算 |
| `settings.stall_timeout_ms` | `1800000`（30 分钟） | 执行阶段无有效 Agent 活动时静默超时（`stalled`）；审批挂起期间暂停计时；**设 `0` 关闭** |
| `settings.turn_timeout_ms` | `0`（关闭） | 单轮从受理起含准备、执行与审批的总时限，到期报 `timed_out`；**默认 `0` 关闭** |
| `settings.acp_idle_unload_ms` | `0`（关闭，逐轮退出） | 健康 ACP 轮次完成后保留空闲连接（最多 4 条 LRU），到期卸载并释放 `owner`；Codex 始终逐轮退出；**默认 `0` 关闭** |

## 多实例排障表

v2.1 取消了全局单实例锁假设，支持多个 stdio 服务共享同一 `<data-dir>`，按每任务 `owner` + `revision` + 短锁保证隔离：

| 现象 / 错误 | 根因 | 排查与处理 |
| - | - | - |
| `acp_inspect` 返回 `task.snapshot_source: "disk"` 且 `pending_permissions: []` | 当前实例不是该任务活跃轮次的拥有者，挂起审批与流式事件只驻留在拥有者内存 | 查看 `task.state`：若为 `waiting_permission`，**回到拥有者实例**处理审批，切勿误判为无需审批或在只读实例调用 `acp_respond_permission`。 |
| `task_owner_conflict`（`details.reason: "foreign_owner"`） | 另一存活实例正持有该任务的活跃轮次或空闲 ACP 连接 | 只读 `acp_inspect` 跟踪状态，或回原拥有者实例执行取消/审批/续派；不要在错误进程上反复轮询控制。 |
| `task_owner_conflict`（`"lock_busy"` / `"stale_revision"`） | 另一实例正在短暂写盘、恢复认领或已推进任务修订号 | 等待片刻后用 `acp_inspect` 重读最新磁盘快照再决定下一步。 |
| `task_owner_unknown`（`"identity_unknown"`） | 旧活动记录缺少 `owner`、权限不足，或受管子进程退出未确认 | 禁止强行接管或盲目重试（`force_resume` 不绕过）；停齐相关实例后离线核验进程与任务文件。 |
| `acp_inspect` 反复提前返回非终态（`timed_out: false`）且 `snapshot_source: "disk"` | 外部拥有者进程可能已异常退出，但只读查询不会主动改写磁盘 | 检查目标 `cwd` 工作区改动；确认安全后显式调用 `acp_dispatch({ task_id, prompt, force_resume: true })` 触发按需锁内孤儿核验与恢复，或重启宿主触发启动恢复。 |
| 存在长期残留的 `tasks/<task_id>.json.lock` | 锁持有者身份无法确认已退出，为防并发破坏已主动停写 | 停止所有共享该 `<data-dir>` 的实例，确认无本插件子进程存活后，人工核对并删除残锁文件再重启。 |

## 进程管理与收尾

- **进程树终止**：Windows 使用 `taskkill /PID <pid> /T /F` 并以直接 PID 终止兜底；POSIX 以独立进程组启动并使用 `process.kill(-pid, "SIGKILL")` 兜底。
- **取消与退出确认**：`acp_cancel` 立即返回 `cancelling` 并结算挂起审批；宽限期后强制回收进程树，确认退出置 `cancelled` + `forced_cancel: true`，无法确认退出置 `unknown` 并保留 `active_child` 供后续核验。
- **启动与按需恢复**：恢复前同时核验 `owner`（PID + 系统启动时间）与 `active_child`（PID + 系统启动时间）；PID 复用只证明旧进程已退出，绝不向无关新进程发信号。
- **宿主关闭**：`server.mjs` 在 stdin EOF、`SIGINT` 或 `SIGTERM` 时调用 `runtime.close()`，中止在途任务、卸载全部空闲 ACP 连接并释放 `owner`。

## v2.1 升级与降级步骤（禁止新旧并行写入）

> **重要**：旧版序列化器可能丢弃 v2.1 扩展字段（`revision`、`owner`、`launch` 诊断等），**严禁新旧版本实例并行读写同一 `<data-dir>`**。

### 升级步骤（旧版 → v2.1）

1. **停写与收尾**：停止新派发，等待在途任务进入终态，或显式 `acp_cancel` 并用 `acp_inspect` 核验所有子进程已退出。
2. **全停旧实例**：关闭所有共享同一 `<data-dir>`（默认 `~/.bunny-acp-conductor/`，或 `BUNNY_ACP_DATA_DIR`）的旧版 MCP Server / 宿主进程，确认无残留外部 CLI 子进程。
3. **完整备份**：整目录备份 `<data-dir>` 与旧版插件包，并记录升级前后的提交哈希或版本号。
4. **冷启动验证**：替换为新版插件包，首次启动保持默认 `settings.acp_idle_unload_ms: 0`（关闭空闲复用）：
   - 调用 `acp_inspect({ list_history: true })` 确认既有 schema v2 历史可读（旧记录按需在首次合法写入时才补齐扩展字段，不批量改写）；
   - 执行一轮冷启动 `acp_dispatch` 与同会话续派；
   - 如有双实例场景，启动第二实例验证只读 `acp_inspect`（`snapshot_source: "disk"`）不干扰首实例。
5. **按需启用复用**：确认冷启动与多实例只读稳定后，再按需在 `config.json` 设置正值 `settings.acp_idle_unload_ms`。

### 降级回退步骤（v2.1 → 旧版）

1. **全停新版实例**：停止所有新版 MCP Server / 宿主进程，确认全部活跃及空闲 ACP 子进程已退出。
2. **保留新版副本**：将当前新版 `<data-dir>` 另存为独立备份副本（避免丢失升级后新增的任务记录）。
3. **恢复兼容快照**：将升级前备份的 `<data-dir>` 快照、配置与旧版插件包恢复到原路径；如旧快照含残留锁文件，确认无运行实例后移除锁文件。
4. **单实例核对**：启动单个旧版实例，调用查询确认历史可读；升级快照之后产生的新任务仅保存在新版副本中，须人工核对对应 `cwd` 工作区与外部会话，**严禁自动重放**。

## 疑似凭据泄露的响应

1. 立即在外部 Agent 侧轮换或撤销对应凭据，检查该 CLI 自身配置与日志。
2. 停止所有共享数据目录的实例并备份 `<data-dir>`，检查 `tasks/*.json`、`custom-agents.json` 与宿主 stderr 日志中是否存在未脱敏内容。
3. 使用干净的数据目录或移除受影响任务文件后重启，并记录复现步骤反馈。
