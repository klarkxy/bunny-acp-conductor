# 任务映射与持久化存储

> **历史版本说明（v1 实现归档）**：本文记录的是早期 v1 阶段（`src/store.mjs`、`store/state.json` 与单活锁）的设计归档。当前 v2.1 已统一为单一 `src/task-store.mjs`（每任务文件 `<data-dir>/tasks/<task_id>.json`、每任务短锁与多实例 `owner`/`revision` 归属），权威说明请以 [ADR 0003](./adr/0003-v2-1-task-ownership.md) 与 [security-and-operations.md](./security-and-operations.md) 为准。

本文记录 Issue #4 落地的存储实现：领域模型持久化、事务接口、幂等与并发约束、单活实例锁、启动恢复、schema 迁移与保留策略。语义依据见 [ADR 0001](./adr/0001-v1-architecture.md) 第 5、6、9 节；模块入口为 `src/store.mjs`。

## 存储形态与目录

存储采用零第三方依赖的原子 JSON 快照、每任务 JSONL 事件日志与终态结果文件，布局沿用 `src/paths.mjs`：

```text
<data-dir>/
  store/
    state.json                  # schemaVersion、tasks、bindings、turns、createIdempotency、retention
    .state.lock                 # 状态事务文件锁（短暂持有）
    .state.lock.reclaim         # 陈旧状态锁回收互斥锁（短暂持有）
    events/<task_id>.jsonl      # 归一化事件，每行含 seq
    processes.json              # 运行时自有子进程登记（task_id、pid、started_at、recorded_at），见 cancellation.md
    turns/<turn_id>.request.json # 派发前固化的请求记录（由 Issue #5 在派发前写入）
    results/<turn_id>.json      # 终态固化结果，写入后不可变
  logs/conductor.log            # 结构化日志
  .owner.lock                   # 单活实例锁：pid、pid_started_at、token、created_at、started_at、instance_id
  .owner.lock.reclaim           # 陈旧 owner 锁回收互斥锁（短暂持有）
```

锁文件均通过“写完整临时文件并 fsync → 原子硬链接到锁路径”创建，锁路径上出现的文件始终是完整载荷；临时文件在创建成功或失败后清理。

数据目录默认 `~/.bunny-acp-conductor/`，可用环境变量 `BUNNY_ACP_DATA_DIR` 或 `openStore({ dataDir })` 覆盖。`assertSafeDataDir()` 同时比较词法路径与解析真实路径后的位置：对候选路径和受保护根（`MINIMAX_DATA_DIR` 与 `~/.minimax`）各自向上查找最近已存在祖先并调用 `fs.realpathSync.native` 拼接剩余路径段；Windows 与 macOS 按大小写不敏感比较。指向受保护目录的符号链接、目录联接及其不存在的子路径都会被拒绝，`openStore()` 在创建目录后还会对真实路径再校验一次；指向合法插件自有目录的符号链接/联接可正常使用。

## 数据模型（state.json v1）

所有时间为 ISO-8601 UTC 毫秒精度字符串；插件生成的 ID 为带前缀的 UUIDv4（`ct_` 任务、`trn_` turn）。

- **ConductorTask**（`tasks[task_id]`）：`task_id`、`bunny_item_id`、`bunny_task_id`、`agent_profile_id`、`cwd`、`idempotency_key`、`request_fingerprint`、`status`、`current_turn_id`、`prompt_delivered`、`last_event_seq`、`earliest_available_seq`、`last_event_at`、`cancel_requested_at`、`created_at`、`updated_at`、`last_error`、`superseded_by_task_id`。
- **ExternalBinding**（`bindings[task_id]`，与任务 1:1）：`task_id`、`external_session_id`、`agent_profile_id`、`cwd`、`protocol_version`（恒为 1）、`agent_info`、`capabilities_snapshot`（`load_session`、`session_resume`、`prompt_capabilities`）、`last_turn_seq`、`created_at`。
- **Turn**（`turns[turn_id]`）：`turn_id`、`task_id`、`seq`（同任务从 1 递增）、`external_session_id`、`idempotency_key`（同任务唯一）、`jsonrpc_request_id`、`prompt_sha256`、`prompt_bytes`、`prompt_summary`、`phase`、`outcome`、`stop_reason`、`prompt_delivered`、`error`、`started_at`、`dispatching_at`、`dispatched_at`、`finished_at`、`forced_cancel`、`reason`。
- **CreateIdempotencyIndex**（`createIdempotency[key]`）：键为规范化 JSON 数组 `[bunny_item_id, bunny_task_id, idempotency_key]`，值为 `{ bunny_item_id, bunny_task_id, idempotency_key, task_id, request_fingerprint, updated_at }`。创建幂等的唯一性只由该索引承担，任务行本身不带该唯一约束。
- **retention**：`max_events_per_task`（0–1000000，默认 20000；`0` 表示不保留事件，窗口为空）、`max_event_bytes`（512–16777216，默认 65536；限制最终事件 JSONL 行字节数，超限时载荷替换为 `{truncated:true}`）、`superseded_task_retention_ms`（默认 `null` 表示保留）、`result_retention_ms`（默认 `null` 表示保留）。合法范围与 `config.json` 的 `settings` 校验共享 `src/limits.mjs`。

任务级 `prompt_delivered` 是 `current_turn_id` 对应 Turn 的同步投影：`prepared` 为 `false`，`dispatching`/`dispatched` 为 `"unknown"`，终态随 Turn 结果更新；无 turn 的防御性残留允许为 `null`，恢复检出后写为 `false`。

`store/processes.json` 独立于 `state.json`，由运行时通过 `ProcessRegistry` 维护本插件自有子进程登记：顶层为 `schemaVersion`、`updated_at` 与 `processes`（以 `task_id` 为键，值为 `task_id`、`pid`、`profile_id`、`started_at`（进程创建时间或 `null`）、`recorded_at`）。连接退出、回收、取消与超时清理时按 PID 匹配删除记录；启动清理只终止 `pid` 与 `started_at` 同时匹配本机进程的记录（容差 5,000ms），细节见 [cancellation.md](./cancellation.md)。

## 状态机

任务状态：`created`、`starting`、`running`、`cancelling`、`completed`、`cancelled`、`failed`、`interrupted`、`unknown`。Turn 阶段：`prepared`、`dispatching`、`dispatched` 与五个终态。

- `transitionTask({ task_id, to, patch })` 校验任务级转换；`patch` 支持 `last_error` 与 `cancel_requested_at`。`created → starting` 要求当前 turn 为 `prepared`；`starting → running` 要求当前 turn 已为 `dispatched`；进入终态时要求当前 Turn 已处于同名终态；无 Turn 的残留任务只允许直接转 `failed`。终态经 `transitionTask` 回到 `starting` 会被拒绝，续派必须走 `followUp()`，由同一次原子提交创建新 Turn 并把任务置为 `starting`。
- `transitionTurn({ task_id?, turn_id, to, patch })` 校验 Turn 阶段转换与任务状态组合，并同步任务状态与 `prompt_delivered` 投影：
  - `prepared → dispatching`：仅允许任务为 `starting`，写 `dispatching_at`，`prompt_delivered` 置 `"unknown"`。任务处于 `cancelling` 且 turn 仍为 `prepared` 时拒绝派发（`pre_dispatch_cancelled_task_cannot_dispatch`），预派发取消只能收敛为 `cancelled`。
  - `dispatching → dispatched`：要求任务为 `starting` 或 `cancelling`（后者只可能是 turn 已进入 `dispatching` 后接受取消），写 `dispatched_at`；任务为 `starting` 时转 `running`，`cancelling` 时保持 `cancelling`。
  - `dispatched → completed`：要求任务为 `running` 或 `cancelling` 且合法 `stop_reason`（`end_turn`、`max_tokens`、`max_turn_requests`、`refusal`），`prompt_delivered=true`。
  - `prepared → cancelled`：仅任务处于 `cancelling`，要求 `forced_cancel=true`、`prompt_delivered=false`、`stop_reason=null`。
- `prepared → unknown`：仅任务处于 `cancelling`，用于预派发取消无法确认终止；要求 `prompt_delivered="unknown"`、`forced_cancel=null`、`stop_reason=null`，结果评估 `evaluateTurnResult` 接受同条件的结果文件。
  - `dispatched → cancelled`：`forced_cancel=false` 允许任务为 `running` 或 `cancelling`，要求 `prompt_delivered=true` 且 `stop_reason="cancelled"`；`forced_cancel=true` 仅允许任务处于 `cancelling`，要求 `prompt_delivered="unknown"` 且 `stop_reason=null`。
  - `prepared → failed`：任务为 `created` 或 `starting`，`prompt_delivered=false`，必须提供结构化 `error`。`dispatched → failed`：任务为 `running` 或 `cancelling`，`prompt_delivered=true`，必须提供 `error`。
  - `dispatching/dispatched → unknown`：`prompt_delivered="unknown"`。`prepared → unknown` 仅在任务处于 `cancelling` 时允许（预派发取消无法确认进程退出，`reason="cancel_termination_unconfirmed"`）；其他任务的 `prepared` 运行期 `unknown` 转换保持拒绝，派发前失败收敛为 `failed`，确认终止的预派发取消收敛为 `cancelled`。
  - `interrupted` 仅由启动恢复产生；运行期 `transitionTurn` 拒绝该转换。
- `transitionTurn` 的 `patch.outcome` 接受 ≤256 字符且无控制字符的字符串或 `null`，`patch.reason` 接受 ≤512 字符且无控制字符的字符串或 `null`；超出边界返回 `store_validation_failed`。
- `transitionTurn(input, { result })`：当第二参数提供 `result` 且目标为终态时，事务内先校验结果（`evaluateTurnResult`）并原子写入 `store/results/<turn_id>.json`，随后提交状态；结果不兼容或已存在时保持原状态并返回校验/不可变错误。`ensureTurnResult({ task_id, turn_id, result })` 为已终态但缺少结果文件的 turn 补写结果，结果已存在时返回既有内容。
- 非法转换抛出 `StoreError`（`code="invalid_state_transition"`，`details` 含 `from`、`to`、`task_id`、`turn_id`、`reason`），状态文件保持不变；传入 `logger` 时记录 `invalid_state_transition` 警告。终态 Turn 不可再次转换。

## 主要接口

`openStore(options)` 打开数据目录并返回 `ConductorStore`；`options` 支持 `dataDir`、`env`、`homedir`、`now`、`logger`、`processProbe`、`ownerLock`（默认 `true`）、`recoverOnOpen`（默认 `true`）、`migrations`、`retention`、`lockTimeoutMs`、`lockPollMs`。`store.close()` 等待已排队事务完成并释放单活实例锁。

读写接口：

| 分类 | 方法 |
| - | - |
| 生命周期 | `open()`、`close()`、`dataDir`、`paths`、`schemaVersion`、`getStats()` |
| 读取 | `getTask(task_id)`、`listTasks()`、`listTasksByBunny(bunny_item_id, bunny_task_id)`、`lookupCreateIdempotency({ bunny_item_id, bunny_task_id, idempotency_key })`、`getBinding(task_id)`、`getBindingBySessionId(external_session_id)`、`getTurn(turn_id)`、`getCurrentTurn(task_id)`、`getTurnByIdempotencyKey(task_id, idempotency_key)`、`listTurns(task_id)`、`findInFlightTurnBySession(external_session_id)`、`hasInFlightTurn(task_id)` |
| 创建与续派 | `createTask(input, { maxConcurrentTurns })`、`followUp(input, { maxConcurrentTurns })`、`bindSession(input)` |
| 请求记录与更新 | `writeTurnRequest({ task_id, turn_id, request })`、`readTurnRequest(turn_id)`、`updateTask(task_id, patch)`、`transitionTask(input)`、`transitionTurn(input, options)`、`writeTurnResult({ task_id, turn_id, result })`、`ensureTurnResult({ task_id, turn_id, result })`、`readTurnResult(turn_id)` |
| 恢复与维护 | `recoverOnStartup({ now })`、`repairCreateIdempotencyIndex()` |
| 保留策略 | `getRetentionPolicy()`、`setRetentionPolicy(patch)`、`applyEventRetention(task_id)`、`purgeSupersededTasks({ older_than_ms, now })`、`purgeExpiredResults({ older_than_ms, now })`、`runRetention({ now })` |

读取方法同步返回深拷贝；写入方法异步执行并在返回前完成原子落盘。

`createTask` 与 `followUp` 的可选第二参数 `{ maxConcurrentTurns }` 在同一事务内统计该 profile 下非终态 turn 数量；达到上限时抛出 `profile_concurrency_limit`（`retryable: true`，`details` 含 `agent_profile_id`、`max_concurrent_turns`、`in_flight_turns`）。省略该参数时保持原有行为；已命中幂等复用或同键既有 turn 的调用不占用新槽位。

## 幂等与并发约束

- **createTask**：`request_fingerprint` 必须等于 `computeRequestFingerprint({ agent_profile_id, cwd, prompt_sha256 })`（对 `[agent_profile_id, cwd, prompt_sha256]` 的 SHA-256）；入参与派生值不一致时返回 `idempotency_conflict`（`details.reason="request_fingerprint_mismatch"`），不会创建或复用任务。随后按 `(bunny_item_id, bunny_task_id, idempotency_key)` 查 `CreateIdempotencyIndex`：新键在单次事务中原子写入 task、首个 turn（`prepared`，`seq=1`）和索引行；同键不同指纹返回 `idempotency_conflict`。同键同指纹时调用 `classifyCreateRetry()`：
  - `reuse`：任务处于非终态、已有 ExternalBinding，或任意 turn 曾进入 `dispatching`/`dispatched` → 返回既有 task 与当前 turn（`reused:true`）。
  - `safe_retry`：任务终态为 `failed` 或 `cancelled`、`prompt_delivered=false`、无绑定、所有 turn 从未进入派发 → 同一事务创建新 task 与首 turn，索引改指向新 task，旧 task 保留原终态并写 `superseded_by_task_id=新 task_id`（`reused:false, reattempt:true, previous_task_id`）。
  - `not_allowed`：返回 `create_retry_not_allowed`，`details` 含 `existing_task_id`、`status`、`prompt_delivered`、`has_binding`，不做任何修改。
- **followUp**：按 `(task_id, idempotency_key)` 查重。同键同 `prompt_sha256` 直接返回既有 turn 与当前任务状态（`reused:true`，覆盖进行中与终态）；同键不同哈希返回 `idempotency_conflict`。新键要求任务处于允许续派状态（`completed`，或带 ExternalBinding 且 `forced_cancel=false` 或预派发取消 `prompt_delivered=false` 的 `cancelled`）且当前无 in-flight turn；否则分别返回 `task_not_followable` 或 `turn_in_progress`。通过后在单次事务中创建下一序号 turn（`prepared`）、任务置 `starting`、重置 `cancel_requested_at` 与 `last_error`，并推进绑定 `last_turn_seq`。
- **bindSession**：一个 task 只允许一个绑定（重复绑定返回 `binding_conflict`）；`external_session_id` 在任务间唯一（冲突返回 `external_session_conflict`）；`protocol_version` 只接受 1。绑定写入时为本任务尚无会话 ID 的 turn 回填 `external_session_id`。
- **单 session 单 in-flight turn**：`followUp` 检查任务内非终态 turn，并检查同一 `external_session_id` 在其他任务的非终态 turn；冲突返回 `turn_in_progress`（`retryable:true`）。`findInFlightTurnBySession()` 与 `hasInFlightTurn()` 提供只读检测。
- 所有写事务在进程内异步互斥队列与跨进程文件锁 `.state.lock` 内串行执行：读最新 `state.json` → 应用修改 → 临时文件写入并 fsync → 原子重命名 → 更新内存快照。并发重复创建由串行事务与索引唯一键保证只落盘一次。

## 锁与写入协议

- **原子建锁**：锁路径通过完整临时文件（写 JSON、fsync、关闭）加 `link(temp, lockPath)` 原子创建；`link` 遇 `EEXIST` 表示已有持有者，临时文件始终清理。因此合法锁文件不会以半截内容出现在锁路径上，任何解析失败或缺少必需字段的锁文件（包括旧格式载荷）都按陈旧锁回收。
- **陈旧锁接管**：等待方先原子创建 `<lock>.reclaim` 回收互斥锁，只有持有回收锁的一方会重新读取主锁并确认其仍为陈旧/无效后删除它，然后释放回收锁并重新竞争主锁；并发接管方无法删除其他进程刚创建的新锁，保证同一时刻至多一个实例认为自己持有主锁。回收锁由存活持有者持有时等待其释放，回收锁自身遗留时按同样载荷规则清理。
- **单活实例锁**：`.owner.lock` 载荷包含 `pid`、`pid_started_at`、`token`、`created_at`、`started_at`、`instance_id`（与 token 相同）。每次尝试基于截止时间等待回收锁与主锁，不再受固定重试次数限制。锁被存活实例持有时抛出 `conductor_instance_locked`（`retryable:true`，`details.owner` 含 `pid`、`started_at`、`pid_started_at`）；存活判定同时校验 PID 与进程启动时间（容差 5 秒），PID 被复用而启动时间不符时视为陈旧锁接管。`close()` 仅在 `token`/`instance_id` 匹配时删除锁文件。
- **状态文件锁**：`.state.lock` 载荷包含 `pid`、`pid_started_at`、`token`、`created_at`；PID 存活判定复用进程启动时间校验，进程启动时间不可得时以 `staleAfterMs`（默认 300 秒）作为兜底上限。持有者退出、PID 被复用或载荷缺失/非法时由回收协议接管；真正存活的持有者会让等待方在 `lockTimeoutMs` 后得到 `store_lock_timeout`，不会抢占。事务结束按 token 校验后释放。
- **原子写**：`atomicWriteFile()` 写入同目录临时文件，`fsync` 后重命名覆盖目标，并在支持的平台 fsync 目录。Windows 下重命名遇到瞬态 `EPERM`/`EACCES`/`EBUSY` 时执行有限次短退避重试（10/20/40/80/120/200/300/400/500ms），其他错误或重试耗尽后清理临时文件并返回 `store_io_error`。

## schema 版本与迁移

`state.json` 与结果文件均带 `schemaVersion: 1`。`src/store/migrations.mjs` 导出当前版本 `CURRENT_STATE_SCHEMA_VERSION`、迁移表 `STATE_MIGRATIONS` 与纯函数 `migrateStateDocument(raw, { migrations, targetVersion, now })`：

- 缺少 `schemaVersion` 的文档按版本 0 处理；按版本顺序执行已注册的迁移函数，迁移函数返回带 `schemaVersion = from + 1` 的新文档。
- 打开时执行迁移前，将旧文件备份为 `store/state.json.v<from>.bak`（重名时追加时间戳）；迁移成功后再原子写回 v1 文档。
- 缺失迁移或迁移抛错/返回非法文档时返回 `store_migration_failed`，旧文件保持原样。
- 遇到高于当前支持版本的文件时返回 `store_schema_too_new`，不修改文件、不保留锁。
- JSON 损坏或 v1 结构校验失败返回 `store_corrupt`，文件保持原样。
- 当前内置迁移 `0 → 1`：把旧版数组/对象集合转为 map，补齐 task/turn/binding 的 v1 默认字段，为 turn 回填绑定的 `external_session_id`，并从现存非替代任务重建缺失的创建幂等索引。后续事件表、结果字段可在 `STATE_MIGRATIONS` 注册新版本迁移扩展。

## 启动恢复与结果文件

`openStore()` 加载状态后默认执行 `recoverOnStartup()`；该接口可重复调用且幂等，状态恢复与事件尾行清理在同一进程队列与 `.state.lock` 会话内执行。恢复顺序遵循 ADR 第 9.1 节：

1. 任务在非终态而当前 turn 已是终态时，用 turn 同步任务状态与投影。
2. 非终态 turn 若已有 `results/<turn_id>.json`，先按 `evaluateTurnResult(task, turn, result)` 校验结果与 **task.status、turn 阶段及派发提交点** 是否兼容（见下文“TurnResult 文件约定”）。兼容时以结果为准补齐终态（`recovered_from_result`），其中 `error` 会按与写入相同的规则归一化为 `{ code, message, retryable, details }`（仅含 `{code,message}` 的结果文件也能恢复，不再抛出 `store_corrupt`）；不兼容时忽略该结果文件并记入报告 `ignored_results`（含 `turn_id`、`result_status`、`turn_phase`、`reason`），文件保留原样，随后按第 3–6 条常规恢复收敛。具体地：`prepared` turn 的 `completed`/`unknown`、`cancelling` 任务下 `prepared` turn 的 `failed`、`created`/`starting` 任务下 `prepared` turn 的 `cancelled`、`dispatching` turn 的 `failed`/`completed`/`cancelled`、`dispatched` turn 声称 `failed` 且 `prompt_delivered=false`、`running` 任务下 `dispatched` turn 的 `cancelled(forced_cancel=true)` 都会按 `ignored_results` 处理，绝不把已过提交点的 turn 记为 `failed`/`prompt_delivered=false`，也不覆盖已接受的取消：`cancelling`+`prepared` 的冲突结果被忽略后按第 4 条恢复为 `cancelled/forced_cancel=true/prompt_delivered=false`，`starting`+`prepared` 的冲突结果被忽略后按第 5 条恢复为 `failed/prompt_delivered=false`，`running`+`dispatched` 的强制取消冲突结果被忽略后按第 3 条恢复为 `interrupted/prompt_delivered="unknown"`。
3. `dispatching` / `dispatched` 且无兼容终态结果的 turn 置 `interrupted`，`prompt_delivered="unknown"`，原因分别为 `conductor_restarted_during_dispatch` / `conductor_restarted_while_running`。
4. 任务为 `cancelling` 且 turn 为 `prepared`：置 `cancelled`、`forced_cancel=true`、`prompt_delivered=false`、`stop_reason=null`，原因 `conductor_restarted_during_cancel`，保留 ExternalBinding 与续派资格。
5. 任务为 `created`/`starting` 且 turn 为 `prepared`：置 `failed`、`prompt_delivered=false`，原因 `conductor_restarted_before_dispatch`。
6. 任务处于非终态却没有对应 turn：置 `failed`，`last_error.code="conductor_state_incomplete"`、`details.retry_safe=true`、`prompt_delivered=false`，清空 `current_turn_id`，使同键创建可走安全重试。
7. 清理事件日志末尾不完整或非法的尾行，报告 `discarded_incomplete_event_lines`：去掉末尾空白行后最多丢弃 1 条不合法非空尾行；若倒数第二条仍不合法则返回 `store_corrupt` 并保留文件原样，等待人工检查。多个文件的清理先全部校验再统一原子重写，避免部分修改。

恢复路径保留原 turn 的 prompt 字段与会话绑定，不创建新 turn，不重放 prompt；`followUp()` 对 `interrupted`、`unknown`、`failed` 任务返回 `task_not_followable`。

**TurnResult 文件约定**：`writeTurnResult()` 原子写入 `store/results/<turn_id>.json`，要求 `task_id`/`turn_id` 与 turn 匹配、`status` 为终态，且结果与当前 **task.status 与 turn 阶段** 兼容（与 `transitionTurn` 允许的组合一致）：

| task.status + turn 阶段 | 允许的 result.status | 规范化的字段 |
| - | - | - |
| `created`/`starting` + `prepared` | `failed`（必须带 error，`prompt_delivered=false`） | 预派发失败 |
| `cancelling` + `prepared` | `cancelled`（`forced_cancel=true`，`prompt_delivered=false`，`stop_reason=null`） | 预派发取消 |
| `starting`/`running`/`cancelling` + `dispatching` | `unknown` 或 `interrupted`（`prompt_delivered="unknown"`，`stop_reason=null`） | 不确定终态 |
| `running`/`cancelling` + `dispatched` | `completed`（合法 `stop_reason`，`prompt_delivered=true`）；`failed`（必须带 error，`prompt_delivered=true`）；`unknown` / `interrupted`（`prompt_delivered="unknown"`）；`cancelled`（`forced_cancel=false` 要求 `prompt_delivered=true`、`stop_reason="cancelled"`） | 派发后终态 |
| `cancelling` + `dispatched` | 同上一行，另允许 `cancelled`（`forced_cancel=true`，`prompt_delivered="unknown"`，`stop_reason=null`） | 强制取消终态 |
| 已终态 | 必须与 task/turn 当前终态相同，字段一致 | 沿用 turn 字段 |

不兼容的写入返回 `store_validation_failed` 且不落盘。`result.error` 与 `transitionTurn` 的 `patch.error` 使用同一合法形态：`{ code, message }` 加可选的布尔 `retryable`（默认 `false`）与对象 `details`（默认 `{}`）；`writeTurnResult` 落盘前用 `normalizeErrorObject` 补齐并覆盖原始 `error` 字段，恢复路径对绕过 API 手工写入的紧凑 error 也做同一归一化。`result.outcome` 接受 ≤256 字符且无控制字符的字符串或 `null`，`result.reason` 接受 ≤512 字符且无控制字符的字符串或 `null`，与 `transitionTurn` 的边界一致。

兼容结果自动补齐 `schemaVersion`、`task_id`、`turn_id`、`finalized_at` 与 `error`，并按上表规范化 `status`、`prompt_delivered`、`forced_cancel`、`stop_reason`；保留 `outcome`、`reason` 及结果载荷字段（`output_text`、`tool_calls`、`usage`、`duration_ms`、`diagnostics` 等）。同一 turn 的结果文件只写一次，重复写入返回 `result_immutable`；`readTurnResult()` 读取并校验。恢复时的兼容性校验复用 `evaluateTurnResult(task, turn, result)`；即使结果文件被绕过 API 直接写入磁盘，冲突结果也会被忽略而不会破坏提交点不变量或取消已接受状态。

**Turn 请求记录**：`writeTurnRequest({ task_id, turn_id, request })` 在派发前原子写入 `store/turns/<turn_id>.request.json`（含 `schemaVersion: 1`、`task_id`、`turn_id` 与传入的脱敏限长请求字段）；要求 turn 存在且属于该 task。同一文件已存在且 `prompt_sha256` 相同时幂等返回既有记录，`prompt_sha256` 不同时返回 `store_validation_failed`（`details.reason="request_immutable"`）。`readTurnRequest(turn_id)` 读取并校验记录，文件不存在返回 `null`，结构或 JSON 损坏返回 `store_corrupt`。

## 保留与清理

- `applyEventRetention(task_id)`：在进程队列与 `.state.lock` 持有期间解析事件 JSONL，丢弃末尾不完整行，保留最后 `max_events_per_task` 条，使保留集合保持为连续后缀 `[earliest_available_seq, last_event_seq]`；先持久化新的 `earliest_available_seq` 与 `last_event_seq`，再在同一临界区原子重写事件文件，后续事务或清理不会与重写交错。空文件时 `earliest_available_seq = last_event_seq + 1`。中间行损坏返回 `store_corrupt` 且不修改状态。
- `purgeSupersededTasks({ older_than_ms, now })`：按 `superseded_task_retention_ms`（或显式阈值）删除超过窗口的被替代旧任务、其 turn 记录与事件/请求/结果文件；当前幂等索引指向的任务始终保留。
- `purgeExpiredResults({ older_than_ms, now })`：按 `result_retention_ms` 删除超过窗口的终态结果文件，turn 与任务状态保持不变。
- `runRetention({ now })`：依次对存在事件文件的每个任务执行事件裁剪、清理被替代任务与过期结果文件。
- `repairCreateIdempotencyIndex()`：删除指向缺失任务的索引项，沿 `superseded_by_task_id` 链修正指向，为当前非替代任务补齐缺失的索引项，返回 `{ removed, repointed, added }`。

## 定向测试

```powershell
node --test --test-concurrency=1 test/store-core.test.mjs test/store-recovery.test.mjs test/store-migrations.test.mjs test/store-retention-lock.test.mjs test/store-review-regressions.test.mjs test/store-lock-race.test.mjs test/manifest.test.mjs test/paths-log.test.mjs
node scripts/validate-package.mjs
```

测试覆盖：任务/绑定/turn 创建读取更新查询、事务原子落盘、幂等重复与冲突、安全替代、并发创建、同任务与同 session 单 in-flight、允许与拒绝的续派状态、非法与 ADR 外状态转换、预派发取消不可派发、结果文件与提交点及 task 状态兼容性（API 写入拒绝、手植文件恢复忽略并走常规收敛）、紧凑 error 对象经 API 写入与手植文件在重复重启后正常恢复、outcome/reason 类型长度边界、请求指纹派生校验、真实子进程退出后的陈旧锁接管与启动恢复、12 进程并发 stale owner/state 锁接管、state 锁 PID 复用与旧载荷自愈、无 turn 残留恢复、事件尾行清理与深层损坏、v0→v1 迁移与备份、高版本拒绝、损坏文件、数据目录可配置与符号链接/联接内部目录保护、Windows 瞬态重命名重试、事件前缀裁剪与被替代任务清理。
