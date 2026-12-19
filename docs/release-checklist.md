# 发布前检查清单（v0.1.0）

本文记录 Bunny ACP Conductor 首版发布前的核对项、可重复命令与实测输出。正式创建 release、发布插件市场、安装或启用插件由维护者在独立评审通过并合入后执行；本清单中的“已完成”只表示本仓库内的准备与校验已完成。

状态图例：`[x]` 已完成并核对；`[ ]` 待发布时由维护者执行或待后续处理。

## 1. 范围与禁止事项

- [x] 本次变更只涉及使用文档、Skill、安全与运维说明、发布准备文档、插件 Manifest 示例查询与对应测试断言。产品实现代码（`src/`、`server.mjs`、`scripts/`）保持原样。
- [x] 未创建 release 或 tag。
- [x] 未发布插件市场，未提交市场审核。
- [x] 未安装或启用本插件，未修改 MiniMax Code 配置。
- [x] 已用只读命令确认本机插件列表中没有 `bunny-acp-conductor`（见第 3 节输出）。

## 2. 许可证与版本

- [x] `LICENSE` 为 The Star And Thank Author License (SATA) Version 2.1 原文，版权声明、项目 URL 与许可条款保持完整。
- [x] `package.json` 的 `license` 为 `LicenseRef-SATA-2.1`，与 README、CHANGELOG 的 SPDX 说明一致。SATA 2.1 属于自定义许可证，SPDX 许可证列表暂无对应标识，使用 `LicenseRef-SATA-2.1` 表达；发布说明与市场描述中保留同一表述。
- [x] README 的许可证段落说明 SATA 基于 MIT、附加可选的 star 与致谢邀请，再分发时保留版权声明、项目 URL 与许可文本。
- [x] 版本号 `0.1.0` 在以下位置一致：`package.json`、`.minimax-plugin/plugin.json`、`src/mcp-server.mjs` 的 `SERVER_INFO.version`、`src/acp/protocol.mjs` 的 `PACKAGE_VERSION`。`CHANGELOG.md` 的 `[0.1.0]` 为未发布草稿。
- [ ] 发版时若调整版本号，同步更新上述四处、`CHANGELOG.md` 与 `test/manifest.test.mjs` 中的版本断言，并重新执行本清单的命令。

版本一致性核对命令与输出：

```powershell
Select-String -Path package.json,.minimax-plugin/plugin.json,src/mcp-server.mjs,src/acp/protocol.mjs -Pattern '"0\.1\.0"'
```

```text
package.json:3: "version": "0.1.0",
.minimax-plugin\plugin.json:5: "version": "0.1.0",
src\mcp-server.mjs:9: version: "0.1.0"
src\acp\protocol.mjs:4: export const PACKAGE_VERSION = "0.1.0";
```

## 3. 官方本地校验方式与实测记录

官方 `mcode plugin` CLI 当前提供 `list / add / remove / enable / disable / marketplace` 子命令，没有独立的离线 `validate` 子命令（`mcode plugin --help` 实测）。

```text
Commands:
  list [options]                            List installed or available Plugins
  add [options] <plugin[@marketplace]>      Install a Plugin
  remove [options] <plugin[@marketplace]>   Uninstall a Plugin
  enable [options] <plugin[@marketplace]>   Enable a Plugin
  disable [options] <plugin[@marketplace]>  Disable a Plugin
  marketplace                               List or refresh MiniMax Code Plugin sources
```

因此本地核对由三部分组成：只读 CLI 状态确认、包结构/Manifest 自检脚本 `scripts/validate-package.mjs`（按 ADR 第 2.4 与 12 节的官方 Manifest、路径、包体与安全限制实现）、以及 MCP stdio 实启动与定向测试。市场提交时的服务端校验属于市场发布流程，不在本轮执行。

### 3.1 只读确认插件未安装、本机配置未变化

```powershell
mcode plugin list --marketplace local --json
```

```json
{
  "installed": [
    {
      "pluginId": "cutline@local",
      "name": "cutline",
      "displayName": "Cutline",
      "marketplaceName": "local",
      "version": "0.2.0",
      "description": "浏览器里的视频剪辑台：时间线剪切、字幕、动效、调色与导出，聊天里一句话就能剪片。",
      "author": "klarkxy",
      "installed": true,
      "enabled": true,
      "capabilities": {
        "appCount": 0,
        "mcpServerCount": 1,
        "skillCount": 1
      }
    }
  ],
  "available": []
}
```

输出中没有 `bunny-acp-conductor`，确认本插件处于未安装、未启用状态。

### 3.2 包结构与 Manifest 自检

```powershell
node scripts/validate-package.mjs
```

```json
{
  "ok": true,
  "errors": [],
  "stats": {
    "entries": 99,
    "files": 87,
    "totalBytes": 1642360,
    "largestFile": {
      "path": "src/conductor/runtime.mjs",
      "bytes": 108132
    }
  }
}
```

### 3.3 定向测试与 MCP stdio 实启动

```powershell
node --test --test-concurrency=1 test/manifest.test.mjs test/tool-schemas.test.mjs test/mcp-server.test.mjs test/profiles.test.mjs test/paths-log.test.mjs
node --test --test-concurrency=1 test/conductor-mcp.test.mjs test/conductor-e2e.test.mjs
```

输出摘要：

- 第一组：`tests 33`、`pass 33`、`fail 0`。覆盖 Manifest 逐字段断言与示例查询、图标 PNG 签名、MCP 声明、Skill frontmatter 与通用性约束、`config.example.json` 校验、包自检、九个工具 schema 与入参校验、stdio MCP 服务器工具往返与配置校验。
- 第二组：`tests 10`、`pass 10`、`fail 0`。覆盖 `server.mjs` 真实 stdio 往返的创建、续派与异步取消，以及 fake ACP Agent 的完整生命周期（创建、状态与事件、续派、结果、transcript、取消、崩溃恢复、能力差异与并发冲突）。

未运行仓库全量 `npm test`：按项目约定只运行与改动相关的定向测试与必要静态检查，避免并行高负载测试进程。本次改动没有修改产品实现代码，相关实现测试在前序 Issue 的独立评审中已覆盖。

### 3.4 文档示例的 MCP 实跑核对

使用临时数据目录与仓库内 fake ACP Agent，通过 `server.mjs` 的 stdio MCP 接口按 README 的创建、查询、等待、事件、续派、结果、transcript 与取消顺序执行一轮，并核对错误形态（临时脚本不进入仓库）：

- `tools/list` 返回九个工具；`acp_list_agents` 返回 `not_implemented`，与文档一致。
- `acp_create_task` 返回 `status: "running"`、`prompt_delivered: "unknown"`、`reused: false`；同键重复创建返回 `reused: true` 与同一组 ID。
- `acp_wait` 在终态返回 `timed_out: false`、`changed: true` 与 `cursor`；再次等待返回 `timed_out: true`、`changed: false`。
- `acp_list_events` 返回 `events[]`、`next_cursor`、`has_more`、`earliest_cursor`、`trimmed_before`、`gap`；`acp_get_result` 返回 `final: true`、`output_text`、`tool_calls`、`diagnostics` 与分页游标；`acp_get_transcript` 返回 `items[]` 与 `prompt` 请求摘要。
- `acp_follow_up` 返回同一 `external_session_id` 与新 `turn_id`。
- 对忽略取消的 profile：`acp_cancel_task` 返回 `accepted: true`、`status: "cancelling"`；等待宽限期后终态为 `cancelled`、`forced_cancel: true`、`prompt_delivered: "unknown"`、`reason: "cancel_grace_expired"`，结果 `diagnostics.phase: "cancel"` 且含 `cancel_diagnostics`；再次取消返回 `already_terminal: true`；随后 `acp_follow_up` 返回 `task_not_followable`。
- 错误形态核对：未知字段与未知工具返回 `invalid_params`，缺少配置返回 `invalid_params` 且 `details.reason: "config_missing"`，非法配置返回 `details.reason: "config_invalid"`，越界目录返回 `cwd_not_allowed`，非文本块返回 `unsupported_content_block`，超长 prompt 返回 `prompt_too_large`，未知任务返回 `task_not_found`，映射不符返回 `task_mapping_mismatch`，同数据目录第二实例返回 `conductor_instance_locked`（`retryable: true`）。

### 3.5 文档链接、示例与敏感内容扫描

临时核对脚本（不进入仓库）遍历全部 Markdown 文件，检查相对链接与锚点、`json` 代码块可解析性，并扫描真实凭据形态、用户主目录路径与本机临时路径。

```json
{
  "markdownFiles": 17,
  "linkErrors": [],
  "jsonBlocks": { "total": 34, "failed": [] },
  "scanHits": []
}
```

## 4. 插件元数据与包体核对

### 4.1 Manifest（`.minimax-plugin/plugin.json`）

| 字段 | 值 | 核对 |
| - | - | - |
| `schemaVersion` | `1` | 通过 |
| `name` | `bunny-acp-conductor` | 匹配 `^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$`，不超过 80 字符 |
| `displayName` | `Bunny ACP Conductor` | 非空 |
| `version` | `0.1.0` | SemVer，与 `package.json` 一致 |
| `description` | `Connect Bunny to external ACP agents while maintaining task and session mappings.` | 非空 |
| `author` | `klarkxy` | 非空 |
| `icon` | `icon.png` | 文件存在，PNG 签名 `89 50 4E 47 0D 0A 1A 0A`，大小小于 16 MiB |
| `category` | `Code` | 官方类别 |
| `exampleQueries` | 3 条 | 不超过 3 条非空字符串；本轮将原“列出 profile”查询替换为已经实现的创建、状态/结果与同会话续派查询，与当前工具面一致 |
| `apps` | `[]` | 首版不接远程 Connector，不保存凭据 |
| `mcpServers` | `["bunny-acp-conductor.mcp.json"]` | 包内相对路径存在且通过 MCP 声明校验 |
| `skills` | `["skills/acp-conductor/SKILL.md"]` | 路径符合 `skills/<name>/SKILL.md`，frontmatter 有效 |

能力数组 `apps + mcpServers + skills` 共 2 项（MCP + Skill），满足“至少一种能力”。Manifest 未包含 `deliveryTargets`、`installationPolicy`、`listed`、`hooks` 等未支持字段。

### 4.2 MCP 声明（`bunny-acp-conductor.mcp.json`）

- `type: "stdio"`，`command: "node"`（PATH 可解析的解释器名，无路径分隔符），`args: ["./server.mjs"]`（包内相对路径且文件存在）。
- `timeout: 120000`（正整数毫秒），与最长 `setup_timeout_ms`（90,000 毫秒）加进程终止确认（5,000 毫秒）的预算相容。
- 声明中无 `url`、`headers`、`env`、密钥或用户路径。

### 4.3 Skill（`skills/acp-conductor/SKILL.md`）

- frontmatter `name: acp-conductor` 与目录名一致，`description` 非空。
- 只写通用方法：工具选择、创建、续派、查询与等待、结果与记录、取消、错误与重试；未写入项目名称、仓库地址、Issue 编号或本机路径（由 `test/manifest.test.mjs` 断言）。
- 覆盖九个工具名，并说明 `acp_list_agents` 当前可能返回 `not_implemented`、此时以配置或权威文档中的 `agent_profile_id` 为准。

### 4.4 包体限制与内容核对

包校验脚本检查以下限制，实测全部通过：

| 项目 | 限制 | 本次实测 |
| - | - | - |
| ZIP 条目（含目录） | 不超过 2,048 | 99 项 |
| 普通文件 | 不超过 1,024 | 87 个 |
| 全部普通文件解压总和 | 不超过 64 MiB（67,108,864 字节） | 1,642,360 字节 |
| 单文件 | 不超过 16 MiB（16,777,216 字节） | `src/conductor/runtime.mjs`，108,132 字节 |
| 路径与文件名 | 仅 ASCII 字母、数字、点、下划线、连字符与 `/`；深度 ≤ 16 段、路径 ≤ 512 字节、单段 ≤ 128 字节、无 Windows 保留名与大小写冲突 | 通过 |
| 链接与特殊文件 | 禁止符号链接、硬链接、`node_modules`、`.gitmodules`、非普通文件 | 通过 |
| 可执行内容 | 禁止 `.exe/.dll/.so/.dylib/.node/.bat/.cmd/.ps1/.sh/.com/.msi`、MZ 与 ELF、Mach-O 二进制 | 通过 |
| 文本编码 | UTF-8 无 BOM，禁止 Git LFS 指针 | 通过 |
| 安装脚本 | `package.json` 的 `scripts` 仅含 `test` 与 `validate:package`，无 `preinstall` / `install` / `postinstall` | 通过 |
| 凭据扫描 | 禁止 `sk-`、`gh[pousr]_`、`github_pat_`、`AKIA`、私钥块、JWT、`Authorization: Bearer` 形态 | 通过 |

## 5. 安全与隐私核对

- [x] 插件包内无真实密钥、访问令牌、私钥、`env` 凭据或远程 MCP 地址；`config.example.json` 只含占位路径与非敏感常量。
- [x] 本轮文档与示例使用占位路径（如 `/absolute/path/to/workspace`、`C:/absolute/path/to/workspace`）和示例 ID，不含个人 token、用户主目录路径或本机临时路径。ADR 第 15 节的一处用户主目录引用已改为数据目录的相对描述，扫描结果见 3.5。
- [x] 文档说明默认拒绝的 allowlist 仅为降低无人值守自动化风险，外部 Agent 的进程权限与沙箱边界由 Agent 自身与操作系统决定。
- [x] 文档说明凭据归外部 Agent CLI 管理，插件不调用 `authenticate`，不保存或注入凭据；`auth_required` 的处理方式与 #10 联调结果一致。
- [x] 文档说明脱敏范围、事件/结果/请求记录保存内容、保留上限、手工清理与备份步骤，以及当前没有自动清理任务与日志文件轮转。
- [x] 文档说明单活实例锁与 `conductor_instance_locked`、自有进程登记与进程树终止、启动清理只处理 PID 与创建时间匹配的自有记录。
- [x] 真实 Agent 受限样本（Gemini CLI 0.68.0、Kimi Code CLI 2.4.1）与未实测路径（`session/load` 回退、崩溃恢复不确定状态、强制终止）沿用 #10 已披露口径，文档未把未实测路径写成通过。

## 6. 兼容矩阵核对

| 维度 | 核对结果 |
| - | - |
| OpenCode | 1.19.0 通过；`session/resume` 恢复、同会话续派、正常取消（约 140 ms，`forced_cancel: false`）。shell 与写文件场景未发出 `session/request_permission`，权限策略在该两场景未被触发。 |
| Claude Agent ACP | 0.85.1 通过；`session/resume` 恢复、同会话续派、正常取消（约 141 ms）。edit 场景发出权限请求，按 `default_deny` 拒绝并写审计事件。 |
| Gemini CLI | 0.68.0 受限样本：握手成功，`session/new` 返回 `-32000`，映射为 `auth_required`。 |
| Kimi Code CLI | 2.4.1 受限样本：握手成功，`session/new` 返回认证要求，映射为 `auth_required`。 |
| 自动化基线 | fake ACP Agent 覆盖 `session/load` 回退、`resume` 方法不存在回退、能力缺失、崩溃恢复 `interrupted`、强制终止与无法确认退出。 |
| 平台 | 真实矩阵联调环境为 Windows 11（win32 10.0.26200）与 Node.js v26.10.0；Linux/macOS 路径由单元测试与 POSIX 进程组测试覆盖，未在真实 Agent 上复测。 |

逐场景结果、握手能力与复现方式见 [agent-matrix.md](./agent-matrix.md)。

## 7. 未决问题与发布决策

以下事项在 0.1.0 中保持现状，发布前由维护者确认处理方式（接受为已披露限制，或另开 Issue）：

- [ ] `acp_list_agents` 已声明但业务处理函数未实现，调用返回 `not_implemented`。文档与 Skill 已按当前行为说明 profile 从 `config.json` 读取；Manifest 的 `exampleQueries` 已避开该工具。需要决定是否在 0.1.0 发布前实现，或在 release notes 中明确列为已知缺口。
- [ ] ADR 0001 第 10.2 节列出的 `acp_health` 未进入工具 schema，留待契约对齐。
- [ ] `settings.stderr_tail_bytes` 与 `settings.log_max_bytes` 参与配置校验并作为保留字段；日志写入 stderr，`logs/conductor.log` 为预留路径，未实现文件日志与轮转。
- [ ] 运行时没有自动清理任务、CLI 清理命令或保留策略默认过期；终态结果、请求记录与任务记录默认长期保留。
- [ ] Windows 上 `resolveExecutable` 只接受 `.exe` / `.com`，npm 全局 `.cmd` / `.ps1` 包装脚本需要改指向原生可执行文件或使用 `node` 启动入口脚本。
- [ ] 真实 Agent 未覆盖 `session/load` 回退、崩溃恢复与强制终止路径，由 fake ACP Agent 自动化覆盖。
- [ ] OpenCode 1.19.0 在联调场景中直接执行 shell 与写文件工具，未触发权限策略。
- [ ] #10 独立评审遗留的非阻断事项：`docs/agent-matrix.md` 保留本机模型别名；非对象 `session/update` 的文档与适配器边界口径；e2e 临时目录清理顺序；矩阵 runtime 异常清理与中断处理；握手证据结构统一；慢响应窗口稳定性；单次事件计数与取消时延说明；本机 spec 留在任务产物中。这些不属于本 Issue 范围，留后续小范围收敛。
- [ ] #2–#9 独立评审遗留的非阻断清理项按各 Issue 记录留后续处理，本 Issue 未修改产品代码与测试逻辑。

## 8. 发布步骤（尚未执行）

以下步骤在独立评审通过并合入 `main` 后由维护者执行：

- [ ] 确认独立评审结论为通过，PR 以 merge commit 合入 `main`。
- [ ] 在合入的提交上重新执行第 3 节的全部命令，确认输出与本文一致；若包内容变化，更新第 4.4 节的统计数字。
- [ ] 创建 `v0.1.0` tag（指向合入提交）。
- [ ] 以 [CHANGELOG.md](../CHANGELOG.md) 的 `[0.1.0]` 条目为基础创建 GitHub Release，补充发布日期与完整 commit 链接；保持已知限制章节完整。
- [ ] 如需提交插件市场，使用官方提交指南与包体规则复核包根目录（根目录直接包含 `.minimax-plugin/plugin.json`，无额外顶层目录），并等待官方服务端校验结果。
- [ ] 在干净的 MiniMax Code 用户配置中安装并启用插件，按 README 完成一次真实 Agent 的创建、查询、续派、结果与取消流程；记录使用的 Agent 版本与登录方式。
- [ ] 发布后确认插件市场页面、Release notes 与 README 的许可证和已知限制一致。

## 9. 本轮执行记录

- 操作时间：2026-12-19。
- 环境：Windows 11（win32 10.0.26200）、Node.js v26.10.0、git 2.46.0.windows.1。
- 分支：`docs/11-usage-and-release-prep`，基线 `0bb4776`（`main` 合入 #10 后的 merge commit）。
- 执行命令：第 2、3 节列出的版本核对、`mcode plugin --help`、`mcode plugin list --marketplace local --json`、`node scripts/validate-package.mjs`、两组定向测试与临时文档核对脚本。
- 未执行项：仓库全量 `npm test`（避免高负载全量测试）；真实 Agent 联调（沿用 #10 结果）；安装或启用插件、修改 MiniMax Code 配置、创建 release、发布插件市场（按本 Issue 约定禁止）。
