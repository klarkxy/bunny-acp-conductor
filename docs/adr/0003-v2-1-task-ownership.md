# ADR 0003：v2.1 任务归属、送达状态与兼容契约

- 状态：Accepted（随本 ADR 合入生效，运行时分批实现）
- 日期：2026-12-20
- 子单 [#42](https://github.com/klarkxy/bunny-acp-conductor/issues/42) · 总单 [#40](https://github.com/klarkxy/bunny-acp-conductor/issues/40)

同机两个 stdio 服务共用数据目录时，B 打开任务库可能清理 A 仍在用的子进程，也可能一直读到旧的 running。服务必须先确认谁控制任务，再决定能否写入或清理。读取历史本身不授予控制权。

## 1. 对 [ADR 0002](./0002-v2-thin-substrate.md) 的修订

| 原段落 | v2.1 决定 |
| - | - |
| §1 存储层、§5.1 宿主前提、§5.3 启动恢复 | 取消全局单实例假设。按任务互斥，先查服务再查子进程，按第 2 节恢复 |
| §5.2 固定字段和写盘时机、§5.3 历史列表 | schema v2 加可选字段，按修订号写入，外部查询重读磁盘 |
| §1 子进程生命周期、§3.1 关闭、§4.3 第 5–6 步 | 默认逐轮关闭。仅 ACP 可显式启用空闲复用，退出未确认时保留身份 |
| §3.2 会话恢复、§4.3 第 4 步 | 保留显式恢复门槛，按协商能力选 resume 或 load。续派沿用任务 cwd，显式传入须匹配 |
| §3.2–3.3 驱动事件与取消、§4.6 后台收尾 | 按本轮证据判送达，区分取消受理和实际退出 |
| §4.3 metadata、§5.1 内存幂等 | 解析前预约，同键绑定原轮次 |
| §4.3–4.5 返回与等待 | 增加可选观察字段，隔离外部控制，执行期限独立于工具等待 |

其余沿用，尤其是 §1.1、§2、§3 的内容块与权限策略、§4 的请求结构与分页、§5 单任务 JSON 和 §6 脱敏。§7–8 保留为 v2 追溯。Node.js 20+、零第三方运行时依赖、可选 config.json，无强制 Hub、数据库或全目录常驻锁。业务正文及工具结果完整保留，插件日志、错误和 stderr 摘要限长脱敏。凭据由 CLI 管理，调用方须避免把凭据写进 prompt、参数或输出，插件不持久化认证材料。

## 2. 归属与写入（#43、#44）

| 身份 | 范围与证据 |
| - | - |
| 服务实例 | 每次启动生成随机 owner.instance_id，另存服务 owner.pid 与操作系统创建时间 owner.process_started_at（UTC ISO 字符串）。随机 ID 区分实例，PID 与系统时间配对探活 |
| 任务 | task_id 在数据目录内唯一，对应 tasks/`<task_id>`.json 和非负安全整数 revision |
| 轮次 | 每次受理生成 turn_id，turn_index 从 1 递增。同任务至多一轮活动，回调还须匹配本轮运行实例 |
| 外部会话 | external_session_id 是驱动作用域内的 ACP sessionId 或 Codex thread_id，建立前为 null，可跨轮恢复，不能证明控制权 |
| 子进程 | active_child.pid 与新增 process_started_at 配对。原 started_at 是登记时间，command 供诊断。取不到系统时间记 null，禁止拿登记时间代替 |

下表适用于启动扫描和按需访问。控制包括续派、force_resume、取消、审批。所有写入都走锁内复核。

| 判断 | inspect / 历史 | 控制与恢复 |
| - | - | - |
| 本实例持有且有匹配的 run | 读内存，可等事件、看部分结果与审批 | 可取消、响应本轮审批。新续派报 task_busy，幂等命中例外 |
| 其他 owner 存活 | 只读最新磁盘快照 | task_owner_conflict，回原服务操作。禁止清理和改写 |
| 原 owner 已确认退出 | 可读磁盘 | 仅恢复者可锁内核验子进程。确认清理完成后释放，按恢复资格争用下一轮 |
| 身份不明，包括旧活动文件缺 owner、权限不足或证据矛盾 | 只读磁盘，报告不确定原因 | task_owner_unknown，保留记录，等待核验，禁止发信号或抢占 |
| 已释放终态，无受管子进程 | 读最新历史 | 取消按 already_terminal 返回，审批报 permission_request_not_found。续派锁内抢占并重新校验 |

探针须能区分进程存在且创建时间匹配、可靠确认不存在或 PID 已复用、无法判断。PID 复用只证明旧进程已退出，绝不向新进程发信号。仅当原服务确认退出且受管子进程身份仍匹配，才可回收其进程树。确认退出或确认从未启动后才清空 active_child，将未完成轮次及任务记 interrupted，保留历史、外部 ID 和送达证据。子进程去向不明则保留身份并阻止接管。PID、文件年龄、等待超时均不能单独作为杀进程依据。

1. 校验 task_id 仅含 ASCII 字母、数字、下划线和连字符。用 node:fs 的独占创建（wx）取得每任务短锁，记录持锁实例与随机令牌。竞争者有界退避。仅令牌匹配者释放。崩溃残锁须证明持有者退出且能排除换锁竞态才可清除，否则停写，停齐实例后离线核验清理。禁止超时删锁。
2. 锁内重读最新文件，核对预期 owner、revision、活动轮次与状态。新建要求文件不存在，首次 revision 为 1。旧写入或锁竞争到期报 task_owner_conflict，重读后重新决策。每次提交 revision 加一，同目录唯一临时文件写完原子 rename，失败保留旧记录。释放锁后才等待 Agent。耗时清理先锁内登记恢复者独占权并保留原进程证据，结束时再次锁内复核。
3. 在受理、归属变更、子进程和会话登记、发送前、终态或恢复等关键点提交。发送前先持久化送达不确定标记，提交失败禁止发送。流式事件、审批 Promise 和逐块文本只在内存。终态落盘失败必须向调用者报告 task_persist_failed，保留可检查的内存结果，禁止假报成功。

外部详情、列表和分页每次重读或按最新 revision 失效，禁止旧缓存覆盖本地 run。详情 wait_ms 为 0 只读一次，正值对非终态按剩余预算异步退避重读，变化或终态立即返回，到期 timed_out=true。列表忽略等待。磁盘只能返回已提交内容，pending_permissions=[] 不代表无需审批，事件页为空时 next_cursor 保持 after_cursor。跨轮先核对 result.turn_id，再使用结果游标。

## 3. 五工具与送达（#46、#47、#49、#50、#53）

沿用 [五工具 schema](../../src/tool-schemas.mjs)。acp_discover_agents 只探测，acp_dispatch 新建或续派，acp_inspect 读详情或列表，acp_respond_permission 结算挂起项，acp_cancel 受理取消。四档仍为 readonly、workspace-write（默认）、full-auto、on-request。状态仍为 starting、running、waiting_permission、cancelling、completed、failed、cancelled、interrupted、unknown。

下表前四项位于 dispatch 和审批成功响应顶层、inspect 详情的 task 及列表的 tasks[]，描述相应轮次。终态同时冻结在该轮 diagnostics（任务文件 turns[].diagnostics、详情 task.turns[].diagnostics 与 result.diagnostics、内联终态 diagnostics）。旧响应可省略，无法测量用 null。

| 可选字段 | 类型、缺省与含义 |
| - | - |
| phase | 字符串，缺省 null。启动 spawn、initialize、session_new / session_load / session_resume、configure、write、execute、waiting_permission、finalize。终态保留最后业务或失败阶段 |
| last_activity_at | UTC ISO 字符串，未收到本轮有效活动为 null |
| silent_for_ms | 非负整数，执行静默累计毫秒，执行前 null，执行开始为 0，审批时冻结 |
| elapsed_ms | 非负整数，从受理到快照或终止的毫秒数，开始为 0，缺省 null |
| snapshot_source | 字符串，位于 dispatch、审批响应顶层及 inspect 的 task / tasks[]，local 表示本地运行快照，disk 表示磁盘。缺省 null，按读取来源生成，不写入历史 |

磁盘上的计时值只代表提交时刻。diagnostics.prompt_delivered 仅取布尔 false、布尔 true 或字符串 "unknown"。旧记录缺值按 "unknown" 读，旧版按终态推算的 true 缺乏独立证据时也按不确定处理。

- 确认尚未写出为 false，包括建会话鉴权失败、写前取消。开始写 ACP session/prompt 或 Codex stdin 后可能已写出即为 "unknown"。启动成功、拿到会话 ID、管道写成功均不足以确认。
- 只有匹配本轮的协议受理或执行证据才置 true，例如对应 prompt 成功响应、Codex 本轮 turn.started。已确认后断连仍保留 true。隔离 load 回放、其他会话、迟到事件和过程消息。可恢复错误后以真实终态为准。
- 完成、取消、超时和 EOF 共用一次收尾，先取得收尾权者决定原因。取消先到则阻止后续写出，结算全部审批，清理定时器并唤醒等待者，发协议取消，宽限期后按需回收。重复取消不延长期限。保留部分输出、退出码、信号、方法与脱敏根因。强制回收且确认退出才标 forced_cancel=true。退出未确认记 unknown 并保留身份，迟到回调不能覆盖终态。

### 错误映射

请求拒绝返回 ok=false 和 error。已受理返回 ok=true，执行失败看 state 与 error（详情看 task.state 和 result.error）。error 沿用 code、message、retryable、details。下表为目标契约，新增错误码不代表当前包已支持。

| 条件 | 层级与 code | 调用方处理 |
| - | - | - |
| 外部控制、锁竞争或旧版本写 | 请求 task_owner_conflict | details.reason 区分 foreign_owner、lock_busy、stale_revision，重读或回原实例 |
| 归属或退出证据不足 | 请求 task_owner_unknown | 人工核验，force_resume 不绕过 |
| 同键异参 | 请求 idempotency_conflict | 修正参数或明确发起新操作 |
| 中断、未知、强制取消后缺确认 | 请求 task_resume_confirmation_required | 检查工作区后显式 force_resume=true |
| 缺会话 ID | 请求 external_session_id_missing | 由调用方决定是否另建 |
| 无恢复能力、会话丢失、鉴权失败 | 已受理 failed，分别为 session_resume_unsupported、session_not_found、auth_required | 保留原 ID，禁止静默新建 |
| 握手或准备 RPC 超时 | 已受理 failed，request_timeout | 查 phase 与方法 |
| 执行静默、整轮到期 | 已受理 failed，分别为 stalled、timed_out | 统一取消回收，保留耗时和部分结果 |
| 执行中异常退出 | 已受理 agent_process_exited，结果不确定时 unknown | 查送达与工作区，禁止自动补发 |

以上执行错误若无法确认退出，state 一律 unknown，保留原错误原因。ACP 协商支持时优先 session/resume，明确不支持且允许 load 才用 session/load。超时、鉴权失败、断连与会话丢失均不得触发隐式回退。Codex 用原 thread_id 续派。

## 4. 六种计时（#48、#54）

可选 config.json 的 settings 下三个新值均为 0 到 2147483647 的整数毫秒，0 关闭对应功能，非法值报 config_invalid。直接 command 同样适用。期限使用单调时钟，UTC 仅供展示。

| 计时 | 起止与到期行为 |
| - | - |
| 工具等待 | wait_ms 范围 0..90000，dispatch 和审批默认 25000，inspect 默认 0。只限制本次等待，返回快照，详情及审批可置 timed_out=true，任务继续 |
| 握手 | initialize 和准备 RPC 各用驱动请求期限，独立于发现探针和执行静默。超时报 request_timeout |
| 审批 | 每项自挂起起默认 300000 ms，超时 reject_once，无匹配则 cancelled。仍按权限规则处理，重复响应报 permission_request_not_found |
| settings.stall_timeout_ms | 默认 1800000。进入执行后仅当前轮有效 Agent 事件清零。inspect、ping、回放、日志无效。首项挂起暂停，最后一项结算后沿用剩余预算 |
| settings.turn_timeout_ms | 默认 0。从受理起含准备、执行与审批，审批期间继续计时，到期即结算全部审批并收尾。先到期限生效 |
| settings.acp_idle_unload_ms | 默认 0，逐轮关闭。正值从健康 ACP 轮次完成进入空闲起算，到期卸载。审批属于活动轮次。Codex 始终逐轮退出 |

空闲连接单独限量管理，终态 active_child=null，保留 owner 至卸载。仅同实例、任务、外部会话、cwd、兼容启动配置及权限边界可复用。卸载、接管与续派互斥。每轮重建审批、回调、缓存和时钟。连接失效仅在确认尚未发送时可冷恢复，关闭服务也回收空闲资源。

## 5. 幂等（#45）

新建键是 (bunny_item_id, bunny_task_id, idempotency_key)，缺失业务 ID 归一为 null。续派键是 (task_id, idempotency_key)，两类分域。未给非空键则跳过去重。结构校验后、首次异步解析前，在进程内同步预约共享 Promise，命中早于 busy 判断和恢复副作用。

稳定指纹包含目标、启动参数、cwd、prompt、模型、模式、权限、恢复参数、业务 ID 和 MCP 选项，规范化对象键序，保留数组顺序及省略语义，排除 wait_ms、max_chars 和键本身。同参共享原 task_id 与 turn_id，各按自身预算和页长读原轮。后来轮次不能替代原结果。提交前确定未执行的失败释放预约，已创建或送达不明则保留映射至进程结束。键和指纹材料不另行落盘。跨进程只串行化同一任务写入，重启或换服务后新建无去重保证。

## 6. 调用示例

每项的 input 是现有工具参数，output 摘录 v2.1 目标响应。前四项按顺序发生在 A 和 B，后两项是独立故障场景。旧客户端可忽略新增字段，旧服务缺字段时不能推断已送达或可接管。

```json
[
  {
    "case":"A 新建",
    "tool":"acp_dispatch",
    "input":{"agent_id":"opencode","prompt":"检查构建","permission_mode":"on-request","metadata":{"idempotency_key":"check-1"},"wait_ms":0},
    "output":{"ok":true,"task_id":"task_a","turn_id":"turn_a","state":"starting","phase":"spawn","snapshot_source":"local","elapsed_ms":0,"silent_for_ms":null,"last_activity_at":null}
  },
  {
    "case":"B 外部只读查询，到期未见变化",
    "tool":"acp_inspect",
    "input":{"task_id":"task_a","wait_ms":200,"include_events":true,"after_cursor":2},
    "output":{"ok":true,"timed_out":true,"task":{"task_id":"task_a","state":"running","snapshot_source":"disk"},"pending_permissions":[],"events":{"events":[],"next_cursor":2,"has_more":false}}
  },
  {
    "case":"A 同键重试，仍是第一轮",
    "tool":"acp_dispatch",
    "input":{"agent_id":"opencode","prompt":"检查构建","permission_mode":"on-request","metadata":{"idempotency_key":"check-1"},"wait_ms":5000},
    "output":{"ok":true,"task_id":"task_a","turn_id":"turn_a","state":"waiting_permission","pending_permissions":[{"request_id":"req_a","kind":"execute","available_decisions":[{"kind":"allow_once","option_id":"once","name":"允许一次"}]}]}
  },
  {
    "case":"A 审批后继续",
    "tool":"acp_respond_permission",
    "input":{"task_id":"task_a","request_id":"req_a","decision":"allow_once","wait_ms":0},
    "output":{"ok":true,"task_id":"task_a","request_id":"req_a","applied":true,"state":"running","pending_permissions":[]}
  },
  {
    "case":"写后断连，未能确认执行结果或退出",
    "tool":"acp_inspect",
    "input":{"task_id":"task_b"},
    "output":{"ok":true,"task":{"task_id":"task_b","state":"unknown"},"result":{"final":true,"state":"unknown","error":{"code":"agent_process_exited"},"diagnostics":{"phase":"write","prompt_delivered":"unknown"}}}
  },
  {
    "case":"重启后已确认原服务和子进程退出，检查 interrupted 轮次及工作区后显式恢复",
    "tool":"acp_dispatch",
    "input":{"task_id":"task_c","force_resume":true,"prompt":"仅汇报现有改动","wait_ms":0},
    "output":{"ok":true,"task_id":"task_c","turn_id":"turn_c2","external_session_id":"sess_c","state":"starting"}
  }
]
```

## 7. 文件兼容与升降级

旧 schema v2 终态示例，字段对应 [toTaskDocument](../../src/task-store.mjs)。

```json
{
  "schema_version":2,"task_id":"task_c","agent_id":"opencode","profile_id":"opencode",
  "driver":"acp","launch":{"command":"opencode","args":["acp"]},"cwd":"/repo",
  "external_session_id":"sess_c","lifecycle_state":"interrupted","permission_mode":"workspace-write",
  "model":null,"mode":null,"forced_cancel":false,"metadata":{"bunny_item_id":null,"bunny_task_id":null},
  "active_child":null,"active_turn_id":null,"latest_turn_id":"turn_c1","last_error":null,
  "created_at":"2026-12-20T00:00:00Z","updated_at":"2026-12-20T00:00:10Z",
  "turns":[{"turn_id":"turn_c1","turn_index":1,"prompt":"检查构建","state":"interrupted",
    "stop_reason":null,"output_text":"","tool_calls_summary":[],"usage":null,"error":null,
    "diagnostics":null,"forced_cancel":false,"started_at":"2026-12-20T00:00:00Z","completed_at":"2026-12-20T00:00:10Z"}]
}
```

扩展写入示例，独立的新任务在发送前提交，仍为 schema v2。

```json
{
  "schema_version":2,"task_id":"task_a","agent_id":"opencode","profile_id":"opencode",
  "driver":"acp","launch":{"command":"opencode","args":["acp"]},"cwd":"/repo",
  "external_session_id":"sess_a","lifecycle_state":"running","permission_mode":"on-request",
  "model":null,"mode":null,"forced_cancel":false,"metadata":{"bunny_item_id":null,"bunny_task_id":null},
  "revision":4,"owner":{"instance_id":"84d569a7-f03f-4354-a641-1818a57b1328","pid":4100,"process_started_at":"2026-12-19T23:59:00Z"},
  "active_child":{"pid":4200,"started_at":"2026-12-20T00:00:01Z","command":"opencode","process_started_at":"2026-12-20T00:00:00.900Z"},
  "active_turn_id":"turn_a","latest_turn_id":"turn_a","last_error":null,
  "created_at":"2026-12-20T00:00:00Z","updated_at":"2026-12-20T00:00:02Z",
  "turns":[{"turn_id":"turn_a","turn_index":1,"prompt":"检查构建","state":"running",
    "stop_reason":null,"output_text":"","tool_calls_summary":[],"usage":null,"error":null,
    "diagnostics":{"phase":"write","prompt_delivered":"unknown","elapsed_ms":2000,"last_activity_at":null,"silent_for_ms":null},
    "forced_cancel":false,"started_at":"2026-12-20T00:00:00Z","completed_at":null}]
}
```

旧记录缺 revision 按 0 读取，缺 owner 按 null 读取。`launch` 在保留 `{ command, args }` 的基础上支持可选扩展字段 `source`、`driver`、`signature`、`cwd_source` 与 `summary`（仅含非敏感来源与存在性诊断）；旧记录缺 `source` 时按 legacy 兼容读取。自定义 Agent 注册独立持久化于 `<data-dir>/custom-agents.json`，与可刷新的 `discovery-cache.json` 解耦。仅终态且无活动轮次、无残留进程证据时视作已释放。旧活动记录只读待核验。读取不批量改写，首次合法写入才补齐字段。损坏或不支持的版本隔离告警，禁止覆盖。

1. 升级前停止派发，等任务结束或取消并核验退出。停止所有共享目录的旧服务，备份整个数据目录（默认 ~/.bunny-acp-conductor/，可由 BUNNY_ACP_DATA_DIR 覆盖）及旧包，记录对应版本。
2. 启动新版，保持 acp_idle_unload_ms 为 0，核对历史、结果分页、冷启动和同会话续派，再验证第二实例只读。确认后按需启用复用。旧序列化器可能丢弃扩展字段，禁止新旧服务并行写入。
3. 降级先停止全部新版并核验子进程退出，另存新版数据副本，恢复升级前配套快照、配置和旧包，再启动单个旧服务核对历史。快照之后的新任务仅在新版副本中，另行核对工作区和外部会话，禁止自动重放。
