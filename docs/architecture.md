# AGY Leader architecture

AGY Leader translates Antigravity MCP requests into turns on registered local CLIs. The MCP contract, provider implementations, and monitoring UI live in one repository and ship in the same plugin.

| Layer | Source | Responsibility |
| --- | --- | --- |
| Transport | [`src/index.ts`](../src/index.ts), [`src/mcp/server.ts`](../src/mcp/server.ts) | Start the stdio server, register tools, validate calls, and return structured results. |
| Scheduling | [`src/core/job-manager.ts`](../src/core/job-manager.ts) | Manage synchronous turns and background jobs, coordinate abort signals, and serialize writes within a checkout. |
| Provider strategy | [`src/core/provider.ts`](../src/core/provider.ts), [`src/core/registry.ts`](../src/core/registry.ts), [`src/providers/`](../src/providers/) | Resolve providers by ID and translate their CLI protocols to a shared contract. |
| Git | [`src/core/worktree.ts`](../src/core/worktree.ts), [`src/core/git-audit.ts`](../src/core/git-audit.ts) | Lease isolated worktrees, measure changes, review patches, and apply or clean up checkouts. |
| Observability | [`src/core/telemetry-hook.ts`](../src/core/telemetry-hook.ts), [`src/core/trace-store.ts`](../src/core/trace-store.ts), [`ui/src/`](../ui/src/) | Publish lifecycle events, persist bounded local history, and serve MCP App views. |
| Acceleration | [`src/core/accelerator.ts`](../src/core/accelerator.ts), [`crates/accel-wasm/`](../crates/accel-wasm/) | Fingerprint file content, truncate valid UTF-8 prefixes, and parse NDJSON via optional Rust WASM or the TypeScript fallback. |

The server publishes nine core tools, two app launch tools, and three app-only helpers. MCP cancellation propagates to synchronous turns. An accepted background job has its own lifecycle and can be cancelled with `agent_cancel_task`. A status poll can report cancellation before the CLI has exited and the final audit is available.

## Provider behavior

- **Codex** (`codex`) uses a persistent App Server subprocess. A single stdout reader routes JSON-RPC responses by request ID and notifications by thread ID. Turns in one session run sequentially. Activity resets the idle timer and a separate hard limit bounds total runtime. Cancellation sends an interrupt. Lost or uncertain connections fail the turn. [Codex App Server protocol](https://developers.openai.com/codex/app-server/)
- **Claude Code** (`claude-code`) starts one `claude -p --output-format stream-json --verbose` subprocess per turn and sends the prompt on stdin. Session IDs enable `--resume`. Read-only turns permit Read, Grep, and Glob. The write profile also permits Edit, Write, and NotebookEdit. The bridge supplies a restricted tool policy and an empty MCP configuration. User or administrator policies may still apply. Health checks inspect version and authentication status. The model list exposes CLI aliases and configuration, and thread operations list only sessions observed by this provider instance. [Claude CLI reference](https://code.claude.com/docs/en/cli-reference) · [Programmatic execution](https://code.claude.com/docs/en/headless)

### Claude authentication and isolation

Claude Code supports a stored `claude auth login`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` (optionally with `ANTHROPIC_BASE_URL` for a gateway), user-level `apiKeyHelper`, and third-party cloud authentication. The bridge reports only the CLI's known `authMethod` values (`claude.ai`, `oauth_token`, `api_key`, `api_key_helper`, `third_party`, `none`), without account email or raw diagnostic output. A health check confirms local authentication configuration, not successful upstream access or billing. [Official authentication reference](https://code.claude.com/docs/en/authentication)

Each health check, model listing, and turn rereads exactly `$CLAUDE_CONFIG_DIR/settings.json`, defaulting to `~/.claude/settings.json` under the supplied `HOME` or `USERPROFILE`. Only regular files up to 2 MiB are accepted; unreadable or invalid files are ignored. Relative configuration paths are rejected so changing to a task's `cwd` cannot redirect credential discovery. The bridge never searches a task's `.claude/settings.json` or `.claude/settings.local.json`.

The imported `env` keys must be nonblank strings in this allowlist:

| Purpose | Keys |
| --- | --- |
| Authentication and endpoints | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, `ANTHROPIC_FOUNDRY_API_KEY`, `ANTHROPIC_FOUNDRY_BASE_URL`, `ANTHROPIC_FOUNDRY_RESOURCE` |
| Models and effort | `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL`, `CLAUDE_CODE_EFFORT_LEVEL` |
| Cloud routing | `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, `ANTHROPIC_VERTEX_PROJECT_ID`, `CLOUD_ML_REGION`, `AWS_REGION`, `AWS_PROFILE`, `AWS_BEARER_TOKEN_BEDROCK` |

Other credentials needed by the official cloud SDKs, such as AWS session/access credentials or Google application credentials, must already be available through the MCP process environment or the SDK's standard credential chain. They are not imported from `settings.env`. Existing process environment variables remain available to child processes; settings cannot replace `PATH`, `NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_*`, permissions, hooks, or MCP servers.

Nonblank process values win for each imported key. The default model resolves process `ANTHROPIC_MODEL` / `ANTHROPIC_DEFAULT_MODEL`, then those user `env` keys, then top-level `model`. Effort resolves process `CLAUDE_CODE_EFFORT_LEVEL`, then the user `env` key, then top-level `effortLevel`. These defaults are passed in child `env` to keep execution and model listings consistent under `--restricted`. Explicit turn model/effort selections take precedence for that turn. Claude's own precedence still decides between different credential types and cloud routes.

Health probes and turns use the merged environment with `--restricted --safe-mode`. The existing tool, permission, and empty MCP restrictions remain in force. Credentials, tokens and headers go only through `Bun.spawn`'s `env`, never argv. If neither `ANTHROPIC_API_KEY` nor `ANTHROPIC_AUTH_TOKEN` is configured, a nonblank user `apiKeyHelper` is passed alone in a temporary settings file (`0600`, inside a private temporary directory); argv contains only its path. The file is removed after subprocess exit, including failure and cancellation. The bridge does not execute helpers itself; use an absolute helper executable path as Claude runs the helper from the task's working directory. [CLI flags](https://code.claude.com/docs/en/cli-reference) · [apiKeyHelper reference](https://code.claude.com/docs/en/settings-reference#apikeyhelper)

API-error assistant frames are treated as private diagnostics, including their text and model metadata. The bridge retains only known error codes and terminal reasons, provides login/API-key/settings guidance for authentication failures, and discards failed result text, raw auth output and subprocess stderr. Spawn failures use fixed messages to avoid echoing private arguments. Normal successful model replies continue to stream as model content.

## Add a provider

1. Create `src/providers/<provider-id>/index.ts` with a class that implements [`AgentProvider`](../src/core/provider.ts). Keep CLI discovery, process ownership, protocol translation, and authentication inside the provider.
2. Give it a unique `id`, declare actual capabilities, and translate CLI output to `UnifiedEvent` and `TurnResult`. Emit a `session` event as soon as the thread and turn IDs are available. Observe `TurnRequest.signal` while queued or executing, support cleanup through `dispose()`, and implement `interrupt()` consistently with the declared capabilities.
3. Register the provider in `createDefaultRegistry()` in [`src/index.ts`](../src/index.ts). Call an existing tool with `provider: "<provider-id>"`, or set `DEFAULT_AGENT_PROVIDER`. The same MCP tools, scheduler, and audit path serve each provider.
4. Add a deterministic subprocess fixture to test protocol translation, session routing, cancellation before and after session IDs arrive, error handling, and shutdown. Run `bun run typecheck` and `bun test`.

## Worktree lifecycle

| Stage | Behavior |
| --- | --- |
| Create or reuse | A task with `isolate_worktree: true` creates a detached checkout at the source repository's resolved HEAD. A supplied `worktree_id` selects a reusable checkout associated with the same repository. The bridge maps the original `cwd` subdirectory into the checkout. |
| Lease and execute | A persistent index tracks managed IDs across restarts. An active task holds a lease. The CLI and Git audit operate on that checkout. Writes serialize within a checkout and can overlap across distinct worktrees. |
| Review | `agent_manage_worktrees` with `action: "diff"` compares the current checkout against its base commit, including committed changes and non-ignored additions. Set `max_diff_bytes` to control the preview. Divergent staged and working content appears separately through `staged_diff` and `staged_divergence`. |
| Apply | `action: "apply"` builds the full patch, rejects overlap with existing destination changes, and runs `git apply --check` before writing. It updates the original working files and preserves the destination index. Reconcile divergent staged and working versions first. Integrate Git submodule changes manually. |
| Clean up | `keep_on_changes` preserves pending work and removes clean checkouts. `keep` preserves the checkout. `always` allows changes to be discarded after the task. Apply cleans up by default. Use `cleanup_after_apply: false` to keep the checkout for inspection. Explicit `cleanup` discards remaining files in the selected, idle worktree. |

The original and isolated checkouts have separate working files and indexes. They share Git objects and repository metadata. A worktree may need its own ignored build files and installed dependencies. Each provider continues to enforce its tool permissions.

An apply cancelled before the mutating Git command starts leaves the patch in its worktree. Once that command starts, it completes as one operation. Coordinate independent editors while applying. Stale lease recovery checks the owner PID. After a host crash, check for surviving CLI subprocesses before cleaning a checkout. Git's `worktree prune` can also clear stale registrations in the same repository.

The turn's `git_audit` reports changes observed within its execution window. It fingerprints dirty files up to 2 MiB and uses file metadata above that threshold. Concurrent writers can affect attribution. A worktree's base-commit diff covers a wider interval than this per-turn audit.

## Local data and configuration

Set overrides in the MCP server's environment. A nonblank current variable takes precedence over its legacy alias. Without either variable, the bridge uses the default. Prior installations' local data can be selected explicitly with a path override.

| Data | Current variable | Legacy fallback | Default |
| --- | --- | --- | --- |
| Trace JSONL | `AGY_LEADER_TRACE_FILE` | `AGENT_MCP_TRACE_FILE` | `~/.gemini/config/agy-leader-traces.jsonl` |
| Worktrees and index | `AGY_LEADER_WORKTREE_DIR` | `AGENT_MCP_WORKTREE_DIR` | `~/.gemini/cache/agy-leader-worktrees` |

The trace store groups Project → provider/session → turn, using the original project for isolated jobs. Its four stages measure dispatch as seen by the MCP server, preparation, CLI execution, and audit and return processing. It persists up to 2,000 completed turn summaries with cross-process writer locking, atomic rotation, and recovery from malformed lines. Trace records include short prompt previews, paths, steps, and selected Git statistics. Token usage, quota data, and full model replies stay outside the trace store. A storage failure is logged and recent unsaved turns remain available from bounded memory.

## MCP Apps and packaging

| Tool | Antigravity placement | Resource |
| --- | --- | --- |
| `agent_open_status` | Conversation side pane (`aux_pane`) | `ui://agy-leader/sidebar.html` |
| `agent_open_monitor` | Global Plugins list (`global`) | `ui://agy-leader/dashboard.html` |

The UI polls the app-only trace helper, supports filters and pagination, and pauses polling when hidden. Clearing history preserves active traces. Both HTML resources embed their script and styles, use host theme variables, and run without a separate HTTP service. The [MCP Apps SDK](https://github.com/modelcontextprotocol/ext-apps) and [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) use compatible 1.x versions.

The plugin root contains the [manifest](../plugin.json), [MCP template](../mcp_config.json), [always-on rule](../rules/AGENTS.md), and [skill](../skills/agy-leader/SKILL.md). The source template uses `${PLUGIN_ROOT}` in its entry-point argument. The installer materializes absolute paths to Bun and the installed server, builds both HTML resources, and reports legacy configuration it finds. Refreshing an owned `--symlink` install preserves an existing plain `mcpServers["agy-leader"].env` object; the installed MCP configuration is atomically written with mode `0600`. Invalid installed JSON aborts refresh without printing or replacing its contents. Use `--config-dir` to exercise installation against an isolated configuration root. [Antigravity plugin path variables](https://antigravity.google/docs/build-plugins#plugin-path-variables)

## Build and diagnose

Run `bun install`, `bun run build:ui`, `bun run typecheck`, and `bun test` from the repository root. Run `cargo test --locked --manifest-path crates/accel-wasm/Cargo.toml` to verify the Rust crate on the host target. With Cargo and `wasm-pack` available, use `bun run build:wasm` to generate bindings and the WASM module in `src/wasm/`. A missing or unusable module triggers the TypeScript fallback and a stderr warning.

Use `bun run doctor` when a provider or panel is unavailable. Check each provider's `healthy` and `message` fields, and confirm both UI assets were built. Rebuild if they are missing, then check registration with `agy plugin validate --strict .`. Native panel placement and authentication depend on the local host. The mock subprocess tests exercise tool registration and behavior without a logged-in provider.
