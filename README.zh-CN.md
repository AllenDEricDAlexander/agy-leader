# AGY Leader

<p align="center">
  <img src="assets/banner.png" alt="AGY Leader" width="100%">
</p>

[English](README.md) | 简体中文

面向 Antigravity 的插件与模型上下文协议（MCP）服务器，支持在隔离的 Git worktree 中将编码与评审任务并行路由至本地 Codex 与 Claude Code CLI。

AGY Leader 让 **Antigravity 中的 Gemini 担任你的参谋长和指挥官**——发挥其理解人类意图与全局规划的优势，将模糊需求拆解为精准的工程指令，通过 stdio MCP 调度本地已认证的 `codex` 和 `claude` 命令行智能体冲锋陷阵，并在验收后用人话向你汇报结果。面对并发开发或交叉评审场景，它不会让多个智能体直接同时修改同一个工作目录，而是为并行任务分配独立的 Git worktree、记录每轮调用的审计信息，并支持在合回主工作区前检查 diff 与冲突。

插件同时内置两个 MCP App 界面——**AGY Leader · Monitor**（全局监控面板）与 **AGY Leader · Trace**（对话侧边追踪面板），方便在 Antigravity 内直接查看活跃任务、Project/Session 历史、四阶段耗时与改动文件。

## 核心特性

- **多 Provider 统一路由**：通过一致的 MCP 工具集（`agent_ask`、`agent_run_task`、`agent_start_task`）调度本地 Codex CLI 与 Claude Code CLI。
- **隔离的并行 Git worktree**：通过 `isolate_worktree: true` 安全并行执行多模块修改，支持先 `diff` 审查、预检冲突后再 `apply` 或 `cleanup`。
- **内置可观测性**：在 **AGY Leader · Monitor** 与 **AGY Leader · Trace** 中实时查看任务状态、Project/Session 归组、成功率与四阶段调用链路耗时。
- **受控的 Claude Code 隔离认证**：同时支持 `claude auth login`、环境变量 `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` 与自定义网关 `ANTHROPIC_BASE_URL`，且始终以 `--restricted --safe-mode` 运行。
- **可选 Rust/WASM 加速**：通过 `crates/accel-wasm` 加速文件指纹、UTF-8 截断与 NDJSON 解析，缺少 WASM 产物时自动回退至 TypeScript 实现。

### 界面预览

| 在 Antigravity 中委派任务 | AGY Leader · Monitor 全局监控面板 |
| --- | --- |
| ![委派任务给 Codex](assets/task-delegation.png) | ![AGY Leader Monitor 监控面板](assets/monitor-dashboard.png) |

## 项目状态

> [!NOTE]
> 当前版本：`0.3.0`（见 [plugin.json](plugin.json) 与 [package.json](package.json)）。项目处于持续迭代阶段，已可用于 Antigravity + Codex CLI / Claude Code CLI 的日常本地开发与评审工作流。

## 目录

- [快速开始](#快速开始)
- [环境要求](#环境要求)
- [安装与配置](#安装与配置)
- [使用方法](#使用方法)
- [架构与项目结构](#架构与项目结构)
- [测试与开发](#测试与开发)
- [常见问题](#常见问题)
- [许可证](#许可证)

## 快速开始

### 1. 安装依赖、构建 UI 并运行环境诊断

在仓库根目录执行：

```sh
bun install
bun run build
bun run doctor
```

`bun run doctor` 会检查 UI 构建产物、可选 WASM 模块以及各 Provider 的二进制路径和认证状态。确认至少有一个 Provider 返回 `healthy: true` 且 UI 资产已构建完成。

### 2. 安装并启用 Antigravity 插件

```sh
bun run install:plugin --symlink && agy plugin enable agy-leader
```

### 3. 在 Antigravity 中验证

打开 Antigravity 的 **Customizations → Installed**，确认 **AGY Leader** 已启用。随后可在左侧全局 **Plugins** 列表中打开 **AGY Leader · Monitor**，或在对话侧边栏中打开 **AGY Leader · Trace**。

## 环境要求

| 依赖 | 最低版本 | 推荐版本 | 说明 |
| --- | --- | --- | --- |
| Bun | `1.4.5` | 最新 `1.4.x` | 运行时、包管理器与测试工具 |
| Git | `2.30+` | 最新版 | 用于隔离 worktree 管理与补丁审计 |
| Codex CLI | 已登录认证 | 最新版 | 仅使用 Claude Code 时可选 |
| Claude Code CLI | `2.1.259` | 最新版 | 仅使用 Codex 时可选 |
| Antigravity CLI (`agy`) | 已安装 | 最新版 | 用于 `agy plugin enable` 与严格校验 |
| Rust + `wasm-pack` | `1.100.0` (CI) | 最新版 | 可选；未安装时自动使用 TypeScript 回退实现 |

## 安装与配置

### Antigravity 插件安装方式

- **开发软链模式**（`bun run install:plugin --symlink`）：在 `~/.gemini/config/plugins/agy-leader` 创建指向当前仓库的软链接，并生成包含绝对路径的 `mcp_config.json`（权限 `0600`）。重复执行可刷新软链，并保留已有的 `mcpServers["agy-leader"].env` 配置。
- **独立拷贝模式**（`bun run install:plugin`）：将插件文件完整复制到 `~/.gemini/config/plugins/agy-leader`。
- **自定义配置目录**：可通过 `--config-dir <path>` 指定隔离的 Antigravity 配置目录。

### 独立运行 MCP 服务器

如需从当前仓库直接启动 stdio MCP 服务器（或在其它 MCP 宿主中通过绝对路径指向 `src/index.ts`）：

```sh
bun run start
```

### 环境变量

可在 MCP 服务器的 `env` 中配置（例如 `~/.gemini/config/plugins/agy-leader/mcp_config.json`）：

| 变量名 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `CODEX_BIN` | 否 | `PATH` 中的 `codex` | 显式指定 Codex CLI 可执行文件路径 |
| `CLAUDE_BIN` | 否 | `PATH` 中的 `claude` | 显式指定 Claude Code CLI 可执行文件路径 |
| `DEFAULT_AGENT_PROVIDER` | 否 | 首个就绪的 Provider | 默认 Provider ID（`codex` 或 `claude-code`） |
| `AGY_LEADER_TRACE_FILE` | 否 | `~/.gemini/config/agy-leader-traces.jsonl` | 本地调用追踪历史 JSONL 路径（兼容旧变量 `AGENT_MCP_TRACE_FILE`） |
| `AGY_LEADER_WORKTREE_DIR` | 否 | `~/.gemini/cache/agy-leader-worktrees` | 托管 Git worktree 与索引目录（兼容旧变量 `AGENT_MCP_WORKTREE_DIR`） |

### Claude Code 认证与自定义网关

除 `claude auth login` 外，也可以在 MCP 服务器的 `env` 或用户级 `~/.claude/settings.json`（或 `$CLAUDE_CONFIG_DIR/settings.json`）中配置 `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` 及自定义网关 `ANTHROPIC_BASE_URL`：

```json
{
  "env": {
    "ANTHROPIC_AUTH_TOKEN": "<your-gateway-token>",
    "ANTHROPIC_BASE_URL": "https://gateway.example.com",
    "ANTHROPIC_MODEL": "sonnet",
    "CLAUDE_CODE_EFFORT_LEVEL": "high"
  }
}
```

MCP 进程 `env` 中的非空配置优先于 `~/.claude/settings.json`。所有调用始终保留 `--restricted --safe-mode` 限制，不会从用户配置中导入项目级 `.claude/settings.json`、hooks、权限或 `PATH`/`NODE_OPTIONS` 等可执行环境变量。完整白名单与 `apiKeyHelper` 行为参见 [Claude 认证与隔离说明](docs/architecture.md#claude-authentication-and-isolation)。

## 使用方法

### 典型工作流

1. **检查可用 Provider 与模型**：先调用 `agent_list_providers` 确认健康状态，再按需调用 `agent_list_models` 查看可用模型。
2. **发起只读分析或隔离写任务**：
   - 只读问答或代码评审：调用 `agent_ask`。
   - 后台修改或并行开发：调用 `agent_start_task`，传入绝对路径 `cwd`、`prompt`、`provider`（`codex` 或 `claude-code`）以及 `isolate_worktree: true`。
3. **追踪进度、审查补丁并合回**：
   - 使用返回的 `job_id` 轮询 `agent_task_status`。
   - 使用 `agent_manage_worktrees`（`action: "diff"`）审查改动。
   - 确认无误后使用 `action: "apply"` 合回原工作区，或使用 `action: "cleanup"` 清理未合回的工作树。

关于会话恢复、路由矩阵与清理策略，请参考 [skills/agy-leader/SKILL.md](skills/agy-leader/SKILL.md) 与 [rules/AGENTS.md](rules/AGENTS.md)。

### MCP 工具一览

| 工具名称 | 用途 |
| --- | --- |
| `agent_list_providers` | 列出已注册 Provider 及其健康/就绪状态 |
| `agent_list_models` | 查询指定 Provider 支持的模型列表 |
| `agent_ask` | 发起同步只读问答或评审 |
| `agent_run_task` | 执行同步任务 |
| `agent_start_task` | 启动后台异步任务（支持 `isolate_worktree: true`） |
| `agent_task_status` | 根据 `job_id` 查询任务状态、输出与审计信息 |
| `agent_cancel_task` | 取消排队中或运行中的后台任务 |
| `agent_manage_threads` | 列出或管理 Provider 会话线程 |
| `agent_manage_worktrees` | 执行隔离 worktree 的 `diff`、`apply` 与 `cleanup` |
| `agent_open_status` | 在对话侧边栏打开 **AGY Leader · Trace** |
| `agent_open_monitor` | 在全局 Plugins 视图打开 **AGY Leader · Monitor** |

## 架构与项目结构

```mermaid
flowchart LR
    AGY["Antigravity"] -->|MCP over stdio| Server["AGY Leader MCP server"]
    Server --> Jobs["任务调度器"]
    Jobs --> Registry["Provider 注册表"]
    Registry --> Codex["Codex CLI"]
    Registry --> Claude["Claude Code CLI"]
    Jobs --> Worktree["Git worktree 与审计"]
    Jobs --> Traces["本地 Trace 存储"]
    Traces --> Apps["Trace 侧边栏与 Monitor 面板"]
```

```text
.
├── src/
│   ├── index.ts          # stdio MCP 入口、--doctor 诊断与默认注册表
│   ├── mcp/              # MCP 工具注册与参数校验
│   ├── core/             # 任务调度、worktree 生命周期、Git 审计、Trace 存储与加速器
│   └── providers/        # Codex 与 Claude Code CLI 适配器
├── ui/                   # MCP App 源码与构建后的单文件 HTML 资源
├── crates/accel-wasm/    # 可选 Rust/WASM 加速模块
├── skills/agy-leader/    # /agy-leader 技能说明
├── rules/                # 默认路由规则（AGENTS.md）
├── scripts/              # UI/WASM 构建脚本与插件安装脚本
├── docs/                 # 架构、worktree 生命周期与认证隔离详细文档
├── assets/               # 插件 Logo 与文档截图
└── tests/                # 单元测试与本地 Mock 子进程集成测试
```

更多协议细节、worktree 生命周期与扩展新 Provider 的方法，参见 [docs/architecture.md](docs/architecture.md)。

## 测试与开发

在仓库根目录运行完整校验流程：

```sh
bun run build:ui
bun run typecheck
bun test
cargo fmt --check --manifest-path crates/accel-wasm/Cargo.toml
cargo test --locked --manifest-path crates/accel-wasm/Cargo.toml
cargo clippy --locked --manifest-path crates/accel-wasm/Cargo.toml --all-targets -- -D warnings
agy plugin validate --strict .
```

Provider 测试基于本地 Mock 子进程运行，无需真实登录凭证。

## 常见问题

- **Provider 显示不可用**：运行 `bun run doctor` 查看 `healthy` 与 `message` 字段。若 CLI 安装在非标准 `PATH`（GUI 宿主常见情况），请在已安装的 `mcp_config.json` 中配置 `CODEX_BIN` 或 `CLAUDE_BIN`。
- **Monitor 或 Trace 面板无法打开**：执行 `bun run build:ui` 重新构建前端资源，并用 `bun run doctor` 确认构建状态。
- **存在旧版插件或重复配置**：执行 `bun run install:plugin` 时会自动提示检测到的历史配置；在 Antigravity 的 **Customizations → Installed** 中确认新插件正常后禁用旧条目即可。

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
