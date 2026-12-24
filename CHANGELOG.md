# Changelog

本文件记录 Bunny ACP Conductor 的版本变更。格式参考 Keep a Changelog，版本号遵循 SemVer。当前 `[0.1.0]` 条目是发布前的 release notes 草稿，正式 release 由维护者在实机验收与评审通过后创建；v2.1 架构迭代不自动变更包版本号。

## [0.1.0] - 未发布（release notes 草稿）

首个公开版本（v2.1 统一薄底座架构）。插件以本地 MiniMax Code 插件包形式交付，由零第三方依赖的 Node.js 20+ stdio MCP Server、通用 Skill 与本地插件 Manifest 组成，以标准 `AcpDriver`（ACP v1）与内置非标 `CodexDriver`（`codex exec --json`）双轨接入外部编码 CLI，并维护外部会话、turn 与 Bunny 事项、任务之间的映射。

### 新增与重构

- **插件包与零配置开箱**：`.minimax-plugin/plugin.json` Manifest、`bunny-acp-conductor.mcp.json` stdio 声明（`command: "node"`、`args: ["./server.mjs"]`、`timeout: 120000`）、`server.mjs`（MCP `2025-11-25` 至 `2024-11-05`）、`skills/acp-conductor/SKILL.md`、可选覆盖示例 `config.example.json` 与包自检脚本 `scripts/validate-package.mjs`。
- **五工具统一 MCP 契约**：`acp_discover_agents`、`acp_dispatch`、`acp_inspect`、`acp_respond_permission`、`acp_cancel`；所有 schema 开启 `additionalProperties: false` 并统一 `{ ok, ... }` / `{ ok: false, error: { code, message, retryable, details } }` 信封与严格入参校验。
- **零配置自动发现与分层就绪**：内置探测 `opencode`、`claude-agent-acp`、`gemini`、`kimi` 与 `codex`；支持 `custom_agent` 独立持久化（`<data-dir>/custom-agents.json`）、单目标 `agent_id` 探测、显式只读 `session_preflight`、分层就绪字段（`probe_level`、`readiness`、`failure_phase`）、Codex `--version` 与 `exec --help` 能力核验、有界并发与智能缓存失效（`<data-dir>/discovery-cache.json`）。
- **双轨驱动与 Windows `.cmd` 解包**：标准 `AcpDriver` 支持按协商能力优先 `session/resume` 并仅在 `-32601` 时回退 `session/load`、事件驱动回放排空与帧隔离、多 CLI 模型/模式参数适配；内置 `CodexDriver` 适配非交互 `codex exec --json` / `resume <thread_id>`、可恢复错误重试与过程/终态正文区分；Windows 可执行解析器直接解包 npm / pnpm / yarn `.cmd` shim（`shell: false`）。
- **统一单运行时与多实例任务归属**：收敛为单一 `ConductorRuntime` + 单一 `TaskStore`（每任务一文件 `<data-dir>/tasks/<task_id>.json`）；每任务短锁 + `revision` + `owner`（`instance_id` / `pid` / `process_started_at`）消除全局单实例锁限制，实现跨实例磁盘刷新、`snapshot_source`（`"local"` / `"disk"`）标记、外部控制隔离（`task_owner_conflict` / `task_owner_unknown`）、PID 复用安全孤儿回收与按需锁内恢复。
- **送达证据、统一取消与六类计时**：基于本轮协议证据判定 `diagnostics.prompt_delivered`（`false` / `true` / `"unknown"`），写前故障明确可重试，写后断连与未确认退出收敛 `unknown` 且禁止自动重放；统一取消与审批收尾并回收跨平台进程树；新增可配置 `settings.stall_timeout_ms`（默认 `1800000`）、`settings.turn_timeout_ms`（默认 `0` 关闭）与可选健康 ACP 空闲连接复用 `settings.acp_idle_unload_ms`（默认 `0` 逐轮关闭，LRU 上限 4 条）。
- **四档权限模式与挂起审批**：支持 `readonly`、`workspace-write`（默认）、`full-auto` 与 `on-request`；ACP `on-request` 支持并发挂起审批与 `acp_respond_permission` 响应；Codex 非交互自动降级为 `workspace-write` 并记录 `diagnostics.permission_mode_fallback`。
- **幂等预约、无损正文与脱敏诊断**：进程内同步预约 `(bunny_item_id, bunny_task_id, idempotency_key)` 与 `(task_id, idempotency_key)` 防止同键并发重复创建/续派；业务 `output_text`、工具摘要与事件正文无损保留（支持按 Unicode 码点分页），插件日志、错误与 `stderr_summary` 限长脱敏。
- **自动化回归与分场景联调脚本**：全部八项黑盒回归与真实 `server.mjs` 五工具 stdio 迁移套件并入默认 `npm test`；`scripts/run-agent-matrix.mjs` 支持进程内 `runtime` 与真实 `--stdio` 双模式的分场景判定（`passed` / `failed` / `skipped` / `auth_required` / `unsupported`）与 `--strict` / `--require` 门禁。

### 已知限制与未决事项

- **实机验证范围与待人工确认项**：已在 Windows x64 完成五款真实 CLI 的 `scripts/run-agent-matrix.mjs --transport stdio` 矩阵联调（`opencode` `1.19.6`、`kimi` `2.4.1`、`codex` `0.179.0` 全部通过首轮、幂等、同会话续派、重启恢复、取消与零残留清理；`gemini` `0.74.1` 因上游个人版客户端停用返回 `auth_required`、`claude-agent-acp` `0.85.1` 因本机默认自定义模型被上游拒绝返回 `-32603`，均属环境受阻，0 产品缺陷；详见 [docs/agent-matrix.md](./docs/agent-matrix.md)）。Windows MiniMax Code 桌面端 UI 实机加载与会话/刷新/重启生命周期观测、`gemini`/`claude-agent-acp` 有效环境完整续派、真实 CLI 超时/交互审批、真实旧版二进制包降级以及 macOS 实机验证仍待人工确认。
- **Codex 非交互限制**：`codex exec` 无法挂起交互式权限审批，`on-request` 自动降级为 `workspace-write`，调用 `acp_respond_permission` 返回 `permission_request_not_found`。
- **权限判定边界**：`permission_mode` 仅在 Agent 通过 ACP 发出 `session/request_permission` 时生效，无法替代外部 Agent 自身与操作系统的沙箱边界。
- **数据治理与日志**：运行时不内置自动清理或日志文件轮转，运行日志以脱敏 JSON 行输出到 stderr，历史任务文件 `<data-dir>/tasks/*.json` 默认保留直至手工清理。
- **跨进程幂等边界**：`metadata.idempotency_key` 与请求指纹仅在当前服务进程内存中生效，重启或切换实例后新建请求不跨进程去重。

### 许可证

本项目采用 [The Star And Thank Author License (SATA) Version 2.1](./LICENSE)。SPDX 表达式写作 `LicenseRef-SATA-2.1`。

[0.1.0]: https://github.com/klarkxy/bunny-acp-conductor/releases/tag/v0.1.0
