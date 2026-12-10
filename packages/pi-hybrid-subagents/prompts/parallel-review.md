---
description: 用并行 reviewer 和 oracle 从多个角度审查同一份改动
---

审查目标与范围

$ARGUMENTS

用一次 `spawn_agent` 的 `tasks` 派发三个独立任务，使用同一份变更的工作目录。

- `reviewer` 检查正常入口、输入边界和已有行为的回归风险。
- `reviewer` 检查路径权限、持久化、失败恢复与测试覆盖。
- `oracle` 验证架构假设与相互竞争的根因解释。

用 `wait_agent` 等待已成功派发的 ID。记录派发失败与超时，必要时读取各自的 Artifact。按严重程度合并重复发现，保留证据和分歧，报告实际审查范围。
