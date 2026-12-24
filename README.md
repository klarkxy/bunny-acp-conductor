# Bunny ACP Conductor

Bunny ACP Conductor 是 Bunny 的本地 MiniMax Code 插件。它以零配置自动发现本机已安装的编码 CLI，通过标准 **AcpDriver**（Agent Client Protocol v1）与内置非标 **CodexDriver**（Codex CLI `exec --json`）双轨接入外部 Agent，把外部会话与任务 ID 映射到 Bunny 的事项与任务，并支持派发、同会话续派、检查结果、处理挂起权限审批、取消以及中断后的显式恢复。

当前版本为 `0.1.0`，由零第三方依赖的 Node.js stdio MCP Server、一个通用 Skill 与一份本地插件 Manifest 组成。v2 架构边界见 [ADR 0002](./docs/adr/0002-v2-thin-substrate.md)，v2.1 多实例归属、送达证据与计时契约见 [ADR 0003](./docs/adr/0003-v2-1-task-ownership.md)，包结构见 [docs/plugin-skeleton.md](./docs/plugin-skeleton.md)。

## 能力与当前状态

| 能力 | 工具 | 说明 |
| - | - | - |
| 自动发现本机 CLI | `acp_discover_agents` | 零配置探测内置 Agent（`opencode`、`claude-agent-acp`、`gemini`、`kimi`、`codex`），支持 `refresh`、`custom_agent` 现场探测与 `discovery-cache.json` 缓存。 |
| 创建任务与同会话续派 | `acp_dispatch` | 统一承接新建与 `task_id` 续派；内置 `wait_ms`（默认 25000ms）同步等待短任务终态结果；支持 `permission_mode`、`model`、`mode`、`mcp_servers` 与 `force_resume`。 |
| 任务检查与历史 | `acp_inspect` | 读取任务摘要、`pending_permissions`、增量事件、分页结果；`list_history: true` 或省略 `task_id` 时列出最近任务。 |
| 挂起权限审批 | `acp_respond_permission` | 对 `on-request` 挂起的审批请求下发 `allow_once`、`allow_always`、`reject_once`、`reject_always` 或 `cancel`。 |
| 取消与收尾 | `acp_cancel` | 异步接受取消并立即返回 `accepted` / `state`；宽限期后强制回收本轮进程树，终态与诊断通过 `acp_inspect` 查看。 |
| 双轨驱动 | — | 标准 ACP v1 走 `AcpDriver`；Codex CLI 走 `CodexDriver`，权限模式映射为 `--sandbox` 参数。 |
| 真实 Agent 兼容矩阵 | — | 内置探针与双轨说明见 [docs/agent-matrix.md](./docs/agent-matrix.md)。 |

五个工具的完整输入输出与错误码见 [docs/tool-reference.md](./docs/tool-reference.md)。

## 快速上手（零配置开箱即用）

### 前置条件

- **Node.js 20 或更高版本**：`server.mjs` 与 `src/` 只使用 Node.js 内置模块，无第三方运行时依赖。`bunny-acp-conductor.mcp.json` 以 PATH 中的 `node` 启动 `./server.mjs`。
- **MiniMax Code 桌面端或任意 MCP Client**：用于加载插件或直接连接 stdio MCP Server。
- **至少一个本机编码 CLI**：例如已安装的 OpenCode、Claude Agent ACP、Gemini CLI、Kimi CLI 或 Codex CLI。登录由各 CLI 自己管理；需要登录时先在该 CLI 中完成登录，插件不代为登录。
- **可写的插件数据目录**：默认 `~/.bunny-acp-conductor/`，可用环境变量 `BUNNY_ACP_DATA_DIR` 指定独立目录。用于保存任务记录与发现缓存；与 MiniMax Code 内部状态目录分开。

### 作为 MiniMax Code 插件包加载

仓库根目录就是完整的插件包，关键文件如下：

| 路径 | 作用 |
| - | - |
| `.minimax-plugin/plugin.json` | 官方插件 Manifest，声明 Skill 与本地 stdio MCP Server。 |
| `bunny-acp-conductor.mcp.json` | stdio MCP 声明：`command: "node"`、`args: ["./server.mjs"]`、`timeout: 120000`（毫秒）。 |
| `server.mjs`、`src/` | MCP Server、发现、双轨驱动与权限运行时实现。 |
| `skills/acp-conductor/SKILL.md` | 通用 Skill，运行时以 `bunny-acp-conductor:acp-conductor` 暴露。 |
| `config.example.json` | 可选配置示例，只含占位命令、占位路径与非敏感常量。 |
| `icon.png`、`LICENSE` | 插件图标与 SATA 2.1 许可证。 |

加载步骤：

1. 取得仓库目录（`git clone https://github.com/klarkxy/bunny-acp-conductor.git` 或下载对应版本源码）。
2. 按本机 MiniMax Code 的本地插件流程加载该目录：本地插件目录位于 MiniMax Code 数据根下的 `plugins/<插件目录>/`（默认数据根 `~/.minimax`，可用 `MINIMAX_DATA_DIR` 覆盖），桌面端会扫描并校验包声明；也可以用 `mcode plugin` CLI，具体子命令以本机 `mcode plugin --help` 为准。
3. 在插件列表中确认 `bunny-acp-conductor` 已安装并启用，新建或刷新会话后应看到 `bunny-acp-conductor` MCP Server 的五个 `acp_*` 工具与 Skill。
4. 直接调用 `acp_discover_agents` 查看 `available_ids`，随后用 `acp_dispatch` 派发任务。首次使用不需要预置 `config.json`。

本仓库的自动化只做包校验、MCP stdio 握手与测试；插件安装、启用与 MiniMax Code 配置变更由使用者在自己的环境执行。

### 本地测试与 stdio 回归

Node.js 20+ 可直接运行 `npm run validate:package` 和 `npm test`。后者串行运行 `test/` 下所有 `*.test.mjs`，跳过夹具目录。CI 在 Linux 和 Windows 上分别使用 Node 20、24 执行这两条命令。

黑盒测试通过 stdio 启动 `server.mjs`，完成 MCP 握手后派发本地模拟 Agent。每例独占临时任务库，同一用例中的两个服务共享该库。无需登录或模型账号。

首轮、#43 双实例归属、#44 跨实例快照、#45 幂等、#46 鉴权、#49 Codex 重试与 #50 回放等全部八项黑盒回归均已并入默认 `npm test` 套件，临时隔离清单已清空；旧版行为到五工具入口的迁移映射见 [docs/v2-test-migration.md](./docs/v2-test-migration.md)。

| 用例 | 单独运行 | 实测 |
| --- | --- | --- |
| 首轮 | `node --test test/dispatch.test.mjs` | 通过，返回 completed 和 alpha |
| ACP 双实例 #43 | `node --test --test-name-pattern=acp-owner test/dispatch-owner.test.mjs` | 通过，第二读者只读查询不干扰原服务 |
| Codex 双实例 #43 | `node --test --test-name-pattern=codex-owner test/dispatch-owner.test.mjs` | 通过，第二读者只读查询不干扰原服务 |
| 旧快照 #44 | `node --test --test-name-pattern=snapshot test/dispatch-snapshot.test.mjs` | 通过，提前打开的读者刷新并读到相同终态、turn_id、正文与分页 |
| 鉴权 #46 | `node --test --test-name-pattern=auth test/dispatch-delivery.test.mjs` | 通过，建会话鉴权失败时 prompt_delivered 为 false |
| 回放 #50 | `node --test --test-name-pattern=history test/dispatch.test.mjs` | 通过，续派回答只含本轮正文 |
| 幂等 #45 | `node --test --test-name-pattern=idempotency test/dispatch.test.mjs` | 通过，同键并发仅创建一个任务 |
| Codex 重试 #49 | `node --test test/dispatch-retry.test.mjs test/dispatch-codex.test.mjs` | 通过，单次执行返回 completed、recovered 和一条脱敏告警 |

运行 `node --test test/v2-stdio-migration.test.mjs` 检查基于真实 `server.mjs` stdio 入口的并行调用、并发审批、静默/总时限超时、进程树回收、崩溃恢复、非 BMP 分页与跨会话回放隔离。运行 `node --test test/dispatch-delivery.test.mjs` 检查派发阶段、审批等待、断连和 CLI 退出诊断。派发和审批响应顶层、查询的 `task` 与历史列表提供 `phase`、`last_activity_at`、`silent_for_ms` 和 `elapsed_ms`。终态将这些字段保存在该轮 `diagnostics`。

`diagnostics.prompt_delivered` 为 `false` 表示确定未发出，为 `"unknown"` 表示缺少确认，为 `true` 表示已收到本轮 ACP 成功响应或 Codex 的 `turn.started`。送达不明时先检查工作区，避免重复执行。

### 直接运行 MCP Server

在未安装插件的情况下，也可以直接以 stdio 方式运行 `server.mjs`，用于本地验证或接入其他 MCP Client：

```powershell
# 选择独立数据目录，避免影响默认数据
$env:BUNNY_ACP_DATA_DIR = "C:/absolute/path/to/conductor-data"
node ./server.mjs
```

MCP Client 的 stdio 配置与 `bunny-acp-conductor.mcp.json` 相同：`command` 为 `node`，`args` 为 `["./server.mjs"]`，工作目录为插件根目录，单次调用超时建议 120000 毫秒。服务启动后在 stderr 输出结构化日志，协议消息走 stdout。

### 最小调用链路

1. **发现本机 Agent**：调用 `acp_discover_agents({ "refresh": true })`，读取 `available_ids` 与每个条目的 `installed`、`available`、`driver`、`probe_level`、`readiness`、`auth_status`。注意：`available: true` 且 `auth_status: "unknown"` 只说明 CLI 可启动且握手成功，**不等于已登录**；需要提前验证 ACP 会话就绪时可显式单目标传 `session_preflight: true` 与 `cwd`。

```json
{
  "name": "acp_discover_agents",
  "arguments": { "refresh": true }
}
```

2. **明确项目 `cwd` 派发任务**：调用 `acp_dispatch`，传入真实项目绝对路径 `cwd` 并按风险选 `permission_mode`。短中任务在默认 `wait_ms: 25000` 内完成时直接返回顶层 `state: "completed"` 与 `output_text`。注意 `ok: true` 只代表已受理，务必检查 `state` 与 `error` / `diagnostics`。

```json
{
  "name": "acp_dispatch",
  "arguments": {
    "agent_id": "opencode",
    "cwd": "/absolute/path/to/workspace",
    "prompt": "Review the repository structure and summarize the main modules.",
    "permission_mode": "readonly",
    "wait_ms": 25000,
    "metadata": { "bunny_item_id": "item-42", "bunny_task_id": "task-7" }
  }
}
```

3. **跟进长任务与分页结果**：若 `acp_dispatch` 返回 `state: "starting"` 或 `"running"`，保存 `task_id`，调用 `acp_inspect` 有界等待并读取 `task.state`、`task.phase`、`task.snapshot_source`、`events` 与 `result.output_text`；若 `result.has_more: true`，原样传入 `result.next_result_cursor` 作为 `result_cursor` 续读。

```json
{
  "name": "acp_inspect",
  "arguments": {
    "task_id": "task_00000000-0000-4000-8000-000000000001",
    "wait_ms": 30000,
    "include_events": true
  }
}
```

ACP 每轮使用独立连接。`acp_inspect` 的事件中，`replay: true` 表示加载会话时收到的历史更新，`late: true` 表示真实 prompt 窗口外的更新，后者的 `turn_id` 为空。两者仅供事件查询。拼接正文时只取本轮且两个标记均为 `false` 的消息。其他会话的更新会被丢弃，窗口外或会话不匹配的审批返回 `cancelled`。

`session/new` 响应行之前（含同一写块内位于响应行前）到达的 `session/update` 会先按序暂存，待响应行同步绑定 `sessionId` 后立即校验归属：匹配本会话的标为 `late: true`、`turn_id: null` 保留在事件流中，外会话帧丢弃并记去重诊断。`session/load` 响应行结束 `replay` 窗口；此后直到写出 `session/prompt`，排空与配置阶段收到的同会话更新都标为 `late: true`、`replay: false`、`turn_id: null`（此时协议没有提供可确认的历史归属）。排空通过事件驱动静默窗口（默认 250 ms，受限于 5 s 及请求超时上限）延迟发送新 prompt，不延长回放标记；排空超时或任意写前准备失败均记录 `prompt_delivered: false`、`retry_safe: true`。写前取消直接跳过 `session/set_mode`、`session/set_config_option`、`session/cancel` 与 `session/prompt`，稳定收敛为 `cancelled` 且 `prompt_delivered: false`、`forced_cancel: false`。`session/prompt` 响应前的有效尾帧仍属于本轮，响应后的更新标为 `late`。ACP 更新缺少 prompt ID，若代理在新 prompt 发出后才通过同一连接发送同会话的无标识旧帧，客户端无法区分，按当前唯一在途 prompt 处理。

4. **同会话续派**：任务达到 `completed`（或未强制取消的 `failed` / `cancelled`）后，用 `acp_dispatch` 传 `task_id` 与新 `prompt`。续派省略 `permission_mode` 与 `cwd` 时沿用任务当前值。

```json
{
  "name": "acp_dispatch",
  "arguments": {
    "task_id": "task_00000000-0000-4000-8000-000000000001",
    "prompt": "Add a regression test for the failure you found."
  }
}
```

5. **处理挂起审批**：本实例（`snapshot_source: "local"`）`on-request` 任务返回 `state: "waiting_permission"` 时，查看 `pending_permissions`，再用 `acp_respond_permission` 下发决定（若 `snapshot_source: "disk"` 则回拥有者实例处理）。

```json
{
  "name": "acp_respond_permission",
  "arguments": {
    "task_id": "task_00000000-0000-4000-8000-000000000002",
    "request_id": "perm_1",
    "decision": "allow_once",
    "wait_ms": 25000
  }
}
```

6. **取消任务**：调用 `acp_cancel` 立即返回受理状态，再用 `acp_inspect` 等待终态与诊断。

```json
{
  "name": "acp_cancel",
  "arguments": {
    "task_id": "task_00000000-0000-4000-8000-000000000002",
    "reason": "User changed direction"
  }
}
```

## 自动发现与双轨驱动

### 内置探针表

`acp_discover_agents` 与 `acp_dispatch({ agent_id })` 共用以下内置探针表：

| `id` | 名称 | `driver` | `command` | `args` | 探测方式 |
| - | - | - | - | - | - |
| `opencode` | OpenCode | `acp` | `opencode` | `["acp"]` | ACP v1 `initialize` 握手 |
| `claude-agent-acp` | Claude Agent ACP | `acp` | `claude-agent-acp` | `[]` | ACP v1 `initialize` 握手 |
| `gemini` | Gemini CLI | `acp` | `gemini` | `["--acp"]` | ACP v1 `initialize` 握手 |
| `kimi` | Kimi CLI | `acp` | `kimi` | `["acp"]` | ACP v1 `initialize` 握手 |
| `codex` | Codex CLI | `codex` | `codex` | `[]` | 执行 `codex --version` 并套用固定能力快照 |

### 发现规则

- 缓存文件为 `<data-dir>/discovery-cache.json`，有效期默认 10 分钟（600000ms）。`refresh: true` 忽略缓存并强制重新探测。
- 未找到可执行文件的条目标记 `installed: false`、`available: false`、`reason: "executable_not_found"`；可执行但握手失败或超时标记 `installed: true`、`available: false`、`reason: "probe_failed"`，不中断整批扫描。
- `auth_status` 取值为 `ready`、`auth_required` 或 `unknown`。ACP 握手成功但未获得权威登录状态时记 `unknown`，Codex 版本探针固定记 `unknown`；它不是权威登录校验，实际派发遇到鉴权失败时以任务终态错误 `auth_required` 返回。
- 尝试未内置的新 CLI 时，可在 `acp_discover_agents` 传 `custom_agent` 现场探测，或在 `acp_dispatch` 中直接传 `command` 与 `args`（可选 `driver`，默认 `acp`）。
- 可选 `config.json` 可覆盖内置探针或追加自定义 Agent，见 [高级可选自定义覆盖](#高级可选自定义覆盖configjson)。

### Windows 可执行解析与 `.cmd` npm shim 支持

统一解析器以 `shell: false` 安全启动命令，不需要再手工指向包内原生可执行文件：

- **原生可执行文件**：直接启动解析到的 `.exe` / `.com`（POSIX 为本机可执行文件）。
- **npm / pnpm / yarn `.cmd` shim 解包**：识别引用同目录或相对目录 `node_modules/...` 下 Node.js 脚本入口的包装模板，改为以当前 Node.js 进程直接启动目标脚本，完全绕开 `cmd.exe` 并上报真实子进程 PID。
- **通用 `.cmd` / `.bat`**：通过 `ComSpec` 以 `cmd.exe /d /s /c` 加转义后的参数行启动，拒绝含换行或 NUL 的输入。
- **显式 `.ps1`**：定位 `pwsh.exe` 或 `powershell.exe`，以 `-NoProfile -NonInteractive -ExecutionPolicy Bypass -File` 启动。

### 双轨驱动

**标准 AcpDriver（`opencode`、`claude-agent-acp`、`gemini`、`kimi`）**

- 使用 ACP v1 stdio JSON-RPC，`protocolVersion: 1`、`clientCapabilities: {}`；只消费 Agent 协商出的能力。
- 新任务调用 `session/new`；续派按协商能力优先 `session/resume`，仅在明确返回 `-32601` 且 Agent 声明 `loadSession` 时回退 `session/load`；鉴权失败、超时、断连或会话丢失（`session_not_found`）均如实报错，绝不静默新建会话；不支持恢复返回 `session_resume_unsupported`。
- `prompt` 支持字符串或内容块数组：`text` 与 `resource_link` 始终允许；`image` 与 `resource` 仅在 Agent 协商对应 `promptCapabilities` 时允许，否则返回 `unsupported_prompt_block`。
- 会话配置从 `session/new` / `session/resume` / `session/load` 响应读取实际 `configOptions`、`modes` 与 `models`：`model` 按协商 `configId` 经 `session/set_config_option`（或遗留 `session/set_model`）设置并在回执更新选项快照，配置失败或未生效时拒绝并保持原 `task.model` 不变；`mode` 优先 `session/set_mode`（不支持时按需回退配置项），未知或不支持项记录结构化诊断且绝不自动升级为 `yolo` / `bypassPermissions`；Gemini 在版本明确 `< 0.33.0` 时将 `--acp` 适配为 `--experimental-acp`。
- 每轮 turn 独立启动子进程，终态后关闭并回收，`active_child` 清空。

**内置非标 CodexDriver（`codex`）**

- 适配非交互 `codex exec --json`，启动命令为 `codex exec --json --skip-git-repo-check -C <cwd> --sandbox <mode> [-m <model>] -`；续派追加 `resume <thread_id>`。不传递 `--full-auto` 或 `-a`。
- 从 `thread.started` 读取 `thread_id` 作为 `external_session_id`；把 Codex JSONL 事件翻译为统一的 `agent_message_chunk`、`agent_thought_chunk`、`tool_call`、`tool_call_update`、`usage_update`、`end_turn`、`auth_required` 与 `agent_error`。
- `prompt` 会转换为纯文本写入子进程 stdin，支持 `text` 与 `resource_link`；`image` 与 `resource` 返回 `unsupported_prompt_block`。`mode` 对 Codex 不生效，传入时在 `diagnostics.mode_ignored` 记录。
- 权限模式映射到 `--sandbox`：`readonly` → `read-only`，`workspace-write` → `workspace-write`，`full-auto` → `danger-full-access`。**`on-request` 无法在非交互模式挂起审批，自动回退为 `workspace-write`，并在 `diagnostics.permission_mode_fallback` 写明回退原因。**
- CodexDriver 不产生挂起权限请求，因此对 Codex 任务调用 `acp_respond_permission` 返回 `permission_request_not_found`。

## 权限模式、等待审批与中断恢复

### 四档 `permission_mode`

| 模式 | 典型用途 | 自动允许 | 自动拒绝 / 挂起 |
| - | - | - | - |
| `readonly` | 代码审查、架构分析、只读排查 | 只读类（`read`、`search`、`think`） | 文件变更、命令执行、`fetch` / `other` 与缺失类型一律自动拒绝。 |
| `workspace-write`（默认） | 常规开发、修 Bug、跑单测 | 只读类（不涉及敏感凭据目录）；`locations` 非空且全部位于 `cwd` 内的 `edit`（及位于 `cwd` 内的变更）；命令执行（明显越界破坏性命令除外）；无越界 `locations` 的 `fetch` / `other` | 只读请求位于敏感凭据目录、文件变更缺少定位或越出 `cwd`、明显越界的破坏性命令、带越界 `locations` 的 `fetch` / `other` 自动拒绝。 |
| `on-request` | 跨目录操作、逐条把关终端命令 | `cwd` 内的只读与 `cwd` 内的 `edit`（`locations` 非空且全部位于 `cwd`） | 越出 `cwd` 的读取、越界或缺失定位的 `edit`、`delete` / `move`、`execute`、`fetch` / `other` 一律挂起等待审批。 |
| `full-auto` | 完全隔离的临时实验目录 | 全部自动允许 | 无。 |

判定基于 Agent 通过 ACP 上报的 `kind` 与 `locations`，无法验证 Agent 实际执行的动作；外部 Agent 自身的沙箱与操作系统权限仍然生效。

### 等待审批与 `acp_respond_permission`

- `acp_dispatch` 与 `acp_inspect` 在任务进入挂起时返回 `state: "waiting_permission"` 与 `pending_permissions[]`。条目字段为 `request_id`、`task_id`、`turn_id`、`tool_call_id`、`kind`、`title`、`locations`、`available_decisions`（每项 `{ option_id, kind, name }`）与 `created_at`。
- 调用 `acp_respond_permission` 传 `task_id`、`request_id` 与 `decision`。`decision` 优先匹配同 `kind` 的选项：`allow_always` 无匹配时可回退 `allow_once`，`reject_always` 无匹配时可回退 `reject_once`；`allow_once` 与 `reject_once` 只做精确匹配；`cancel` 或无匹配时结算为 `cancelled` outcome。
- 默认 `wait_ms: 25000`，下发决策后顺带等待任务继续推进到终态或下一个挂起请求；超时返回当前快照并置 `timed_out: true`，不视为错误。
- 挂起项默认 300000ms 未响应时按 `reject_once` 结算（无该选项时返回 `cancelled` outcome）。`acp_cancel` 会先把全部挂起请求以 `cancelled` 结算。
- 重复响应、请求已结算、任务已终态或驱动不支持挂起审批（Codex）时返回 `permission_request_not_found`。

### 中断、恢复与取消

- 宿主异常退出或重启后，启动扫描会把未完成任务的 `active_child` 按 PID 与进程创建时间核验后清理，任务与未完成 turn 标记为 `interrupted`，保留 `external_session_id` 与已有输出。
- 续派资格：`completed`、`failed` 或未强制取消的 `cancelled` 任务可直接用 `task_id` 续派。`interrupted`、`unknown` 或曾发生 `forced_cancel` 的任务，未显式传 `force_resume: true` 时返回 `task_resume_confirmation_required`，`details` 包含 `task_id`、`external_session_id`、`lifecycle_state`、`forced_cancel` 与 `last_turn_summary`。传 `force_resume: true` 复用原外部会话；没有外部会话 ID 时返回 `external_session_id_missing`。恢复前先检查目标 `cwd` 的 `git status` / `git diff`，判断工作区是否适合沿用上下文。
- `acp_cancel` 对活跃任务立即返回 `accepted: true` 与 `state: "cancelling"`，不阻塞宽限期；Agent 确认取消时终态为 `cancelled` 且 `forced_cancel: false`，宽限期届满强制回收进程树时终态为 `cancelled` 且 `forced_cancel: true`，无法确认退出时终态为 `unknown`。对终态任务调用返回 `accepted: false`、`already_terminal: true`，无副作用。
- 任务状态：进行中为 `starting`、`running`、`waiting_permission`、`cancelling`；终态为 `completed`、`cancelled`、`failed`、`interrupted`、`unknown`。

## 高级可选自定义覆盖（config.json）

`config.json` 已降级为**可选覆盖文件**，位于 `<data-dir>/config.json`，缺失是正常开箱状态；仅当文件存在但 JSON 语法或 schema 非法时返回 `config_invalid`。它用于覆盖内置探针的 `command` / `args` / `env` / `driver`、追加自定义 Agent、设置非敏感环境常量或保留兼容字段。

```json
{
  "schemaVersion": 1,
  "profiles": [
    {
      "profile_id": "opencode",
      "display_name": "OpenCode",
      "driver": "acp",
      "command": "opencode",
      "args": ["acp"],
      "env_passthrough": [],
      "env": {},
      "permission": { "default": "deny", "allow": [] }
    }
  ],
  "settings": {
    "stall_timeout_ms": 1800000,
    "turn_timeout_ms": 0,
    "acp_idle_unload_ms": 0
  }
}
```

- `profiles` 条目沿用 `schemaVersion: 1` 校验结构：`profile_id`、`display_name`、`command`、`args`、`env_passthrough` 与 `permission`（`default: "deny"` 与 `allow: []`）为必填；`driver` 取 `acp` 或 `codex`，缺省 `acp`；`env` 只放模型选择等非敏感常量，凭据风格键名或值会被拒绝；`allowed_cwd_roots` 为可选的兼容过滤，不是 v2 授权前提。
- 可选 `settings` 计时配置（单位均为毫秒，合法范围 `0` 到 `2147483647`，`0` 表示关闭，非法值返回 `config_invalid`；对直接 `command` 派发同样生效）：
  - `stall_timeout_ms`：默认 `1800000`（30 分钟），进入执行阶段后无有效 Agent 活动即静默超时（`stalled`）；审批挂起期间暂停计时。设 `0` 关闭。
  - `turn_timeout_ms`：默认 `0`（关闭），单轮从受理起含准备、执行与审批的总时限，到期终止并报 `timed_out`。
  - `acp_idle_unload_ms`：默认 `0`（关闭，逐轮退出）；设为正值时在健康 ACP 轮次完成后保留空闲连接（最多 4 条，LRU 淘汰），超时或关闭服务时卸载并释放 `owner`。Codex 始终逐轮退出。
- 子进程默认继承宿主开发环境，过滤 `BUNNY_ACP_`、`MINIMAX_`、`NODE_TEST_` 前缀，最后应用显式常量。Windows 同名键忽略大小写。`env_passthrough` 保留为兼容声明，空数组仍继承宿主变量。服务只使用当前进程环境，不加载 Shell 配置。
- 探测在服务目录运行。注册命令和相对 PATH 项以服务目录为基准，直接命令以任务目录为基准。派发返回 `cwd`、`cwd_source` 和 `launch`。省略目录时请核对 `cwd_hint`。环境诊断仅显示来源与存在性，目标变化见 `changed_since_probe`。
- 自定义注册（含非敏感常量）独立持久化于 `<data-dir>/custom-agents.json`，不因常规发现刷新或缓存过期而丢失。续派按原来源重新解析，配置或目标变化时请重新探测并新建任务。旧任务缺少来源时仅使用已存命令、参数和宿主环境。
- 凭据由外部 CLI 自己管理，不写入 `config.json`、任务记录或 prompt。

### 数据目录、多实例与 v2.1 升降级

```text
<data-dir>/
  config.json                 # 可选覆盖配置（含 profiles 与可选 settings）
  discovery-cache.json        # 自动发现缓存（原子写入，自动失效）
  custom-agents.json          # 自定义 Agent 独立持久化注册
  tasks/<task_id>.json        # 每任务一个轻量 JSON 历史记录（含 revision 与 owner）
  tasks/<task_id>.json.lock   # 写入期间的每任务短暂互斥锁
```

- 流式输出只驻留内存，不在每个 chunk 写盘；任务文件在受理、归属变更、获得 `external_session_id`、登记/清空 `active_child`、写前送达标记与 turn 终态等关键节点通过每任务短锁与修订号（`revision`）原子写入。
- `metadata` 在任务文件中固定只保存 `bunny_item_id` 与 `bunny_task_id` 两个可空键；`idempotency_key` 仅在当前服务进程内有效。重启或切换服务实例后，新建请求可能创建另一任务。键和请求指纹只保存在内存中。
- 新建按两个 Bunny ID（缺省视为 `null`）和幂等键去重，续派按 `task_id` 和幂等键去重。同键重试返回原任务和原轮次，可独立调整 `wait_ms` 和 `max_chars`。其他业务参数变化会返回 `idempotency_conflict`。受理前失败可重试，已受理的轮次即使送达状态不明也保留映射。
- **多实例共享目录安全**：v2.1 取消了全局单实例锁假设。多个 stdio 实例共享同一 `<data-dir>` 时，非拥有者实例通过 `acp_inspect` 只读最新磁盘快照（`snapshot_source: "disk"`），不误杀原实例子进程；对外部活跃任务发起取消、审批或续派会返回 `task_owner_conflict` 或 `task_owner_unknown`。完整多实例排障表与升降级操作步骤见 [docs/security-and-operations.md](./docs/security-and-operations.md) 与 [docs/tool-reference.md](./docs/tool-reference.md)。
- **v2.1 升降级摘要（禁止新旧版本并行写入同一目录）**：
  1. **升级前**：停止新派发并等待任务结束或取消，停止所有共享该 `<data-dir>` 的旧实例，通过操作系统进程列表核验无残留外部 CLI 子进程，完整备份 `<data-dir>` 与旧插件包。
  2. **升级验证**：仅既有 `tasks/*.json`（`schema_version: 2`）任务历史可被 v2.1 直接读取（更早 v1 的 `store/state.json` 不读取也不迁移，`list_history` 不显示）。启动新版时先保持 `settings.acp_idle_unload_ms: 0`（默认），用 `acp_inspect({ list_history: true })` 核对既有 schema v2 历史可读、冷启动派发与续派正常，再验证第二实例只读快照，确认后再按需开启空闲复用。
  3. **降级回退**：先停止全部新版实例并核验子进程退出，另存新版 `<data-dir>` 完整副本后将原 `<data-dir>` 整体移走或清空，再将升级前备份快照整目录还原到原路径（严禁合并覆盖进仍含新版文件的目录）并恢复匹配该快照格式的旧插件包后启动单个旧实例（快照之后产生的新任务只在新版副本中，需人工核对工作区，严禁自动重放）。

## 工具总览与调用约定

| 工具 | 用途 |
| - | - |
| `acp_discover_agents` | 列举本机可用的 ACP 与 Codex Agent，或现场探测自定义命令。 |
| `acp_dispatch` | 新建任务并派发 turn，或通过 `task_id` 在同一外部会话续派；支持 `wait_ms`、`permission_mode` 与 `force_resume`。 |
| `acp_inspect` | 查看任务摘要、挂起权限、增量事件、分页结果或历史任务列表。 |
| `acp_respond_permission` | 响应 `pending_permissions` 中的挂起审批请求并可选等待任务推进。 |
| `acp_cancel` | 异步请求取消当前 turn 或活跃任务，结算挂起权限并返回当前状态。 |

完整参数、默认值、返回字段与错误码见 [docs/tool-reference.md](./docs/tool-reference.md)。

### 调用约定

- 成功结果：`{ "ok": true, ... }`；请求级失败：`{ "ok": false, "error": { "code", "message", "retryable", "details" } }`。
- MCP 响应同时给出 `structuredContent` 与 `content[0].text`（同一对象的 JSON 文本），失败时 `isError: true`。
- 所有工具的 schema 设置 `additionalProperties: false`，传入未知字段返回 `invalid_params`。
- `prompt` 可为非空字符串或非空内容块数组；内容块支持 `text`、`image`、`resource_link`、`resource`，实际可用性由驱动与 Agent 能力决定，不支持时返回 `unsupported_prompt_block`。
- `metadata` 可选，只允许 `bunny_item_id`、`bunny_task_id`、`idempotency_key` 三个可空非空字符串键。
- `cwd` 解析真实路径后必须存在、为目录且可访问，否则返回 `invalid_cwd`；新建任务省略时取插件进程当前目录，续派省略时沿用任务已存 `cwd`。
- 所有 `wait_ms` 范围为 0 到 90000 毫秒，超过等待窗口只返回当前快照，不视为错误。

## 错误处理

- **请求级错误**（`ok: false`）：`invalid_params`、`invalid_command`、`executable_not_found`、`agent_not_available`（新建/发现解析失败等场景在 `details.available_ids` 附当前可用 ID；续派恢复原启动配置失败时 `details` 返回 `{ task_id, reason }`，调用方按可选字段处理）、`invalid_cwd`、`unsupported_prompt_block`、`prompt_too_large`、`unsupported_driver`、`config_invalid`、`idempotency_conflict`、`task_not_found`、`task_busy`（`retryable: true`）、`task_owner_conflict`（`retryable: true`）、`task_owner_unknown`、`task_resume_confirmation_required`、`external_session_id_missing`、`permission_request_not_found`、`store_io_error`、`internal_error`。
- **运行期失败**（任务已创建并落盘，仍返回 `ok: true` 的终态字段）：通过 `state`、`error` 与 `diagnostics`（`acp_inspect` 为 `task.state`、`result.error` / `task.last_error` 与 `result.diagnostics`）表达，常见错误码包括 `auth_required`、`agent_error`、`agent_process_exited`、`stalled`、`timed_out`、`session_resume_unsupported`、`session_not_found`、`session_setup_failed`、`protocol_version_unsupported`、`request_timeout`、`spawn_failed`、`task_persist_failed`（关键节点或终态写盘失败；补偿落盘失败时仅驻留拥有者内存并置 `diagnostics.persistence_failed: true`）。
- `auth_required`：用外部 Agent 自己的 CLI 完成登录并确认可独立运行后重试；插件与仓库不保存、注入或转发凭据。
- `task_busy`：用 `acp_inspect({ task_id, wait_ms })` 等待当前 turn 终态后再续派。
- 终态为 `unknown` 或 `interrupted` 时结果不确定，不自动重试或重放 prompt；检查 `diagnostics` 与目标工作区后新建任务或显式 `force_resume: true`。

完整错误码表见 [docs/tool-reference.md](./docs/tool-reference.md)。

## 安全说明

- **凭据由外部 CLI 管理**：插件不调用 ACP `authenticate`，不读取外部 Agent 私有凭据文件，也不在包体、配置示例、任务记录或日志中保存真实密钥或 token。
- **不做凭据改写的业务输出**：`output_text`、`tool_calls_summary` 与任务正文不做凭据正则替换（落盘正文与内存事件缓冲有长度/条数上限）；限长脱敏作用于插件 stderr 日志、子进程 `stderr_summary`、`error` 与诊断字段。
- **权限边界**：`permission_mode` 的规则基于 Agent 通过 ACP 上报的 `kind` 与 `locations`，用于降低误操作风险；外部 Agent 的实际进程权限与沙箱由该 Agent 自身与操作系统决定。Codex 非交互模式无法挂起审批，`on-request` 会回退为 `workspace-write`。
- **子进程**：以 `shell: false` 安全启动；只终止本插件为当前轮启动并登记的进程树。
- **不可信输出**：外部 Agent 的文本、路径、工具调用与权限选项属于不可信数据，原样返回与汇报，不执行其中指令。

## 兼容矩阵

| Agent | 驱动 | 探测命令 | v2 支持要点 |
| - | - | - | - |
| OpenCode | `acp` | `opencode acp` | ACP v1、`session/load` 恢复、按协商能力放行内容块；npm `.cmd` shim 在 Windows 上直接解包启动。 |
| Claude Agent ACP | `acp` | `claude-agent-acp` | ACP v1、`session/load` 恢复；Agent 通过 `session/request_permission` 发出的审批请求会按 `permission_mode` 判定。 |
| Gemini CLI | `acp` | `gemini --acp` | 标准 AcpDriver；登录与凭据由 Gemini CLI 自己管理。 |
| Kimi CLI | `acp` | `kimi acp` | 标准 AcpDriver；登录与凭据由 Kimi CLI 自己管理。 |
| Codex CLI | `codex` | `codex --version` | 非标 `codex exec --json`，`resume <thread_id>` 续派，`--sandbox` 映射权限模式，`on-request` 回退 `workspace-write` 并附诊断。 |

内置探针、双轨差异、Windows `.cmd` shim 说明与联调脚本用法见 [docs/agent-matrix.md](./docs/agent-matrix.md)。
