# 发布前检查清单（v0.1.0 / v2.1 架构迭代）

本文记录 Bunny ACP Conductor `0.1.0` 发布前的核对项、可重复校验命令与当前验证状态。正式创建 release、发布插件市场、安装或启用插件由维护者在最终实机验收与评审通过后执行；本清单不触发任何自动发版操作。

状态图例：`[x]` 已在本仓库自动化或静态核对完成；`[ ]` 待人工实机验收或发布时由维护者执行。已完成的受控实机联调与演练见第 5 节记录。

## 1. 范围与发布门禁约束

- [x] 插件包版本号保持 `0.1.0`，许可证保持 SATA 2.1（`LicenseRef-SATA-2.1`）。
- [x] 未创建 release 或 tag，未发布插件市场，未修改宿主 MiniMax Code 配置。
- [x] 包内、文档与示例不含真实账号信息、凭据、个人用户路径或专属工作流。

## 2. 许可证与版本一致性

- [x] `LICENSE` 为 The Star And Thank Author License (SATA) Version 2.1 原文；`THIRD_PARTY_NOTICES.md` 与 `third-party/` 保留上游参考项目的完整许可副本（`openclaw/acpx`、`Fei-Craft/Agent-Bridge`、`modelcontextprotocol/typescript-sdk`、`agentclientprotocol/typescript-sdk`、`openai/codex`）。
- [x] `package.json` 的 `license` 为 `LicenseRef-SATA-2.1`，与 `README.md`、`CHANGELOG.md` 一致。
- [x] 版本号 `0.1.0` 在以下四处保持一致：`package.json`、`.minimax-plugin/plugin.json`、`src/mcp-server.mjs`（`SERVER_INFO.version`）、`src/acp/protocol.mjs`（`PACKAGE_VERSION`）。`CHANGELOG.md` 的 `[0.1.0]` 为未发布草稿。
- [ ] 发版时若调整版本号，同步更新上述四处、`CHANGELOG.md` 与 `test/manifest.test.mjs` 中的版本断言并复跑校验。

核对命令：

```powershell
Select-String -Path package.json,.minimax-plugin/plugin.json,src/mcp-server.mjs,src/acp/protocol.mjs -Pattern '"0\.1\.0"'
```

## 3. 自动化校验与测试记录（本轮 v2.1 模拟夹具基线）

本轮通过以下只读校验与全量自动化套件验证五工具契约、单运行时与多实例隔离（全部基于仓库内置 fake ACP / fake Codex 夹具，无需真实账号或网络）：

```powershell
npm run validate:package
npm test
git diff --check
```

- **包结构自检（`npm run validate:package`）**：`ok: true`，`errors: []`（检查 Manifest 字段、图标扩展名与存在性、MCP 声明、Skill frontmatter、ASCII 路径深度、无 `node_modules`/符号链接/可执行二进制/安装脚本/凭据形态；图标 PNG 魔数签名与 `package.json` 无 `dependencies` 由 `test/manifest.test.mjs` 断言）。
- **Manifest、Skill 与 Schema 契约（`test/manifest.test.mjs`、`test/tool-schemas.test.mjs`、`test/profiles.test.mjs`）**：
  - `skills/acp-conductor/SKILL.md` 仅引用五个现行工具（`acp_discover_agents`、`acp_dispatch`、`acp_inspect`、`acp_respond_permission`、`acp_cancel`），不含旧版工具名、项目私链或本机路径。
  - `README.md` 与 `docs/tool-reference.md` 中的五工具 JSON 调用示例全部通过 `validateToolInput()` 校验。
  - `config.example.json` 校验通过且 `settings` 与默认计时值一致（`stall_timeout_ms: 1800000`、`turn_timeout_ms: 0`、`acp_idle_unload_ms: 0`）。
- **全量默认套件（`npm test`）**：
  - 覆盖全部八项黑盒回归、真实 `server.mjs` 五工具 stdio 迁移套件（`test/v2-stdio-migration.test.mjs`）、统一单运行时与升级回退演练（`test/unified-runtime.test.mjs`）、超时看门狗（`test/turn-timeouts.test.mjs`）、可选 ACP 空闲复用（`test/acp-connection-reuse.test.mjs`）以及底层传输/存储/权限/进程身份单测。
  - 平台分支与跳过口径：Windows 上仅跳过 1 项 POSIX 符号链接单测（`test/permission-policy.test.mjs`）；Linux CI 上仅跳过 4 项 Windows `.cmd`/`.ps1` 包装器单测（`test/acp-connection.test.mjs`、`test/codex-driver.test.mjs`）。CI 矩阵覆盖 `ubuntu-latest` 与 `windows-latest` 的 Node 20 与 Node 24。

## 4. 插件元数据与包体约束

| 检查项 | 契约要求 | 状态 |
| - | - | - |
| `.minimax-plugin/plugin.json` | `schemaVersion: 1`、`name: "bunny-acp-conductor"`、`version: "0.1.0"`、`icon: "icon.png"`、3 条非空 `exampleQueries`、`apps: []`、`mcpServers: ["bunny-acp-conductor.mcp.json"]`、`skills: ["skills/acp-conductor/SKILL.md"]` | [x] 由 `validate-package.mjs` 与 `test/manifest.test.mjs` 断言 |
| `bunny-acp-conductor.mcp.json` | `type: "stdio"`、`command: "node"`、`args: ["./server.mjs"]`、`timeout: 120000`，无 `url`/`headers`/`env` | [x] 同上 |
| `package.json` `scripts` 与依赖 | 仅含 `test` 与 `validate:package`，无 `preinstall`/`install`/`postinstall`，无 `dependencies` | [x] `scripts` 由 `validate-package.mjs` 与 `test/manifest.test.mjs` 断言；无 `dependencies` 由 `test/manifest.test.mjs` 断言 |
| 包体限制 | 条目 ≤ 2,048、文件 ≤ 1,024、解压总和 ≤ 64 MiB、单文件 ≤ 16 MiB、UTF-8 无 BOM、无可执行文件与敏感凭据 | [x] 同上 |

## 5. 实机验收记录与未验证项区分（2026-12-24，基线 `fd237e6` / 文档 `223fc58`）

| 类别 | 范围与结论 |
| - | - |
| **本轮 v2.1 Windows 真实 CLI 联调（`--transport stdio`）** | 已在 Windows x64（Node `v26.10.0`）隔离环境对五款内置 CLI 运行真实 `server.mjs` stdio 矩阵（总耗时 `164.8s`，`overall.status: "failed"` / `exit_code: 1` 仅因 `claude-agent-acp` 本机模型配置受阻，0 残留进程，详见 [docs/agent-matrix.md](./agent-matrix.md)）：**`opencode` `1.19.6`（`acp`）passed**（`verified`）、**`kimi` `2.4.1`（`acp`）passed**（`verified`）、**`codex` `0.179.0`（`codex`）passed**（`verified`，`on-request` 降级与 `permission_request_not_found` 核验为 `unsupported`）；**`gemini` `0.74.1`（`acp`）`auth_required`**（上游个人版客户端停用提示，环境受阻）；**`claude-agent-acp` `0.85.1`（`acp`）`case_failed`**（发现、建会话、取消与清理均通过，prompt 因本机默认自定义模型不被上游接受返回 `-32603`，环境受阻）。**0 产品缺陷**。 |
| **本轮 v2.1 真实 `server.mjs` stdio 受控演练（`fake-acp-agent.mjs` 夹具）** | 已在隔离临时 `<data-dir>` 通过真实 `server.mjs` stdio + 受控夹具 `test/fixtures/fake-acp-agent.mjs` 完成（同类契约亦由 `test/v2-stdio-migration.test.mjs` 与 `test/unified-runtime.test.mjs` 覆盖）：**双实例先查询后派发**（`2,992ms`）与**双实例先派发后查询**（`2,372ms`）均通过（`snapshot_source: "disk"`、外部 `acp_cancel` 返回 `task_owner_conflict` / `foreign_owner`、无误杀与旧快照、0 残留）；**ADR 0003 §7 升级、快照恢复与禁用复用**（`1,429ms`）通过（旧版 `interrupted` 不批量改写、坏文件与 `schema_version: 99` 不覆盖、`force_resume` 门禁生效、默认 `acp_idle_unload_ms: 0` 无残留子进程、升级前备份目录由当前 v2.1 `server.mjs` 读取完整还原原始 `interrupted` 状态；未启动旧版二进制包，旧序列化器降级仍列为下栏待复核项）。 |
| **本轮 v2.1 自动化已验证（模拟夹具 + CI）** | 全量 `npm test`（Linux / Windows × Node 20 / 24 CI 8/8 全绿）覆盖五工具契约、8 项 stdio 黑盒回归、单运行时与统一关停屏障、真实 `prompt_delivered` 送达证据、取消与进程树回收、静默/总时限超时、可选 ACP 空闲复用、Codex 可恢复重试与分场景矩阵判定。 |
| **历史 v1 真实 CLI 记录（2026-12-19，仅供参考）** | 首轮 v1 工具面曾在 Windows 上实测 OpenCode 1.19.0 与 Claude Agent ACP 0.85.1（通过当时场景），Gemini CLI 0.68.0 与 Kimi Code CLI 2.4.1 返回 `auth_required`。该记录**不代表本轮 v2.1 实机验收结论**。 |
| **待人工实机确认与未验证项（不宣称通过）** | [ ] **Windows MiniMax Code 桌面端 UI 实机观测**：已只读识别本机安装版本 `MiniMax Code 3.1.30.266`，但尚未在桌面端 GUI 内执行插件加载以及“新会话 / 并行会话 / 刷新 / 宿主重启是否新建 MCP 进程”的人工观测；[ ] `gemini` 有效商用凭据与 `claude-agent-acp` 可用默认模型下的完整续派实测；[ ] 真实 CLI 下的静默/整轮超时（`stall_timeout_ms` / `turn_timeout_ms`，`run-agent-matrix.mjs` 无独立超时场景，当前由 `test/turn-timeouts.test.mjs` 与 `test/v2-stdio-migration.test.mjs` 模拟覆盖）；[ ] 真实 ACP 触发 `on-request` 交互审批；[ ] 按 ADR 0003 §7 步骤 3 启动真实旧版二进制包的降级复核；[ ] macOS 平台实机验证。 |

### 发布结论建议

- **当前结论：有限支持 / 待桌面端最后一步人工宿主确认后放行（Conditional — Pending MiniMax Code GUI Verification）**。
- **已达标项**：
  - **真实外部 CLI 核心链路**：2 款真实 ACP CLI（`opencode` `1.19.6`、`kimi` `2.4.1`）与真实 `codex`（`0.179.0`）通过真实 `server.mjs` stdio 矩阵的首轮、幂等、同会话续派、重启恢复、取消与零残留清理；
  - **受控 `server.mjs` 夹具演练与全量 CI**：双 MCP 实例两种时序隔离、ADR 0003 §7 升级与备份快照恢复（当前 v2.1 运行时核对）、以及 Linux/Windows × Node 20/24 全量 CI（8/8）全部通过，**未发现 P0/P1 或其他产品缺陷**。
- **剩余门禁与风险**：发布前需由维护者在授权的 Windows `MiniMax Code 3.1.30.266` 桌面端完成插件安装与会话/刷新/重启生命周期观测，确认无意外多实例冲突后再关闭最终验收单并决定是否发版；`gemini`、`claude-agent-acp`、真实 CLI 超时/交互审批与旧版二进制降级需按需在具备对应条件的环境中复测。

## 6. 升级、回退与运维核对

- [x] [docs/security-and-operations.md](./security-and-operations.md) 与 [README.md](../README.md) 已明确停止旧实例、备份 `<data-dir>`、冷启动验证（`acp_idle_unload_ms: 0`）、按需开启复用、以及降级回退恢复兼容快照的步骤，并明示禁止新旧版本并行写入。
- [x] [docs/tool-reference.md](./tool-reference.md) 与 [skills/acp-conductor/SKILL.md](../skills/acp-conductor/SKILL.md) 已覆盖仅发现、鉴权失败、外部只读快照、审批中、长任务/超时、终态与送达不明六类返回的可执行下一步，且严禁对送达不明的写任务自动重放。
- [x] 历史 v1 模块设计文档（`docs/storage.md`、`docs/permissions.md`、`docs/cancellation.md`、`docs/results.md`、`docs/status-events.md`、`docs/conductor.md`、`docs/acp-connection.md`、`docs/plugin-skeleton.md`）已明确标注历史版本归档提示。

## 7. 发布步骤（尚未执行，由维护者在完成剩余实机确认后执行）

- [ ] 完成 Windows MiniMax Code 桌面端 UI 实机加载与会话/刷新/重启 MCP 进程生命周期观测，补齐最终宿主记录（Windows 五款真实 CLI 矩阵与受控双实例 / 升级演练已完成并记录于第 5 节与 [docs/agent-matrix.md](./agent-matrix.md)）。
- [ ] 确认全部 PR 以 merge commit 合入 `main`，在合入提交上重跑 `npm run validate:package` 与 `npm test`。
- [ ] 创建 `v0.1.0` tag 与 GitHub Release（基于 [CHANGELOG.md](../CHANGELOG.md) 补充发布日期与 commit 链接，保留已知限制）。
- [ ] 按官方流程提交或安装本地插件包，在干净环境中复核五工具发现、派发、检查、审批与取消链路。
