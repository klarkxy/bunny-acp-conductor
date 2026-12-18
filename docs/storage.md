# 任务映射与持久化存储

本文记录 Issue #4 落地的存储实现：领域模型持久化、事务接口、幂等与并发约束、单活实例锁、启动恢复、schema 迁移与保留策略。语义依据见 [ADR 0001](./adr/0001-v1-architecture.md) 第 5、6、9 节；模块入口为 `src/store.mjs`。

## 存储形态与目录

存储采用零第三方依赖的原子 JSON 快照、每任务 JSONL 事件日志与终态结果文件，布局沿用 `src/paths.mjs`：

```text
<data-dir>/
  store/
    state.json                  # schemaVersion、tasks、bindings、turns、createIdempotency、retention
    .state.lock                 # 状态事务文件锁（短暂持有）
    events/<task_id>.jsonl      # 归一化事件，每行含 seq
    turns/<turn_id>.request.json # 派发前固化的请求记录（由后续 Issue 写入）
    results/<turn_id>.json      # 终态固化结果，写入后不可变
  logs/conductor.log            # 结构化日志
  .owner.lock                   # 单活实例锁：pid、进程启动时间、实例启动时间、instance_id
```

数据目录默认 `~/.bunny-acp-conductor/`，可用环境变量 `BUNNY_ACP_DATA_DIR` 或 `openStore({ dataDir })` 覆盖。`assertSafeDataDir()` 拒绝把数据目录指向 MiniMax Code 内部状态目录（`MINIMAX_DATA_DIR` 或 `~/.minimax` 及其子目录），所有写入都限定在配置的数据目录内。

## 数据模型（state.json v1）

所有时间为 ISO-8601 UTC 毫秒精度字符串；插件生成的 ID 为带前缀的 UUIDv4（`ct_` 任务、`trn_` turn）。

- **ConductorTask**（`tasks[task_id]`）：`task_id`、`bunny_item_id`、`bunny_task_id`、`agent_profile_id`、`cwd`、`idempotency_key`、`request_fingerprint`、`status`、`current_turn_id`、`prompt_delivered`、`last_event_seq`、`earliest_available_seq`、`last_event_at`、`cancel_requested_at`、`created_at`、`updated_at`、`last_error`、`superseded_by_task_id`。
- **ExternalBinding**（`bindings[task_id]`，与任务 1:1）：`task_id`、`external_session_id`、`agent_profile_id`、`cwd`、`protocol_version`（恒为 1）、`agent_info`、`capabilities_snapshot`（`load_session`、`session_resume`、`prompt_capabilities`）、`last_turn_seq`、`created_at`。
- **Turn**（`turns[turn_id]`）：`turn_id`、`task_id`、`seq`（同任务从 1 递增）、`external_session_id`、`idempotency_key`（同任务唯一）、`jsonrpc_request_id`、`prompt_sha256`、`prompt_bytes`、`prompt_summary`、`phase`、`outcome`、`stop_reason`、`prompt_delivered`、`error`、`started_at`、`dispatching_at`、`dispatched_at`、`finished_at`、`forced_cancel`、`reason`。
- **CreateIdempotencyIndex**（`createIdempotency[key]`）：键为规范化 JSON 数组 `[bunny_item_id, bunny_task_id, idempotency_key]`，值为 `{ bunny_item_id, bunny_task_id, idempotency_key, task_id, request_fingerprint, updated_at }`。创建幂等的唯一性只由该索引承担，任务行本身不带该唯一约束。
- **retention**：`max_events_per_task`（默认 20000）、`max_event_bytes`（默认 65536）、`superseded_task_retention_ms`（默认 `null` 表示保留）、`result_retention_ms`（默认 `null` 表示保留）。

任务级 `prompt_delivered` 是 `current_turn_id` 对应 Turn 的同步投影：`prepared` 为 `false`，`dispatching`/`dispatched` 为 `"unknown"`，终态随 Turn 结果更新；无 turn 的防御性残留允许为 `null`，恢复检出后写为 `false`。

## 状态机

任务状态：`created`、`starting`、`running`、`cancelling`、`completed`、`cancelled`、`failed`、`interrupted`、`unknown`。Turn 阶段：`prepared`、`dispatching`、`dispatched` 与五个终态。

- `transitionTask({ task_id, to, patch })` 校验任务级转换；`patch` 支持 `last_error` 与 `cancel_requested_at`。进入终态时要求当前 Turn 已处于同名终态；无 Turn 的残留任务只允许直接转 `failed`。终态经 `transitionTask` 回到 `starting` 会被拒绝，续派必须走 `followUp()`，由同一次原子提交创建新 Turn 并把任务置为 `starting`。
- `transitionTurn({ task_id?, turn_id, to, patch })` 校验 Turn 阶段转换与任务状态组合，并同步任务状态与 `prompt_delivered` 投影：
  - `prepared → dispatching`：要求任务为 `starting` 或 `cancelling`，写 `dispatching_at`，`prompt_delivered` 置 `"unknown"`。
  - `dispatching → dispatched`：要求任务为 `starting` 或 `cancelling`，写 `dispatched_at`；任务为 `starting` 时转 `running`，`cancelling` 时保持 `cancelling`。
  - `dispatched → completed`：要求合法 `stop_reason`（`end_turn`、`max_tokens`、`max_turn_requests`、`refusal`），`prompt_delivered=true`。
  - `prepared → cancelled`：仅任务处于 `cancelling`，要求 `forced_cancel=true`、`prompt_delivered=false`、`stop_reason=null`。
  - `dispatched → cancelled`：`forced_cancel=false` 要求 `prompt_delivered=true` 且 `stop_reason="cancelled"`；`forced_cancel=true` 要求 `prompt_delivered="unknown"` 且 `stop_reason=null`。
  - `prepared → failed`：任务为 `created` 或 `starting`，`prompt_delivered=false`，必须提供结构化 `error`。`dispatched → failed`：`prompt_delivered=true`，必须提供 `error`。
  - `prepared/dispatching/dispatched → unknown`：已进入过 `dispatching` 的 turn 记 `"unknown"`，停留在 `prepared` 的 turn 记 `false`。
  - `dispatching/dispatched → interrupted`：`prompt_delivered="unknown"`，`retry_safe=false`。
- 非法转换抛出 `StoreError`（`code="invalid_state_transition"`，`details` 含 `from`、`to`、`task_id`、`turn_id`、`reason`），状态文件保持不变；传入 `logger` 时记录 `invalid_state_transition` 警告。终态 Turn 不可再次转换。

## 主要接口

`openStore(options)` 打开数据目录并返回 `ConductorStore`；`options` 支持 `dataDir`、`env`、`homedir`、`now`、`logger`、`processProbe`、`ownerLock`（默认 `true`）、`recoverOnOpen`（默认 `true`）、`migrations`、`retention`、`lockTimeoutMs`、`lockPollMs`。`store.close()` 释放单活实例锁。

读写接口：

| 分类 | 方法 |
| - | - |
| 生命周期 | `open()`、`close()`、`dataDir`、`paths`、`schemaVersion`、`getStats()` |
| 读取 | `getTask(task_id)`、`listTasksByBunny(bunny_item_id, bunny_task_id)`、`lookupCreateIdempotency({ bunny_item_id, bunny_task_id, idempotency_key })`、`getBinding(task_id)`、`getBindingBySessionId(external_session_id)`、`getTurn(turn_id)`、`getCurrentTurn(task_id)`、`getTurnByIdempotencyKey(task_id, idempotency_key)`、`listTurns(task_id)`、`findInFlightTurnBySession(external_session_id)`、`hasInFlightTurn(task_id)` |
| 创建与续派 | `createTask(input)`、`followUp(input)`、`bindSession(input)` |
| 更新 | `updateTask(task_id, patch)`、`transitionTask(input)`、`transitionTurn(input)`、`writeTurnResult({ task_id, turn_id, result })`、`readTurnResult(turn_id)` |
| 恢复与维护 | `recoverOnStartup({ now })`、`repairCreateIdempotencyIndex()` |
| 保留策略 | `getRetentionPolicy()`、`setRetentionPolicy(patch)`、`applyEventRetention(task_id)`、`purgeSupersededTasks({ older_than_ms, now })`、`purgeExpiredResults({ older_than_ms, now })`、`runRetention({ now })` |

读取方法同步返回深拷贝；写入方法异步执行并在返回前完成原子落盘。

## 幂等与并发约束

- **createTask**：按 `(bunny_item_id, bunny_task_id, idempotency_key)` 查 `CreateIdempotencyIndex`。新键在单次事务中原子写入 task、首个 turn（`prepared`，`seq=1`）和索引行。同键不同 `request_fingerprint` 返回 `idempotency_conflict`。同键同指纹时调用 `classifyCreateRetry()`：
  - `reuse`：任务处于非终态、已有 ExternalBinding，或任意 turn 曾进入 `dispatching`/`dispatched` → 返回既有 task 与当前 turn（`reused:true`）。
  - `safe_retry`：任务终态为 `failed` 或 `cancelled`、`prompt_delivered=false`、无绑定、所有 turn 从未进入派发 → 同一事务创建新 task 与首 turn，索引改指向新 task，旧 task 保留原终态并写 `superseded_by_task_id=新 task_id`（`reused:false, reattempt:true, previous_task_id`）。
  - `not_allowed`：返回 `create_retry_not_allowed`，`details` 含 `existing_task_id`、`status`、`prompt_delivered`、`has_binding`，不做任何修改。
- **followUp**：按 `(task_id, idempotency_key)` 查重。同键同 `prompt_sha256` 直接返回既有 turn 与当前任务状态（`reused:true`，覆盖进行中与终态）；同键不同哈希返回 `idempotency_conflict`。新键要求任务处于允许续派状态（`completed`，或带 ExternalBinding 且 `forced_cancel=false` 或预派发取消 `prompt_delivered=false` 的 `cancelled`）且当前无 in-flight turn；否则分别返回 `task_not_followable` 或 `turn_in_progress`。通过后在单次事务中创建下一序号 turn（`prepared`）、任务置 `starting`、重置 `cancel_requested_at` 与 `last_error`，并推进绑定 `last_turn_seq`。
- **bindSession**：一个 task 只允许一个绑定（重复绑定返回 `binding_conflict`）；`external_session_id` 在任务间唯一（冲突返回 `external_session_conflict`）；`protocol_version` 只接受 1。绑定写入时为本任务尚无会话 ID 的 turn 回填 `external_session_id`。
- **单 session 单 in-flight turn**：`followUp` 检查任务内非终态 turn，并检查同一 `external_session_id` 在其他任务的非终态 turn；冲突返回 `turn_in_progress`（`retryable:true`）。`findInFlightTurnBySession()` 与 `hasInFlightTurn()` 提供只读检测。
- 所有写事务在进程内异步互斥队列与跨进程文件锁 `.state.lock` 内串行执行：读最新 `state.json` → 应用修改 → 临时文件写入并 fsync → 原子重命名 → 更新内存快照。并发重复创建由串行事务与索引唯一键保证只落盘一次。

## 锁与写入协议

- **单活实例锁**：`open()` 以 `wx` 独占创建 `.owner.lock`，记录 `pid`、`pid_started_at`、`started_at`、`instance_id`。锁被存活实例持有时抛出 `conductor_instance_locked`（`retryable:true`，`details.owner` 含 `pid`、`started_at`、`pid_started_at`）。判定存活时校验 PID 与进程启动时间（容差 5 秒），PID 被复用而启动时间不符时视为陈旧锁接管。`close()` 仅在 `instance_id` 匹配时删除锁文件。
- **状态文件锁**：`.state.lock` 以 `wx` 创建，事务结束按 token 校验后释放；持有者进程退出或锁文件内容损坏且超时后由等待方清理重试。
- **原子写**：`atomicWriteFile()` 写入同目录临时文件，`fsync` 后重命名覆盖目标，并在支持的平台 fsync 目录。

## schema 版本与迁移

`state.json` 与结果文件均带 `schemaVersion: 1`。`src/store/migrations.mjs` 导出当前版本 `CURRENT_STATE_SCHEMA_VERSION`、迁移表 `STATE_MIGRATIONS` 与纯函数 `migrateStateDocument(raw, { migrations, targetVersion, now })`：

- 缺少 `schemaVersion` 的文档按版本 0 处理；按版本顺序执行已注册的迁移函数，迁移函数返回带 `schemaVersion = from + 1` 的新文档。
- 打开时执行迁移前，将旧文件备份为 `store/state.json.v<from>.bak`（重名时追加时间戳）；迁移成功后再原子写回 v1 文档。
- 缺失迁移或迁移抛错/返回非法文档时返回 `store_migration_failed`，旧文件保持原样。
- 遇到高于当前支持版本的文件时返回 `store_schema_too_new`，不修改文件、不保留锁。
- JSON 损坏或 v1 结构校验失败返回 `store_corrupt`，文件保持原样。
- 当前内置迁移 `0 → 1`：把旧版数组/对象集合转为 map，补齐 task/turn/binding 的 v1 默认字段，为 turn 回填绑定的 `external_session_id`，并从现存非替代任务重建缺失的创建幂等索引。后续事件表、结果字段可在 `STATE_MIGRATIONS` 注册新版本迁移扩展。

## 启动恢复与结果文件

`openStore()` 加载状态后默认执行 `recoverOnStartup()`；该接口可重复调用且幂等。恢复顺序遵循 ADR 第 9.1 节：

1. 任务在非终态而当前 turn 已是终态时，用 turn 同步任务状态与投影。
2. 非终态 turn 若已有 `results/<turn_id>.json`，以结果文件为准补齐终态（`recovered_from_result`）。
3. `dispatching` / `dispatched` 且无终态的 turn 置 `interrupted`，`prompt_delivered="unknown"`，原因分别为 `conductor_restarted_during_dispatch` / `conductor_restarted_while_running`。
4. 任务为 `cancelling` 且 turn 为 `prepared`：置 `cancelled`、`forced_cancel=true`、`prompt_delivered=false`、`stop_reason=null`，原因 `conductor_restarted_during_cancel`，保留 ExternalBinding 与续派资格。
5. 任务为 `created`/`starting` 且 turn 为 `prepared`：置 `failed`、`prompt_delivered=false`，原因 `conductor_restarted_before_dispatch`。
6. 任务处于非终态却没有对应 turn：置 `failed`，`last_error.code="conductor_state_incomplete"`、`details.retry_safe=true`、`prompt_delivered=false`，清空 `current_turn_id`，使同键创建可走安全重试。
7. 清理事件日志末尾不完整或非法的尾行，报告 `discarded_incomplete_event_lines`。

恢复路径保留原 turn 的 prompt 字段与会话绑定，不创建新 turn，不重放 prompt；`followUp()` 对 `interrupted`、`unknown`、`failed` 任务返回 `task_not_followable`。

**TurnResult 文件约定**：`writeTurnResult()` 原子写入 `store/results/<turn_id>.json`，要求 `task_id`/`turn_id` 与 turn 匹配、`status` 为终态，自动补齐 `schemaVersion`、`task_id`、`turn_id`、`finalized_at`，保留 `outcome`、`stop_reason`、`prompt_delivered`、`forced_cancel`、`error`、`reason` 及结果载荷字段（`output_text`、`tool_calls`、`usage`、`duration_ms`、`diagnostics` 等）。同一 turn 的结果文件只写一次，重复写入返回 `result_immutable`；`readTurnResult()` 读取并校验。

## 保留与清理

- `applyEventRetention(task_id)`：解析事件 JSONL，丢弃末尾不完整行，保留最后 `max_events_per_task` 条，使保留集合保持为连续后缀 `[earliest_available_seq, last_event_seq]`；先持久化新的 `earliest_available_seq` 与 `last_event_seq`，再原子重写事件文件。空文件时 `earliest_available_seq = last_event_seq + 1`。中间行损坏返回 `store_corrupt` 且不修改状态。
- `purgeSupersededTasks({ older_than_ms, now })`：按 `superseded_task_retention_ms`（或显式阈值）删除超过窗口的被替代旧任务、其 turn 记录与事件/请求/结果文件；当前幂等索引指向的任务始终保留。
- `purgeExpiredResults({ older_than_ms, now })`：按 `result_retention_ms` 删除超过窗口的终态结果文件，turn 与任务状态保持不变。
- `runRetention({ now })`：依次对存在事件文件的每个任务执行事件裁剪、清理被替代任务与过期结果文件。
- `repairCreateIdempotencyIndex()`：删除指向缺失任务的索引项，沿 `superseded_by_task_id` 链修正指向，为当前非替代任务补齐缺失的索引项，返回 `{ removed, repointed, added }`。

## 定向测试

```powershell
node --test --test-concurrency=1 test/store-core.test.mjs test/store-recovery.test.mjs test/store-migrations.test.mjs test/store-retention-lock.test.mjs
node scripts/validate-package.mjs
```

测试覆盖：任务/绑定/turn 创建读取更新查询、事务原子落盘、幂等重复与冲突、安全替代、并发创建、同任务与同 session 单 in-flight、允许与拒绝的续派状态、非法状态转换、真实子进程退出后的陈旧锁接管与启动恢复、结果文件优先恢复、无 turn 残留恢复、事件尾行清理、v0→v1 迁移与备份、高版本拒绝、损坏文件、数据目录可配置与内部目录保护、单活锁与 PID 复用、跨实例文件锁、事件前缀裁剪与被替代任务清理。
