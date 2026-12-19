# Bunny ACP Conductor

Bunny ACP Conductor 是 Bunny 的 ACP client 插件。它通过 Agent Client Protocol 接入外部 Agent，并维护外部会话／任务 ID 与 Bunny 事项、任务的映射。

首版目标是支持创建与续派、状态回传、结果回收和取消。

## 当前状态

仓库处于计划阶段：首版工作全部拆分在 Issues 中，代码、文档与发布准备随各 Issue 的 PR 合入。

## 文档

- [ADR 0001：首版架构边界（ACP v1）](./docs/adr/0001-v1-architecture.md)
- [ADR 索引](./docs/adr/README.md)
- [任务映射与持久化存储](./docs/storage.md)
- [ACP 连接层（ACP v1）](./docs/acp-connection.md)
- [创建任务与续派](./docs/conductor.md)
- [权限请求与未支持 Client 能力](./docs/permissions.md)
- [状态回传与事件流查询](./docs/status-events.md)
- [取消、超时与进程收尾](./docs/cancellation.md)
- [结果回收、诊断与 transcript](./docs/results.md)
- [真实 ACP Agent 兼容矩阵](./docs/agent-matrix.md)

## 许可证

本项目采用 [The Star And Thank Author License (SATA) Version 2.1](./LICENSE)（基于 MIT，附加可选的 star 与致谢邀请）。SATA 2.1 是自定义许可证，SPDX 官方许可证列表暂无对应标识；需要 SPDX 表达式时写作 `LicenseRef-SATA-2.1`。

## 协作方式

- 每个 Issue 对应一个 PR，PR 经 review 通过后以 merge commit 合入 `main`。
- 实现变更只通过 PR 进入 `main`，`main` 保持可发布状态。
