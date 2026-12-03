---
name: agy-leader
description: Route Antigravity coding and review tasks to Codex or Claude Code, manage isolated worktree patches, and inspect local execution traces.
---

# AGY Leader

使用 `agent_list_providers` 确认连接，按需用 `agent_list_models` 查询模型。任务请显式传 `provider: "codex"` 或 `provider: "claude-code"`。未指定时采用 `DEFAULT_AGENT_PROVIDER`，默认是 Codex。每次汇报实际 Provider、模型、线程 ID 与文件改动，保留隔离任务的 worktree ID。

## 按任务选择 Provider

- 1–2 个文件的微调、浏览器或调试器操作由 Antigravity 自己做。多文件实现、重构和需要命令行测试的任务优先使用 Codex。
- 用 Claude Code 处理独立分析、交叉评审或边界明确的文件编辑。Claude Code 的写入工具限于文件编辑，Shell 和 MCP 工具不开放。
- 用 `agent_ask` 发起只读问题或评审。指定绝对 `cwd` 可读取项目上下文。已有会话用返回的 `thread_id` 续接，且沿用原 Provider。

## 按任务强度选择模型

委派给 `agent_ask`、`agent_run_task` 或 `agent_start_task` 时，按任务复杂度传 `task_intensity`。插件从目标 Provider 的配置补齐 `model` 和 `reasoning_effort`。两者均可独立显式覆盖，其中空字符串 effort 表示跟随 Provider 的运行时默认值。

| 强度 | 适用任务 | Codex 出厂模型与 effort | Claude Code 出厂模型与 effort |
| --- | --- | --- | --- |
| `high` | 复杂架构设计、跨模块重构、疑难问题和高风险变更 | `gpt-6.2-astra` / `high` | `opus` / `high` |
| `medium` | 常规功能实现、测试和代码评审 | `gpt-6.2-sol` / `medium` | `sonnet` / `medium` |
| `low` | 简单问答、文档整理、轻量分析和机械修改 | `gpt-6-luna` / `low` | `haiku` / `low` |

用户可在 Monitor 的「模型配置」中按 Provider 保存或恢复三档配置，AGY 可从对应 Provider 的 `agent_list_models` 返回的 `task_intensity_models` 查看生效值。例如，请求常规评审时传 `{"provider":"codex","task_intensity":"medium","prompt":"审查这个模块的变更"}` 并附上项目的绝对 `cwd`。模型支持的 effort 取决于本地 CLI 和账号配置。当所选模型不支持 effort 时，可将对应档位设为「跟随默认」。

映射保存在 `~/.gemini/config/agy-leader-model-config.json`，可通过 MCP Server 环境变量 `AGY_LEADER_MODEL_CONFIG_FILE` 指定路径。旧版的三档模型读取时归入 Codex，推理强度沿用 CLI 默认值。

## 并行 worktree 流程

1. 用 `agent_run_task` 同步执行，或用 `agent_start_task` 后台执行。写入任务默认使用 `workspace-write`。同一仓库并发开发时，每个任务都传 `isolate_worktree: true`，并分配各自的模块。两条任务可以同时启动。
2. 检查最终结果里的 `worktree`、`git_audit` 和执行身份。后台任务用 `job_id` 跟踪 `agent_task_status`，必要时用 `agent_cancel_task`。取消后等待任务结束和审计返回，随后再操作 worktree。
3. 用 `agent_manage_worktrees` 的 `list` 找到被保留的 checkout，用 `diff` 和 `worktree_id` 审查原始基线至当前内容的变更，包括非忽略的新文件。超长 diff 会截断，审查完整修改时可在该 worktree 中读文件。
4. 返工时重用原任务的 `provider`、`thread_id` 与 `worktree_id`，并保持原仓库 `cwd` 和 `isolate_worktree: true`。只读交叉评审可将隔离目录作为 `agent_ask` 的 cwd。
5. 审查通过且获得合回授权时，通过 `apply` 和该 `worktree_id` 预检并应用完整补丁。默认合回后清理，若须保留工作树传 `cleanup_after_apply: false`。预检冲突时保留工作树，报告冲突。显式放弃改动时用 `cleanup`，传 `worktree_id` 清理单个，或在授权丢弃全部托管工作树时传 `all: true`。

隔离依赖有有效 HEAD 的 Git 工作树。源 `cwd` 位于仓库子目录时，CLI 使用隔离副本中对应的路径；该路径须存在于基线或保留的副本。任务从提交过的文件开始。合回是补丁应用，仍需在原工作区做集成验证。默认 `worktree_cleanup: "keep_on_changes"` 保留有改动的 worktree，无改动则自动清理。需要保留供审查时用 `"keep"`。仅在明确可丢弃输出时选择 `"always"`。

## 查看追踪

`agent_open_status` 打开实时侧栏，可切换同时运行的隔离链路。`agent_open_monitor` 打开 Monitor 概览，左侧按 Project 展开 Session，右侧显示各轮四阶段记录、执行步骤和 Git 结果。可按归档状态、Provider 和运行状态筛选，也可归档或恢复 Project 与 Session。

追踪只记录通过本 MCP 发起的任务。历史默认保存在 `~/.gemini/config/agy-leader-traces.jsonl`，可用 `AGY_LEADER_TRACE_FILE` 覆盖。隔离目录默认使用 `~/.gemini/cache/agy-leader-worktrees`，可用 `AGY_LEADER_WORKTREE_DIR` 覆盖。若新变量未设置，仍兼容旧环境变量。面板通过 App-only 工具轮询，记录限于提示预览、路径、步骤和变更统计。

需要排查连接、维护构建、了解权限或扩展 Provider 时，阅读 [架构和维护指南](../../docs/architecture.md)。
