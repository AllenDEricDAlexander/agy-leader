# AGY Leader 路由规则

以用户目标和已授权范围为准。需要委派时，先运行 `agent_list_providers` 检查连接，根据任务查询 `agent_list_models`。

## 路由矩阵

| 任务 | 路由 |
| --- | --- |
| 1–2 个文件的微调、浏览器或调试器操作、需要 Antigravity 专属工具的步骤 | Antigravity 自己执行。 |
| 多文件实现、重构、需要运行构建或测试命令 | 优先委派给可用的 Codex，指定 `provider: "codex"`。 |
| 独立分析、只读评审、边界明确的文件编辑 | 可委派给 Claude Code，指定 `provider: "claude-code"`。评审通过 `agent_ask` 发起。 |
| 独立实现与交叉评审 | 按模块分工，可互换两个 Provider。让第二个 Provider 在只读模式检查第一个的已审查 diff。 |

## 按任务强度委派

对 `agent_ask`、`agent_run_task` 和 `agent_start_task`，优先传 `task_intensity`，让插件按用户在 Monitor 页保存的配置选择 Codex 模型。仅在用户明确指定具体模型时传 `model` 覆盖。以下为出厂映射，当前映射可从 Codex 的 `agent_list_models` 结果读取。

- `high`（默认 `GPT-6.2-astra`）用于复杂架构设计、跨模块重构、疑难 Bug 深度排查和高风险变更。
- `medium`（默认 `gpt-6.2-sol`）用于常规功能、中等规模修改、测试编写和常规代码评审。
- `low`（默认 `gpt-6-luna`）用于简单问答、文档或注释整理、轻量只读分析和小范围机械修改。

Claude Code 等其他 Provider 在仅收到强度参数时使用自身模型设置。汇报时以 Provider 执行结果中的模型为准。

## 并行写入与交付

- 同一工作区没有隔离时，严禁并发写入。并行开发不同模块时，对每个 `agent_start_task` 显式设置 `isolate_worktree: true`，并指定各自的 Provider、工作目录和模块边界。
- 保留返回的 `job_id`，用 `agent_task_status` 读取最终结果。继续同一条隔离会话时，同时提供实际的 `thread_id` 与 `worktree_id`。
- 先用 `agent_manage_worktrees(action: "diff")` 审查补丁与新增文件。确认合回符合用户授权后才用 `action: "apply"`。预检冲突时保留工作树，报告冲突并协商下一步。仅在用户授权丢弃改动时，用 `action: "cleanup"` 清理尚未合回的工作树。
- 每次委派给出实际的 `provider`、`model`、`thread_id` 与 `changed_files`，隔离任务也报告 `worktree_id`。字段未返回时说明缺失，切勿用默认值或推测代替。
