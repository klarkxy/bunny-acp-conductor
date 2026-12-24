# v2.1 旧版测试行为到五工具入口迁移映射（Issue #55）

本文档记录 `test/conductor*.test.mjs`、`test/store*.test.mjs`、权限与进程测试中所有用户可见行为向五工具入口（`acp_discover_agents`、`acp_dispatch`、`acp_inspect`、`acp_respond_permission`、`acp_cancel`）的迁移映射，作为后续在 #56 移除旧版并行运行时与旧工具 API 时的覆盖审计基线。

## 一、#41 八项黑盒回归并入默认套件状态

临时回归隔离文件 `test/dispatch.regression.mjs`、`test/fixtures/dispatch-auth.mjs` 与 `package.json` 的 `test:regressions` 脚本均已移除；八项黑盒回归全部直接由 `npm test` 执行：

| # | 回归项 | 关联子单 | 默认套件测试位置 | 验证类型 |
| - | - | - | - | - |
| 1 | 首轮 ACP 派发 | #41 | `test/dispatch.test.mjs`（`baseline: first ACP turn through stdio MCP`） | 模拟 Agent（stdio） |
| 2 | ACP 双实例归属隔离 | #43 | `test/dispatch-owner.test.mjs`（`acp-owner: a second reader leaves the live task running`） | 模拟 Agent（stdio） |
| 3 | Codex 双实例归属隔离 | #43 | `test/dispatch-owner.test.mjs`（`codex-owner: a second reader leaves the live task running`） | 模拟 Agent（stdio） |
| 4 | 跨实例旧快照刷新与控制隔离 | #44 | `test/dispatch-snapshot.test.mjs`（`snapshot: an early reader observes completion ...`） | 模拟 Agent（stdio） |
| 5 | 幂等同键并发去重 | #45 | `test/dispatch.test.mjs`（`idempotency: same key in one stdio write creates one task`） | 模拟 Agent（stdio） |
| 6 | 建会话鉴权失败送达标记 | #46 | `test/dispatch-delivery.test.mjs`（`auth: session/new fails before prompt delivery`） | 模拟 Agent（stdio） |
| 7 | Codex 可恢复错误后成功终态 | #49 | `test/dispatch-retry.test.mjs`、`test/dispatch-codex.test.mjs` | 模拟 Agent（stdio） |
| 8 | `session/load` 回放与他会话隔离 | #50 | `test/dispatch.test.mjs`（`history: session/load excludes replay and other sessions`）、`test/dispatch-history.test.mjs` | 模拟 Agent（stdio） |

## 二、测试分类口径

| 类别 | 说明 | #56 移除旧 API 后去向 |
| - | - | - |
| **模拟 Agent（五工具 stdio / runtime）** | 通过真实 `server.mjs` stdio 或 `ConductorCoreV2` 五工具验证端到端行为，不依赖本机 PATH、登录态或网络。 | 长期保留在默认 `npm test`。 |
| **传输 / 存储 / 权限 / 进程底层单测** | 直接验证 `AcpConnection`、`AcpTransport`、`CodexDriver`、`TaskStore`、`task-lock`、`PermissionController`、`PermissionCoordinator`、`TurnController`、`TurnWatchdog`、`process-identity`、`profiles`、`discovery`。 | 长期保留在默认 `npm test`。 |
| **真实 CLI 联调（#57）** | `scripts/run-agent-matrix.mjs` 与 `test/agent-matrix.test.mjs` 负责真实外部 CLI 联调的分场景判定与契约测试。 | 联调脚本按需手工运行；契约单测保留在 `npm test`。 |
| **旧版专有契约（有意废弃）** | 仅针对旧版多工具名称（`acp_create_task`、`acp_follow_up`、`acp_get_status`、`acp_wait`、`acp_list_events`、`acp_get_result`、`acp_get_transcript`、`acp_cancel_task`、`acp_list_agents`）与旧 `ConductorStore` 内部 API 的专有断言。 | 有效行为已全部迁移到下表新测试；旧版测试文件可在 #56 随旧实现安全删除。 |

## 三、旧测试文件逐项映射

### 1. `test/conductor.test.mjs`（旧版核心派发、恢复与并发）

| 旧版用例行为 | 五工具新入口 | 目标 v2 测试 | 类别 / 说明 |
| - | - | - | - |
| 首轮新建 + 同会话续派（L74） | `acp_dispatch` | `test/conductor-e2e.test.mjs:64`、`test/dispatch.test.mjs:4`、`test/acp-connection-reuse.test.mjs:281` | 模拟 Agent（五工具） |
| 幂等重试复用任务/轮次不重发 prompt（L140） | `acp_dispatch` | `test/conductor-e2e.test.mjs:64`、`test/conductor-v2.test.mjs:155`、`test/v2-stdio-migration.test.mjs`（`concurrent create`） | 模拟 Agent（五工具） |
| 写前/发现失败后允许同键安全重试（L197） | `acp_dispatch` | `test/conductor-v2.test.mjs:245` | 模拟 Agent（五工具） |
| 并发同键新建共享一任务、在途续派报错（L249） | `acp_dispatch` / `acp_inspect` | `test/v2-stdio-migration.test.mjs`（`concurrent create`）、`test/conductor-v2.test.mjs:125`、`test/dispatch.test.mjs:22` | 模拟 Agent（五工具）；旧 `turn_in_progress` 按 v2 契约映射为 `task_busy` / `idempotency_conflict` |
| 多任务并行执行与释放（L298） | `acp_dispatch` | `test/v2-stdio-migration.test.mjs`（`parallel calls`）、`test/acp-connection-reuse.test.mjs:520` | 模拟 Agent（五工具）；旧 `profile.max_concurrent_turns` 槽位限流为旧配置专有，v2.1 改为每任务隔离与空闲池容量上限 |
| 重启后按能力 `session/resume` / `session/load` / 回退 / 不可恢复（L370、L406、L438、L469） | `acp_dispatch` | `test/acp-session-adapters.test.mjs`、`test/v2-stdio-migration.test.mjs`（`replay`） | 模拟 Agent（五工具） |
| 宿主崩溃后重启恢复为 `interrupted` 不重放（L539） | `acp_inspect` / `acp_dispatch(force_resume)` | `test/v2-stdio-migration.test.mjs`（`host crash recovery`）、`test/conductor-v2.test.mjs:584`、`test/task-store.test.mjs:394` | 模拟 Agent（五工具） |
| 写出后断连置 `unknown`、prompt 错误置 `failed`（L599） | `acp_dispatch` / `acp_inspect` | `test/dispatch-delivery.test.mjs:104`、`test/v2-stdio-migration.test.mjs`（`cleanup matrix`） | 模拟 Agent（五工具） |
| 恢复/握手超时返回 `request_timeout` 并回收进程（L670） | `acp_dispatch` / `acp_inspect` | `test/dispatch-delivery.test.mjs:180`、`test/v2-stdio-migration.test.mjs`（`cleanup matrix`） | 模拟 Agent（五工具） |
| `beforeWrite` 写入屏障（L712） | 传输/驱动层 | `test/acp-connection.test.mjs`、`test/conductor-v2.test.mjs:907` | 底层单测 + v2 送达测试 |
| 参数/目录/内容块/映射校验失败不建任务（L756） | `acp_dispatch` | `test/tool-schemas.test.mjs`、`test/launch.test.mjs`、`test/conductor-prompt.test.mjs` | 底层单测 + 五工具校验 |
| 写盘故障 / `dispatching` 持久化失败收敛 `unknown`（L810、L864） | `acp_dispatch` / `acp_inspect` | `test/conductor-v2.test.mjs:907,981,1042` | 模拟 Agent（五工具） |
| 续派校验失败清理旧连接（L928） | `acp_dispatch` | `test/acp-connection-reuse.test.mjs:465`、`test/launch.test.mjs:122` | 模拟 Agent（五工具） |
| `runtime.close()` 中止在途准备并拒绝新请求（L970） | `runtime.close()` / stdio EOF | `test/conductor-e2e.test.mjs:168`、`test/conductor-v2.test.mjs:269,285`、`test/v2-stdio-migration.test.mjs`（`stdio server.mjs: initialize ...`） | 模拟 Agent（五工具） |

### 2. `test/conductor-events.test.mjs`（事件流、回放、迟到帧与等待）

| 旧版用例行为 | 五工具新入口 | 目标 v2 测试 | 类别 / 说明 |
| - | - | - | - |
| `normalizeSessionUpdate` 与无损载荷（L76） | 底层模块 | `test/conductor-events.test.mjs:76`（可在 #56 独立保留到事件单测）、`test/dispatch-delivery.test.mjs:112` | 底层单测 + 五工具 |
| 流式事件持久化与增量游标读取（L159、L257） | `acp_inspect(wait_ms, include_events)` | `test/conductor-v2.test.mjs:403`、`test/conductor-e2e.test.mjs:64`、`test/dispatch-snapshot.test.mjs:10` | 模拟 Agent（五工具） |
| `session/load` 回放标 `replay: true`、丢弃他会话 `ghost`（L345） | `acp_dispatch` / `acp_inspect` | `test/v2-stdio-migration.test.mjs`（`replay`、`prompt scopes`）、`test/dispatch-history.test.mjs:10` | 模拟 Agent（五工具） |
| prompt 完成后的迟到帧标 `late: true` 不改终态（L390、L459） | `acp_inspect` | `test/dispatch-history.test.mjs:10,253`、`test/task-store.test.mjs:90` | 模拟 Agent（五工具） |
| 关闭唤醒挂起等待（L429） | `acp_inspect(wait_ms)` + `close()` | `test/conductor-v2.test.mjs:1216`（close 期间外部等待安全退出） | 模拟 Agent（五工具） |
| 重启清空内存事件但保留终态记录（L491） | `acp_inspect` | `test/v2-stdio-migration.test.mjs`（`replay`）、`test/dispatch-delivery.test.mjs:112`（`checkHistory` 跨实例终态复核） | 模拟 Agent（五工具） |
| 传输同步结果钩子与同写块顺序（L688、L746） | 传输层 + `acp_dispatch` | `test/dispatch-history.test.mjs:79,91`、`test/acp-connection.test.mjs` | 底层单测 + 五工具 |
| `max_event_bytes` / `max_events_per_task` 旧版保留窗配置（L523、L825） | — | `test/task-store.test.mjs:110`（常量上限）；旧 `acp_list_events` / `acp_get_status` 专有字段（L584） | 旧版专有契约（#56 随旧工具移除） |
| 权限审计与工具调用缓存同流有序（L870） | `PermissionController` + `acp_inspect` | `test/permission-policy.test.mjs:432`、`test/dispatch-history.test.mjs:10` | 底层单测 + 五工具 |

### 3. `test/conductor-cancel.test.mjs`（取消、强杀、进程树与退出确认）

| 旧版用例行为 | 五工具新入口 | 目标 v2 测试 | 类别 / 说明 |
| - | - | - | - |
| 确认取消、重复取消幂等、无视取消宽限期后强杀进程树与孙进程（L147、L259、L1743） | `acp_cancel` / `acp_inspect` | `test/v2-stdio-migration.test.mjs`（`cleanup matrix`）、`test/lifecycle-cancel.test.mjs:780`、`test/conductor-mcp.test.mjs:325` | 模拟 Agent（五工具） |
| 取消后迟到帧与完结竞争（L350、L407、L447、L489、L525） | `acp_cancel` / `acp_inspect` | `test/lifecycle-cancel.test.mjs:402,522,1119`、`test/dispatch-history.test.mjs:253` | 模拟 Agent（五工具） |
| 写前取消（`initialize` / `session_new` / `session_load` / `set_mode`）置 `prompt_delivered: false`（L567、L620、L694、L772） | `acp_cancel` / `acp_inspect` | `test/lifecycle-cancel.test.mjs:559,603,1054`、`test/dispatch-delivery.test.mjs:336`、`test/dispatch-history.test.mjs:143,188` | 模拟 Agent（五工具） |
| 退出未确认置 `unknown`、保留 `active_child` 并交由重启恢复（L900、L951、L1028、L1090、L1164、L1640） | `acp_cancel` / `acp_inspect` / `TaskStore` | `test/lifecycle-cancel.test.mjs:865`、`test/turn-timeouts.test.mjs:865`、`test/task-store.test.mjs:580` | 模拟 Agent（五工具） + 存储单测 |
| 慢启动时间采集不挤占预算、异步落盘（L1243） | `ConductorCoreV2` | `test/conductor-v2.test.mjs:1099,1151` | 模拟 Agent（五工具） |
| `runtime.close()` 回收进程树、重启恢复 `interrupted` 与 `active_child` 生命周期（L1273、L1322、L1454、L1552） | `runtime.close()` / stdio EOF / `acp_inspect` | `test/v2-stdio-migration.test.mjs`（`stdio server.mjs`、`host crash recovery`）、`test/lifecycle-cancel.test.mjs:1191`、`test/acp-connection-reuse.test.mjs:733` | 模拟 Agent（五工具） |
| 取消结算挂起权限请求、拒绝迟到审批（L1598） | `acp_cancel` / `acp_respond_permission` | `test/lifecycle-cancel.test.mjs:107,211,685`、`test/conductor-v2.test.mjs:848` | 模拟 Agent（五工具） |
| 旧版 `dispatching` 取消与 `ConductorStore` 状态机专有断言（L835、L1693、L1776、L1897） | — | 对应 v2 统一收尾状态机由 `test/turn-controller.test.mjs`、`test/lifecycle-cancel.test.mjs`、`test/turn-timeouts.test.mjs` 覆盖 | 旧版专有契约（#56 移除） |

### 4. `test/conductor-results.test.mjs`（结果组装、分页、无损输出与脱敏诊断）

| 旧版用例行为 | 五工具新入口 | 目标 v2 测试 | 类别 / 说明 |
| - | - | - | - |
| 业务正文无损保留、错误/stderr 脱敏截断（L245、L312、L549） | `acp_dispatch` / `acp_inspect` | `test/dispatch-delivery.test.mjs:77,112,199,234,356`、`test/conductor-v2.test.mjs:344`、`test/v2-stdio-migration.test.mjs`（`cleanup matrix`） | 模拟 Agent（五工具） + 底层单测 |
| 结果分页、游标校验与非 BMP Unicode 按码点切片（L392、L484、L664、L1100） | `acp_inspect(result_cursor, max_chars)` | `test/v2-stdio-migration.test.mjs`（`pagination`）、`test/conductor-e2e.test.mjs:64`、`test/dispatch-snapshot.test.mjs:84` | 模拟 Agent（五工具） |
| 重启保留已完成结果与中断回填（L732） | `acp_inspect` | `test/task-store.test.mjs:865`、`test/dispatch-delivery.test.mjs:112`（`checkHistory` 跨实例终态复核） | 模拟 Agent（五工具） + 存储单测 |
| 取消/拒绝终态结果与排除迟到帧（L824、L860、L928、L980、L1039） | `acp_cancel` / `acp_inspect` | `test/lifecycle-cancel.test.mjs:402,780,865`、`test/dispatch-history.test.mjs:253` | 模拟 Agent（五工具） |
| 旧 `acp_get_result` / `acp_get_transcript` / `assembleTurnResult` 专有字段（L104–L205、L699、L900） | — | v2 统一通过 `acp_inspect` 返回 `events` 与 `result` | 旧版专有契约（#56 移除） |

### 5. `test/conductor-mcp.test.mjs`（stdio MCP 协议入口）

| 旧版用例行为 | 五工具新入口 | 目标 v2 测试 | 类别 / 说明 |
| - | - | - | - |
| `initialize`、`tools/list`、`tools/call`、派发/续派/检查/取消/EOF 退出（L143、L265、L325） | 全部五工具 + `server.mjs` | `test/conductor-mcp.test.mjs`（本身已是五工具测试，保留）、`test/mcp-server.test.mjs`、`test/v2-stdio-migration.test.mjs` | 模拟 Agent（五工具 stdio，保留） |

### 6. `test/store-core.test.mjs` & `test/store-result-finalization.test.mjs`（旧 `ConductorStore` 包装层）

| 旧版用例行为 | 五工具新入口 | 目标 v2 测试 | 类别 / 说明 |
| - | - | - | - |
| 单任务 JSON 原子持久化、失败不污染磁盘/内存、并发写锁与修订号校验 | `TaskStore` + `task-lock` + `acp_dispatch` | `test/task-store.test.mjs`、`test/task-lock.test.mjs`、`test/conductor-v2.test.mjs:907,981,1042` | 存储底层单测 + 五工具 |
| 幂等去重、并发竞争与 `force_resume` 恢复门槛 | `DispatchReservations` + `TaskStore` + `acp_dispatch` | `test/reservation.test.mjs`、`test/conductor-v2.test.mjs:125-285,584`、`test/dispatch-snapshot.test.mjs:107` | 底层单测 + 五工具 |
| 旧 `ConductorStore` 的 `bindSession` / `writeTurnRequest` / `ensureTurnResult` / `superseded_by_task_id` 专有接口 | — | v2 直接操作 `TaskStore` | 旧版专有契约（#56 随 `src/store.mjs` 一并移除） |

### 7. `test/permission-integration.test.mjs`、`test/permission-policy.test.mjs`、`test/process-identity.test.mjs`

| 测试文件 | 覆盖层 | 五工具端到端补充 | #56 后去向 |
| - | - | - | - |
| `test/permission-policy.test.mjs` | `PermissionController` + `PermissionCoordinator` 四档策略、路径越界、并发请求与脱敏审计 | `test/v2-stdio-migration.test.mjs`（`permissions`）、`test/dispatch-snapshot.test.mjs:132` | 底层单测全部保留 |
| `test/permission-integration.test.mjs` | 其中 L78–L849 使用旧版 `acp_create_task` + 旧 `ConductorStore`（含 L808–L849 挂起审批期间断连）；L851、L943 直接测 `PermissionCoordinator` | 五工具 `readonly` / `on-request` / 并发审批 / 取消结算已由 `test/v2-stdio-migration.test.mjs`（`permissions`）、`test/conductor-v2.test.mjs:466,848`、`test/lifecycle-cancel.test.mjs:107,685`、`test/dispatch-delivery.test.mjs:123,319` 覆盖 | 旧 `acp_create_task` 集成段（L78–L849）在 #56 清理；`PermissionCoordinator` 与协议审计单测保留 |
| `test/process-identity.test.mjs` | Windows/POSIX 进程身份探针（PID 复用、ESRCH、超时不确定性、自进程启动时间核验） | 五工具孤儿回收与双读探活由 `test/task-store.test.mjs`、`test/dispatch-owner.test.mjs`、`test/conductor-v2.test.mjs:1216` 覆盖 | 底层单测全部保留 |

## 四、平台分支与跳过说明

默认 `npm test` 会在 Windows 和 Linux 各自执行适用的平台分支，不跳过任何五工具黑盒回归用例：

- **Windows（`win32`）**：执行全部 Windows `.cmd` / `.ps1` 包装器测试与 Windows 进程树回收断言；仅跳过 1 项需 POSIX 符号链接语义的底层路径单测（`test/permission-policy.test.mjs:357`，`requires POSIX symlink semantics`）。
- **Linux（`linux`）**：执行全部 POSIX 符号链接、PATH 与进程组回收断言；仅跳过 4 项需 Windows `.cmd` / `.ps1` 包装器的底层单测（`test/acp-connection.test.mjs:1493,1549`、`test/codex-driver.test.mjs:770,853`，`requires Windows command wrappers`）。
