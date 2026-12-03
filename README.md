# AGY Leader

AGY Leader connects Antigravity to the official local Codex and Claude Code CLIs. Run tasks in parallel in separate Git worktrees, review their patches, and apply approved changes to the original checkout. The plugin includes an MCP server, a live trace pane, a session dashboard, and the `/agy-leader` skill.

```mermaid
flowchart LR
    AGY["Antigravity"] -->|MCP over stdio| Server["AGY Leader MCP server"]
    Server --> Jobs["Task scheduler"]
    Jobs --> Registry["Provider registry"]
    Registry --> Codex["Codex CLI"]
    Registry --> Claude["Claude Code CLI"]
    Jobs --> Worktree["Git worktree and audit"]
    Jobs --> Traces["Local trace store"]
    Traces --> Apps["Trace pane and Monitor dashboard"]
```

## Quick start

Use Bun 1.4.5 or later, Git, and at least one authenticated provider CLI. Claude Code requires version 2.1.259 or later. The `agy` CLI is needed for the Antigravity validation and enable commands below.

From the repository root, install dependencies, build the MCP Apps, and check the local runtime.

```sh
bun install
bun run build
bun run doctor
```

Doctor reports the binary, authentication, and readiness of each provider, along with the UI build and optional WASM accelerator. For a provider installed outside your normal search paths, set `CODEX_BIN` or `CLAUDE_BIN` in the MCP process environment. A provider can be unavailable while the other remains ready.

Use `bun run start` to launch the stdio server from the checkout. In a different MCP host, point Bun at the absolute path to `src/index.ts` under your checkout.

Claude Code also works without `claude auth login`: supply `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` in the MCP server's `env`. For a custom gateway, also set `ANTHROPIC_BASE_URL`. GUI hosts may not inherit your shell profile; you can instead use your user-level `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`):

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

The bridge rereads that file for each health check, model listing, and turn. Nonblank MCP process values take precedence over the same user `env` keys. Model defaults also fall back to top-level `model` and `effortLevel`. Turns retain `--restricted --safe-mode`; only an explicit authentication, endpoint, model, and cloud-routing environment allowlist crosses that boundary. Project/local settings, hooks, permissions, and executable environment overrides such as `PATH` and `NODE_OPTIONS` are never imported from this file. Use absolute paths for `CLAUDE_CONFIG_DIR`, `HOME`, and `USERPROFILE` overrides. See [Claude authentication and isolation](docs/architecture.md#claude-authentication-and-isolation) for cloud credentials and `apiKeyHelper` behavior. [Official Claude Code environment reference](https://code.claude.com/docs/en/env-vars)

## Install the Antigravity plugin

Run the installer and enable the plugin from the repository root.

```sh
bun run install:plugin --symlink && agy plugin enable agy-leader
```

The installer builds the UI and prepares dependencies. In `--symlink` mode it creates `~/.gemini/config/plugins/agy-leader` with links to the checkout's components and a separate absolute-path MCP configuration. The checkout's portable template stays unchanged. Omit `--symlink` to install a standalone copy. A repeated development install can refresh the installer-owned links to the same checkout and preserves a user-configured `mcpServers["agy-leader"].env` object in the installed `mcp_config.json`; an existing copy or installation from another checkout requires manual review before replacement.

In Antigravity, open **Customizations → Installed** to verify **AGY Leader** is enabled. Open **AGY Leader · Monitor** from the global Plugins list and **AGY Leader · Trace** from the conversation side pane. The installer reports legacy plugin or server entries. If you are replacing an earlier installation, disable the older entry in Antigravity after verifying the new one. [Antigravity plugin documentation](https://antigravity.google/docs/build-plugins)

## Run a task

1. Check `agent_list_providers` and choose a ready provider. For a read-only question use `agent_ask`. For a background edit, call `agent_start_task` with an absolute `cwd`, a `prompt`, and a `provider` such as `codex` or `claude-code`.
2. To run independent edits in the same repository concurrently, pass `isolate_worktree: true` for each task. Each worktree starts at committed HEAD, so uncommitted changes in the original checkout need to be supplied separately if the task depends on them.
3. Poll `agent_task_status` with the returned `job_id`. Review the patch with `agent_manage_worktrees` and `action: "diff"`. After review, use `action: "apply"` with the same `worktree_id`. Git checks for conflicts before applying the patch and leaves it unstaged.

The dashboards follow the execution timeline without running model turns themselves. Read the [AGY Leader skill](skills/agy-leader/SKILL.md) for resuming sessions, cleanup policies, and cancellation.

## Develop and extend

Add an implementation of `AgentProvider`, register it in `src/index.ts`, and exercise the adapter with a local mocked CLI subprocess. The scheduler and MCP tools dispatch through the registry by provider ID. See the [provider extension guide and architecture](docs/architecture.md#add-a-provider) for the contract and lifecycle.

```sh
bun run build:ui
bun run typecheck
bun test
cargo test --locked --manifest-path crates/accel-wasm/Cargo.toml
cargo clippy --locked --manifest-path crates/accel-wasm/Cargo.toml --all-targets -- -D warnings
agy plugin validate --strict .
```

The GitHub Actions workflow runs the UI build, TypeScript check, Bun tests, and Rust checks. Provider tests use local mocks. For storage settings, the optional WASM build, and Git behavior, see [Architecture](docs/architecture.md).

Released under the [MIT License](LICENSE).
