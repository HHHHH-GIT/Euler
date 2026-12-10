---
description: 依次完成代码侦察、方案制定、实现和独立审查
---

目标与约束

$ARGUMENTS

1. 用 `spawn_agent` 派发 `scout`，给出实际入口和要定位的问题。用 `wait_agent` 收集证据，有需要时用 `inspect_agent` 查阅完整报告。
2. 将目标、约束和侦察结果交给 `planner`。确认实施范围、依赖顺序和最小验证。处理会改变范围的未决问题。
3. 将选定方案交给 `worker`。有 Git 仓库且需要隔离时用 `worktree: true`。保留 worker 的工作目录、分支、改动和验证结果。
4. 用 `reviewer` 检查 worker 的同一工作目录和 diff。让审查者独立核对问题与证据，及时汇报未决风险。
5. 向用户交付结果、实际验证和审查问题。如有 worktree，报告其路径和分支，清理与合并按项目要求执行。
