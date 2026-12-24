# 插件包骨架、配置模型与 MCP 工具契约

> **历史版本说明（v1 骨架归档）**：本文记录的是 Issue #2 阶段的包骨架与早期工具契约（Manifest 与 MCP stdio 声明布局仍沿用，工具面与数据目录已升级至 v2.1 五工具与 `<data-dir>/tasks/` 布局）。当前契约请以 [README](../README.md)、[tool-reference.md](./tool-reference.md) 与 [ADR 0003](./adr/0003-v2-1-task-ownership.md) 为准。

本文记录 Issue #2 落地的插件包结构、配置模型、MCP 工具契约、数据目录与本地校验方式。工具语义与状态机以 [ADR 0001](./adr/0001-v1-architecture.md) 为准。

## 包结构

- `.minimax-plugin/plugin.json`：官方插件 Manifest，声明 Skill 与本地 stdio MCP Server。
- `bunny-acp-conductor.mcp.json`：stdio MCP 声明；`command` 使用 PATH 中的 `node`，脚本通过相对 `args`（`./server.mjs`）引用。
- `server.mjs` 与 `src/`：零第三方依赖的 Node.js ESM 实现，运行环境要求 Node.js 20 及以上。
- `skills/acp-conductor/SKILL.md`：通用工具选择与创建、续派、查询、结果、取消流程。
- `config.example.json`：Agent profile 配置示例，只包含占位路径与非敏感常量。
- `test/`：Manifest、配置 schema、工具入参与错误结构单元测试。
- `scripts/validate-package.mjs`：只读包结构自检脚本，不安装、不启用、不改本机配置。

## MCP Server 骨架

`server.mjs` 以 stdio JSON-RPC 2.0（每行一条 JSON）运行：

- `initialize`：协商协议版本并返回 `serverInfo` 与 `tools` 能力；支持 `2025-11-25`、`2025-06-18`、`2025-03-26`、`2024-11-05`。
- `notifications/initialized`、`ping`：按 MCP 生命周期处理。
- `tools/list`：返回九个工具的完整 `inputSchema`。
- `tools/call`：统一校验入参；校验失败返回 `invalid_params` 或专用错误码，校验通过后调用业务 handler。当前版本 `acp_create_task`、`acp_follow_up`、`acp_get_status`、`acp_wait`、`acp_list_events`、`acp_get_result`、`acp_get_transcript` 与 `acp_cancel_task` 均已接入业务实现；`acp_list_agents` 沿用作骨架的默认 handler，返回 `not_implemented`。最终工具面与返回字段见 [tool-reference.md](./tool-reference.md)。

所有工具结果使用统一对象：成功为 `{ "ok": true, ... }`；失败为 `{ "ok": false, "error": { "code", "message", "retryable", "details" } }`。MCP 响应同时提供 `content[0].text`（JSON 文本）与 `structuredContent`，失败时 `isError: true`。

## 九个工具

| 工具 | 必填入参 | 可选入参 |
| - | - | - |
| `acp_list_agents` | 无 | `include_capabilities`（默认 true） |
| `acp_create_task` | `bunny_item_id`、`bunny_task_id`、`agent_profile_id`、`cwd`、`prompt`、`idempotency_key` | 无 |
| `acp_follow_up` | `task_id`、`prompt`、`idempotency_key` | `bunny_item_id`、`bunny_task_id` |
| `acp_get_status` | `task_id` | `bunny_item_id`、`bunny_task_id` |
| `acp_wait` | `task_id` | `after_cursor`、`timeout_ms`（0–30000，默认 15000）、Bunny 映射校验字段 |
| `acp_list_events` | `task_id` | `after_cursor`（默认 0）、`limit`（1–500，默认 100）、Bunny 映射校验字段 |
| `acp_get_result` | `task_id` | `turn_id`、`cursor`（默认 "0"）、`max_chars`（1–60000，默认 30000）、Bunny 映射校验字段 |
| `acp_get_transcript` | `task_id` | `turn_id`、`cursor`（默认 "0"）、`limit`（1–500，默认 100）、Bunny 映射校验字段 |
| `acp_cancel_task` | `task_id` | `reason`（≤512 字符）、Bunny 映射校验字段 |

所有 schema 都设置 `additionalProperties: false`。`prompt` 只接受 `type: "text"` 块，至少一个非空文本块，合并文本上限 256 KiB；非法内容块返回 `unsupported_content_block`，超限返回 `prompt_too_large`。

## Agent profile 配置模型

`config.json` 位于插件数据目录，字段为 `schemaVersion`、`settings` 与 `profiles`。每个 profile 支持：

- `profile_id`：`^[a-z][a-z0-9._-]{0,63}$`，配置内唯一。
- `display_name`：非空字符串，最多 128 字符。
- `command`、`args`：可执行文件名或绝对路径，以及字符串参数数组；启动时使用 `shell: false`。
- `env_passthrough`：从进程环境按名复制的变量名数组；值只在内存中使用。
- `env`：可选的非敏感常量对象；拒绝凭据风格的键名与值。
- `allowed_cwd_roots`：非空绝对路径数组；会话 `cwd` 解析真实路径后必须位于其中任一目录内。
- `permission`：`{ "default": "deny", "allow": [rule...] }`；每条 rule 至少包含 `tool_kinds` 或 `path_prefixes` 之一，可带唯一 `id`。匹配语义、outcome 选择、审计与启动前校验示例见 [permissions.md](./permissions.md)。
- `cancel_grace_ms`：1000–300000，默认 10000。
- `setup_timeout_ms`：1000–90000，默认 30000。
- `max_concurrent_turns`：1–64，默认 4。

`validateConfig()` 聚合返回可读错误（`path` 与 `message`）；`loadConfigFile()` 处理文件读取与 JSON 解析错误；`prepareLaunchPlan()` 在启动前校验 profile、`cwd` 范围、可执行文件解析与子进程环境白名单，返回可直接用于 `spawn` 的参数且不启动任何进程。

## 数据目录与日志命名约定

数据目录由第 9.1 节约定：默认 `~/.bunny-acp-conductor/`，可用环境变量 `BUNNY_ACP_DATA_DIR` 覆盖。`src/paths.mjs` 固定以下路径：

- `config.json`
- `store/state.json`
- `store/events/<task_id>.jsonl`
- `store/turns/<turn_id>.request.json`
- `store/results/<turn_id>.json`
- `logs/conductor.log`（预留路径）
- `.owner.lock`

`src/log.mjs` 提供结构化 JSON 行日志，字段限定为时间、级别、事件名与允许的诊断字段；敏感模式与显式登记的值替换为 `[REDACTED]`。当前版本日志写入 `stderr` 并由宿主捕获，`logs/` 为预留目录，`settings.stderr_tail_bytes` 与 `settings.log_max_bytes` 参与配置校验并作为保留字段；日志持久化与文件轮转尚未实现，详见 [security-and-operations.md](./security-and-operations.md)。

## 本地校验与测试

```powershell
# 包结构与 Manifest 自检（只读）
node scripts/validate-package.mjs

# 定向单元测试（串行执行测试文件）
node --test --test-concurrency=1

# 官方 CLI 只读确认本插件未安装、本机插件状态未变化
mcode plugin list --marketplace local --json
```

官方 `mcode plugin` CLI 当前提供 `list / add / remove / enable / disable / marketplace`；没有独立的离线校验子命令。安装或启用会改动本机 MiniMax Code 状态，因此本仓库使用只读包结构自检（`node scripts/validate-package.mjs`）、MCP stdio 实启动测试与 `mcode plugin list` 只读输出完成校验。发布前的完整核对命令与实测输出见 [release-checklist.md](./release-checklist.md)。
