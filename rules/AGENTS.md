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

对 `agent_ask`、`agent_run_task` 和 `agent_start_task`，优先传 `provider` 与 `task_intensity`。插件根据目标 Provider 的档位分别补齐 `model` 与 `reasoning_effort`，显式传入的字段只覆盖对应字段。将 `reasoning_effort` 设为空字符串可跟随所选 Provider 的运行时默认值。省略 `task_intensity` 时，只转发显式提供的模型和 effort。

| 强度 | 适用任务 | Codex 出厂模型与 effort | Claude Code 出厂模型与 effort |
| --- | --- | --- | --- |
| `high` | 复杂架构、跨模块重构、疑难排查和高风险变更 | `gpt-6.2-astra` / `high` | `opus` / `high` |
| `medium` | 常规实现、测试和代码评审 | `gpt-6.2-sol` / `medium` | `sonnet` / `medium` |
| `low` | 简单问答、轻量分析和机械修改 | `gpt-6-luna` / `low` | `haiku` / `low` |

在 Monitor 的「模型配置」视图可单独保存任一 Provider 或恢复其出厂值。用对应 Provider 的 `agent_list_models` 读取 `task_intensity_models`。如果本地 CLI 所选模型不支持 effort，将对应档位设为「跟随默认」。汇报采用 Provider 返回的实际模型和 effort。

## 并行写入、长周期执行与交付

- 编码、重构与任何可能超过 1 分钟的任务一律使用异步 `agent_start_task`（避免同步 `agent_run_task` 撞上 MCP 宿主调用超时）。默认**无硬超时与无空闲超时**，支持长周期任务持续运行；除非用户明确要求，切勿传入 `hard_timeout_ms` 或 `idle_timeout_ms`。
- 通过 `agent_task_status` 动态查看 `phase`、`progress_note`（含实时日志输出）、`steps` 与 `idle_ms` 判断进度：只要 Provider 仍在正常输出或执行，就继续等待，不要硬切断。
- 同一工作区没有隔离时，严禁并发写入。并行开发不同模块时，对每个 `agent_start_task` 显式设置 `isolate_worktree: true`，并指定各自的 Provider、工作目录和模块边界。
- 保留返回的 `job_id`，用 `agent_task_status` 读取最终结果。继续同一条隔离会话时，同时提供实际的 `thread_id` 与 `worktree_id`。
- 先用 `agent_manage_worktrees(action: "diff")` 审查补丁与新增文件。确认合回符合用户授权后才用 `action: "apply"`。预检冲突时保留工作树，报告冲突并协商下一步。仅在用户授权丢弃改动时，用 `action: "cleanup"` 清理尚未合回的工作树。
- 每次委派给出实际的 `provider`、`model`、`thread_id` 与 `changed_files`，隔离任务也报告 `worktree_id`。字段未返回时说明缺失，切勿用默认值或推测代替。
