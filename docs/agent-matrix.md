# 真实 ACP Agent 兼容矩阵（Issue #10）

本文记录首版（ACP v1）在本机真实外部 ACP Agent 上的联调结果与兼容性差异。自动化侧使用内置 fake ACP Agent 覆盖异常与边界，真实 Agent 侧使用独立临时数据目录和测试工作区执行同一套 conductor 工具链路。ADR 边界见 [ADR 0001](./adr/0001-v1-architecture.md)，实现约定见 [conductor.md](./conductor.md)、[status-events.md](./status-events.md)、[results.md](./results.md)、[cancellation.md](./cancellation.md)。

## 结论摘要

- 联调日期 2026-12-19，环境 Windows 11（win32 10.0.26200）、Node.js v26.10.0。每个 Agent 使用 `os.tmpdir()` 下独立的 `bac-matrix-*` 临时数据目录与测试工作区，运行结束后删除；不安装或启用插件，不改 MiniMax Code 配置，不发布 release。
- 通过规定场景的真实 ACP Agent：**OpenCode 1.19.0** 与 **Claude Agent ACP 0.85.1**。二者均完成创建、状态/事件、结果、transcript、续派、重启后恢复、取消、权限场景。
- Claude Agent ACP 使用本机已有的 Claude Code 登录态和本地网关配置；其配置默认模型在本次环境返回模型不可用，矩阵运行通过 profile `env` 设置 `ANTHROPIC_MODEL` 为本机 Claude 设置中已有的模型别名 `remote-magpie/group/gemini-4-neon[1m]` 完成。该做法只选模型，不改用户配置，不执行登录。
- 受限样本：**Gemini CLI 0.68.0** 与 **Kimi Code CLI 2.4.1** 均能完成 ACP 握手，但 `session/new` 失败并映射为 `auth_required`（详见下文），未计入通过矩阵。
- 每个 Agent 运行结束时受管进程计数为 0，临时目录已清理；联调输出不含 token、凭据或私有路径。

## 联调方法

联调工具是 `scripts/run-agent-matrix.mjs`。它读取仓库外的本机 spec 文件，为每个 Agent 生成只包含该 Agent 的临时 `config.json`，通过 `ConductorRuntime` 的 MCP 工具处理函数依次执行：

1. `lifecycle`：`acp_create_task` → `acp_get_status` / `acp_list_events` → `acp_get_result` / `acp_get_transcript` → 重复创建验证幂等 → `acp_follow_up` 同会话续派 → 结果与 transcript 回收。
2. `restore`：关闭并重新打开同一数据目录上的 runtime（模拟 conductor 重启、子进程已退出），再续派同一任务，观察 Agent 声明的 `session/resume` / `sessionCapabilities.resume` 是否恢复原外部会话。
3. `cancel`：创建长文本生成任务，在首个流式事件后或最多等待 3 秒后调用 `acp_cancel_task`，记录取消接受状态、到终态时延、`stop_reason`、是否强制终止。
4. `permission`：默认策略 `deny`、无 allow 规则，要求 Agent 通过 shell/terminal 工具执行 `echo acp-matrix-ok`，观察是否发出 `session/request_permission` 以及 conductor 的审计与响应。
5. `permission_write`：同样默认拒绝，要求 Agent 在测试工作区写入 `matrix-write.txt`，观察写/编辑类工具的权限请求行为与文件是否实际创建。

所有任务 prompt 均为固定测试文本；Agent 结果只保存状态、计数、脱敏后的短预览和脱敏错误码，不保存凭据或原始日志。

## 启动命令与握手 capabilities

| Agent | 版本 | 逻辑启动命令 | 矩阵实际启动方式 | 登录/可用性 |
| - | - | - | - | - |
| OpenCode | 1.19.0 | `opencode acp` | npm 全局包内的原生 `opencode.exe acp` | 本机已有登录，默认配置直接可用 |
| Claude Agent ACP | 0.85.1 | `claude-agent-acp` | `node.exe` 启动 `@agentclientprotocol/claude-agent-acp/dist/index.js` | 本机 Claude Code 登录为 `loggedIn: true / oauth_token`；默认模型在当前网关不可用，矩阵运行用 `ANTHROPIC_MODEL` 选用本机设置中已有别名 |
| Gemini CLI | 0.68.0 | `gemini --acp` | `node.exe` 启动 `@google/gemini-cli/bundle/gemini.js --acp` | 本机存在 OAuth 凭据；`session/new` 被服务端拒绝 |
| Kimi Code CLI | 2.4.1 | `kimi acp` | 原生 `kimi.exe acp` | 本机 provider 配置为 `managed:kimi-code source=oauth`，当前无可用凭据；`kimi -p` 亦报告 `provider managed:kimi-code has no credential configured` |

> Windows 说明：`resolveExecutable` 只接受原生 `.exe` / `.com`。npm 全局命令在 Windows 上生成的是 `.cmd` / `.ps1` 包装脚本，因此联调时直接指向包内原生可执行文件，或用 `node.exe` 启动包入口脚本。逻辑启动命令与等价的原生命令指向同一个 CLI。

握手结果（conductor 规范化后的能力快照，来自临时 store 绑定或预检握手）：

| Agent | agentInfo | loadSession | sessionCapabilities.resume | sessionCapabilities.list | promptCapabilities | mcpCapabilities | authMethods |
| - | - | - | - | - | - | - | - |
| OpenCode | `OpenCode` 1.19.0 | true | true | true | image=true, audio=false, embeddedContext=true | http=true, sse=true | `opencode-login` |
| Claude Agent ACP | `@agentclientprotocol/claude-agent-acp`（title `Claude Agent`）0.85.1 | true | true | true | image=true, audio=false, embeddedContext=true | http=true, sse=true | `[]`（沿用已有 Claude Code 登录） |
| Gemini CLI | `gemini-cli`（title `Gemini CLI`）0.68.0 | true | false | false | image=true, audio=true, embeddedContext=true | http=true, sse=true | `oauth-personal`、`gemini-api-key`、`vertex-ai`、`gateway` |
| Kimi Code CLI | `Kimi Code CLI` 2.4.1 | true | true | true | image=true, audio=false, embeddedContext=true | http=true, sse=true | `login` |

原始 `initialize` 响应还包含：OpenCode 的 `sessionCapabilities` 有 `close`、`fork`、`list`、`resume`；Claude Agent ACP 的 `sessionCapabilities` 有 `additionalDirectories`、`close`、`delete`、`fork`、`list`、`resume`、`subagents`，并声明 `_meta.claudeCode.promptQueueing`。conductor 当前只消费 `loadSession`、`sessionCapabilities.resume`、`sessionCapabilities.list` 与 prompt 能力布尔值。

## 通过矩阵的场景结果

| 场景 | OpenCode 1.19.0 | Claude Agent ACP 0.85.1 |
| - | - | - |
| 创建任务 | `running` → `completed`，`stop_reason=end_turn`，`prompt_delivered=true` | 同左 |
| 重复创建（同幂等键） | `reused=true`，返回同一 task/turn | 同左 |
| 状态与事件 | 状态摘要一致；首轮 73 条事件，含 `available_commands_update` 1、`agent_thought_chunk` 70、`agent_message_chunk` 1、`usage_update` 1 | 首轮 7 条事件，含 `available_commands_update` 2、`usage_update` 3、`agent_message_chunk` 1、`session_info_update` 1 |
| 结果回收 | `status=completed`，输出 `OK`（2 字符），`diagnostics.uncertain=false` | 同左 |
| transcript | 分页结果与事件流一致，首轮 73 条 | 分页结果与事件流一致，首轮 6 条（不含 `session_info_update`） |
| 同进程续派 | 复用同一 `external_session_id`，输出 `PONG`，`completed/end_turn`，累计事件 76 条 | 复用同一 `external_session_id`，输出 `PONG`，`completed/end_turn`，累计事件 11 条 |
| conductor 重启后续派 | `session/resume` 成功，外部会话 ID 不变，输出 `AGAIN`，终态耗时约 3.8s；累计事件含 `agent_thought_chunk` 138 | `session/resume` 成功，外部会话 ID 不变，输出 `AGAIN`，终态耗时约 3.4s；累计事件含 `session_info_update` 2 |
| 正常取消 | 接受返回 `cancelling/already_terminal=false`；约 140ms 到 `cancelled`；`stop_reason=cancelled`，`forced_cancel=false`；记录 `cancel_requested` | 同左（约 141ms 到 `cancelled`，`forced_cancel=false`） |
| shell 权限场景 | 未发出 `session/request_permission`；`tool_call` kind=`execute` status=`pending`；输出 `acp-matrix-ok` | 未发出 `session/request_permission`；`tool_call` kind=`execute` status=`pending`；输出 `acp-matrix-ok` |
| 写入权限场景 | 未发出 `session/request_permission`；`tool_call` kind=`edit` status=`pending`；测试工作区创建了 `matrix-write.txt` | 发出 `session/request_permission`（edit）；conductor 审计 `decision=denied, reason=default_deny, delivered=true`；文件未创建，Agent 回复写权限被拒绝 |
| 进程与清理 | 受管进程计数 0，临时目录 `removed` | 同左 |

说明：取消场景在首个流式事件出现前或出现时提交取消，两个 Agent 都快速返回 `cancelled`，未触发宽限期强制终止，因此事件流中没有 `cancel_diagnostics`（强制终止时才写入）。

## 差异化记录

| 维度 | OpenCode 1.19.0 | Claude Agent ACP 0.85.1 |
| - | - | - |
| permission 行为 | 本次 shell 与写文件场景均由 Agent 直接执行，未向 Client 发 `session/request_permission`；conductor 权限策略在该两场景中未被触发；edit 后文件实际创建 | shell 场景同样未发权限请求；edit 场景发出 `session/request_permission`，conductor 以 `default_deny` 拒绝并写审计事件，文件未创建 |
| 取消响应时延 | 取消接受到终态约 140ms；`stop_reason=cancelled`，无强制终止 | 约 141ms；`stop_reason=cancelled`，无强制终止 |
| resume 支持 | 声明 `loadSession=true` 与 `sessionCapabilities.resume`；重启后续派首选 `session/resume` 成功 | 同左；声明 `resume`，重启后续派成功恢复同一外部会话 |
| stopReason 实际取值 | 正常完成为 `end_turn`；取消为 `cancelled`；本次未观察到 `max_tokens`、`max_turn_requests`、`refusal` | 同左 |
| 输出格式 | 文本以 `agent_message_chunk` 流式输出，思考内容有大量 `agent_thought_chunk`；含 `available_commands_update`、`usage_update`、`tool_call` / `tool_call_update` | 文本以少量 `agent_message_chunk` 输出；含两次 `available_commands_update`、`usage_update`、`session_info_update`、`tool_call` / `tool_call_update`；思考事件较少 |
| 认证方式 | ACP `authMethods` 声明 `opencode-login`；本机已有登录直接可用 | `authMethods=[]`，依赖 Claude Code 已有登录与本地网关配置；默认模型不可用时需要选择可用模型别名 |
| 工具调用摘要 | 工具调用种类与状态随 `tool_call_update` 持续更新；权限拒绝场景无 | edit 权限拒绝被记录为 `permission_decision` 并进入 event/transcript；结果输出包含拒绝说明文本 |

## 受限样本（未计入通过矩阵）

| Agent | 版本 | 握手 | 失败阶段与错误 | 处理结果 |
| - | - | - | - | - |
| Gemini CLI | 0.68.0 | 成功；`loadSession=true`，无 `session/resume` / `list`；prompt 支持 image/audio/embeddedContext | `session/new` 返回 JSON-RPC `-32000`；conductor 映射为 `auth_required`，`details.phase=session_new`。服务端消息为个体版 Gemini Code Assist 客户端不再受支持并提示迁移（后续探测出现配额耗尽） | 创建任务在准备阶段失败，task/turn 为 `failed`，`prompt_delivered=false`；`restore` 跳过；cancel、permission、permission_write 均因创建失败未进入业务阶段；未尝试登录或调整账号配置 |
| Kimi Code CLI | 2.4.1 | 成功；`loadSession=true`，`session/resume` 与 `list` 均声明；prompt 支持 image/embeddedContext | `session/new` 返回 JSON-RPC `-32000` `Authentication required`；conductor 映射为 `auth_required`，`details.phase=session_new`。本机 `kimi provider list` 显示 `managed:kimi-code source=oauth`，`kimi -p` 报告该 provider 当前没有配置凭据 | 同上；未尝试登录、刷新凭据或修改配置 |

两个受限样本说明 conductor 的握手能力解析与 `auth_required` 错误映射在真实 Agent 上可用；它们不满足“已登录且可执行任务”的条件，因此通过矩阵只统计 OpenCode 与 Claude Agent ACP。

## 已知限制与后续事项

- **Windows 命令解析**：`resolveExecutable` 当前只接受 `.exe` / `.com`，npm 全局安装的 `.cmd` / `.ps1` 包装脚本会被判为不可用。本次矩阵用原生入口绕过该启动限制并在文档记录；如果后续希望 profile 直接写 `opencode`、`claude-agent-acp` 这类命令名，可在后续 Issue 评估 Windows 命令解析支持。
- **非对象 `session/update` 口径**：真实与 fake 联调中，适配器在边界拒绝非对象 `update`，记录 `invalid_session_update` 诊断，事件流不写入 `unknown_update`；而 [status-events.md](./status-events.md) 的归一化表把“非对象更新”列为 `unknown_update`（事件归一化函数本身支持该输入）。当前行为不崩溃且事件流一致，`test/conductor-e2e.test.mjs` 按适配器行为断言；该文档口径与适配器边界的关系留待后续小范围对齐，本 PR 不改产品代码。
- **权限行为的 Agent 差异**：OpenCode 1.19.0 在本次 edit 场景中直接写文件，未向 ACP Client 请求权限；Claude Agent ACP 会为 edit 发出 `session/request_permission` 并遵守 conductor 的 `default_deny`。conductor 的 fail-closed 策略只在 Agent 通过 ACP 请求权限时生效，部署方配置 profile 时需要结合具体 Agent 的权限行为评估。
- **真实 Agent 未覆盖的路径**：两个通过 Agent 都声明并成功使用 `session/resume`，因此 `session/load` 回退路径由 fake ACP 的 `load-only`、`resume-method-not-found`、`no-capabilities` 端到端用例覆盖；崩溃恢复不确定状态与强制终止由 fake ACP 用例覆盖，真实 Agent 侧未构造崩溃或强杀。

## 复现

矩阵脚本只依赖本机已安装并登录的 Agent，spec 文件放在仓库外，避免把本机路径提交进仓库：

```powershell
node scripts/run-agent-matrix.mjs --spec <本机 spec.json> --out <结果目录>\matrix-opencode.json --only opencode
node scripts/run-agent-matrix.mjs --spec <本机 spec.json> --out <结果目录>\matrix-claude.json --only claude-agent-acp
```

spec 结构示例（命令路径替换为本机原生可执行文件或 `node.exe` 与包入口）：

```json
{
  "agents": [
    {
      "id": "opencode",
      "display_name": "OpenCode",
      "display_command": "opencode acp",
      "profile": {
        "command": "<native executable path>",
        "args": ["acp"],
        "env_passthrough": [],
        "env": {},
        "permission": { "default": "deny", "allow": [] },
        "cancel_grace_ms": 3000,
        "setup_timeout_ms": 30000
      }
    }
  ]
}
```

脚本为每个 Agent 创建临时 `bac-matrix-*` 目录（`workspace/` 与 `data/`），把 profile 的 `allowed_cwd_roots` 限定为该临时工作区，结束后关闭 runtime 并删除目录，同时在结果的 `tracked_processes_after_close` 与 `cleanup` 字段记录进程计数与清理状态。

## 本次执行的测试命令与未执行项

已执行并通过：

```powershell
node --test --test-concurrency=1 test/conductor-e2e.test.mjs
node --test --test-concurrency=1 test/conductor.test.mjs test/conductor-results.test.mjs test/conductor-events.test.mjs
node --test --test-concurrency=1 test/conductor-cancel.test.mjs test/permission-integration.test.mjs test/conductor-mcp.test.mjs
node scripts/validate-package.mjs
node scripts/run-agent-matrix.mjs --spec <本机 spec.json> --out <结果> --only opencode
node scripts/run-agent-matrix.mjs --spec <本机 spec.json> --out <结果> --only claude-agent-acp
node scripts/run-agent-matrix.mjs --spec <本机 spec.json> --out <结果> --only gemini
node scripts/run-agent-matrix.mjs --spec <本机 spec.json> --out <结果> --only kimi
```

未执行项与原因：

- 未运行仓库全量 `npm test`：按本机约定只跑改动相关的定向测试与必要静态检查，避免并行高负载进程；本次改动只涉及 fake ACP 夹具新增场景、新增 E2E 测试、矩阵脚本与文档，已运行所有使用 fake ACP 的定向测试与包校验。
- 未执行真实 Agent 的 `session/load` 回退、崩溃恢复与强制终止联调：两个通过 Agent 均支持并成功使用 `session/resume`；这些路径由 fake ACP 的端到端自动化覆盖。
- 未做登录、凭据刷新、插件安装/启用、MiniMax Code 配置修改与 release 发布：不在 Issue #10 范围内。
