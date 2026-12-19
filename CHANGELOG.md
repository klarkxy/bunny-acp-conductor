# Changelog

本文件记录 Bunny ACP Conductor 的版本变更。格式参考 Keep a Changelog，版本号遵循 SemVer。当前 `[0.1.0]` 条目是发布前的 release notes 草稿，正式 release 由维护者在合并后创建。

## [0.1.0] - 未发布（release notes 草稿）

首个公开版本。插件以本地 MiniMax Code 插件包形式交付，由 stdio MCP Server 与通用 Skill 组成，作为 ACP v1 Client 接入外部编码 Agent，并维护外部会话、turn 与 Bunny 事项、任务之间的映射。

### 新增

- **插件包与配置模型**：`.minimax-plugin/plugin.json` Manifest、`bunny-acp-conductor.mcp.json` stdio 声明、`server.mjs` 零第三方依赖 MCP Server（`2025-11-25` 到 `2024-11-05`）、`config.example.json`、通用 Skill `skills/acp-conductor/SKILL.md` 与只读包结构自检脚本 `scripts/validate-package.mjs`。
- **Agent profile 配置**：`config.json` 支持 `profiles`（`command`、`args`、`env_passthrough`、`env`、`allowed_cwd_roots`、`permission`、`cancel_grace_ms`、`setup_timeout_ms`、`max_concurrent_turns`）与 `settings`（事件保留、分页上限等）。配置在启动外部 Agent 之前完成校验，子进程环境采用白名单并以 `shell: false` 启动。
- **MCP 工具面**：`acp_list_agents`（schema 已声明，业务处理函数待实现，调用返回 `not_implemented`）、`acp_create_task`、`acp_follow_up`、`acp_get_status`、`acp_wait`、`acp_list_events`、`acp_get_result`、`acp_get_transcript`、`acp_cancel_task`。统一成功与错误结构，所有工具完成入参校验与错误映射。
- **ACP 连接层（ACP v1）**：JSON-RPC 2.0 over stdio、`initialize` 严格版本协商、`session/new` / `session/load` / `session/resume` / `session/prompt` / `session/cancel` 封装、能力解析、stderr 限长尾部与脱敏、自有进程树管理。
- **任务映射与持久化存储**：数据目录默认 `~/.bunny-acp-conductor/`（`BUNNY_ACP_DATA_DIR` 可覆盖），原子 JSON 状态快照、每任务 JSONL 事件日志、请求记录与终态结果文件；单活实例锁、跨进程状态锁、schema 迁移与备份、启动恢复与自有遗留进程清理。
- **创建与续派**：按 `(bunny_item_id, bunny_task_id, idempotency_key)` 与 `(task_id, idempotency_key)` 幂等；预派发失败可安全重试并标记 `superseded_by_task_id`；同会话恢复优先 `session/resume`、回退 `session/load`；提交边界为 `prepared` → `dispatching` → `dispatched`，崩溃后不重放 prompt。
- **权限策略**：默认拒绝的 allowlist（`tool_kinds` / `path_prefixes` AND 匹配）、工具调用 512 条 LRU 缓存、仅选择 `allow_once`、取消协同、`permission_decision` 审计事件与未支持 Client 方法一次性 `unsupported_client_request` 事件。
- **状态与事件流**：9 个任务状态、`session/update` 归一化与脱敏、`replay` / `late` / `truncated` / `unknown` 标记、事件保留裁剪与 `gap` / `trimmed_before` / `earliest_cursor` 游标语义、有界等待 `acp_wait`。
- **结果与诊断**：终态结果固化只读、`output_text` 按 Unicode 字符分页、`tool_calls` 摘要、`diagnostics`（`phase`、`prompt_delivered`、`retry_safe`、`uncertain`、`acp_error`、`stderr_summary`、`cancel_diagnostics` 等）与 transcript 分页请求记录。
- **取消、超时与进程收尾**：`acp_cancel_task` 异步接受、按 turn 阶段分派、`cancel_grace_ms` 宽限期、跨平台进程树终止、`cancel_diagnostics` 事件与取消期间权限协同。
- **自动化与真实 Agent 联调**：内置 fake ACP Agent 与 `test/` 定向测试；`scripts/run-agent-matrix.mjs` 联调脚本；OpenCode 1.19.0 与 Claude Agent ACP 0.85.1 通过首轮矩阵，Gemini CLI 0.68.0 与 Kimi Code CLI 2.4.1 记录为受限样本，详见 `docs/agent-matrix.md`。
- **文档**：README 使用文档、MCP 工具参考、安全与运维说明、真实 Agent 兼容矩阵、发布前检查清单，以及各实现模块的设计文档。

### 已知限制与未决问题

- `acp_list_agents` 的业务处理函数尚未实现，当前调用返回 `not_implemented`，profile 以 `config.json` 为准。
- ADR 0001 第 10.2 节列出的 `acp_health` 尚未进入工具 schema。
- `settings.stderr_tail_bytes` 与 `settings.log_max_bytes` 当前参与配置校验并作为保留字段；日志输出到 stderr，`<data-dir>/logs/conductor.log` 为预留路径。
- 运行时没有自动清理任务、CLI 清理命令或日志轮转；终态结果与任务记录默认长期保留。
- Windows 上 `resolveExecutable` 只接受 `.exe` 与 `.com`，npm 全局命令的 `.cmd` / `.ps1` 包装脚本需要改指向原生可执行文件或使用 `node` 启动入口脚本。
- 真实 Agent 联调覆盖 `session/resume`；`session/load` 回退、崩溃恢复不确定状态与强制终止由 fake ACP Agent 自动化覆盖。
- OpenCode 1.19.0 在联调场景中直接执行 shell 与写文件工具，未发出 `session/request_permission`；权限策略只在 Agent 通过 ACP 请求权限时生效。

### 许可证

本项目采用 [The Star And Thank Author License (SATA) Version 2.1](./LICENSE)。SPDX 表达式写作 `LicenseRef-SATA-2.1`。

[0.1.0]: https://github.com/klarkxy/bunny-acp-conductor/releases/tag/v0.1.0
