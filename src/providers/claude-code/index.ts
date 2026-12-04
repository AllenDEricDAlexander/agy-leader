import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { reasoningEffortOptions } from "../../core/model-config.ts";
import type { AgentProvider } from "../../core/provider.ts";
import type { ModelListResult, ProviderCapabilities, ProviderHealth, ThreadActionResult, ThreadInfo,
  TurnRequest, TurnResult, UnifiedEvent } from "../../core/types.ts";
import { claudeRuntimeConfig, discoverClaude, type ClaudeUserSettings } from "./discovery.ts";
import { ClaudeStream, nonempty, object } from "./stream.ts";

const DEFAULT_GRACE_MS = 600;
const MAX_LOCAL_SESSIONS = 2_000;
const MIN_CLAUDE_VERSION = "2.1.259";
const SESSION_UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const EFFORTS: readonly string[] = reasoningEffortOptions["claude-code"].filter(Boolean);
const KNOWN_AUTH_METHODS = new Set(["claude.ai", "oauth_token", "api_key", "api_key_helper", "third_party", "none"]);
const READ_TOOLS = "Read,Grep,Glob";
const EDIT_TOOLS = `${READ_TOOLS},Edit,Write,NotebookEdit`;
const DENIED_READ_TOOLS = "mcp__*,Edit,Write,NotebookEdit,MultiEdit,Bash,PowerShell,Agent,Task,ExitPlanMode";

export interface ClaudeCodeProviderOptions {
  binaryPath?: string;
  command?: string[];
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  stopGraceMs?: number;
}

class ClaudeStopError extends Error {
  constructor(readonly kind: "cancelled" | "idle" | "hard", ms?: number) {
    super(kind === "cancelled" ? "Claude Code turn cancelled." :
      `Claude Code turn exceeded its ${kind === "idle" ? "idle timeout" : "hard time limit"} (${ms} ms).`);
    this.name = kind === "cancelled" ? "AbortError" : "ClaudeCodeTurnTimeoutError";
  }
}

interface CliOperation {
  threadId: string;
  turnId: string;
  controller: AbortController;
  finished: Promise<void>;
}

function optionalPositiveMs(input: number | undefined): number | undefined {
  if (input === undefined) return undefined;
  if (!Number.isSafeInteger(input) || input < 1 || input > 2_147_483_647) throw new Error("Claude Code timeout must be a positive millisecond integer within the timer range.");
  return input;
}

function positiveMs(input: number | undefined, fallback: number): number {
  const ms = input ?? fallback;
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) throw new Error("Claude Code timeout must be a positive millisecond integer within the timer range.");
  return ms;
}

function cancellation(controller: AbortController): void {
  controller.abort(new ClaudeStopError("cancelled"));
}

function awaitSignal<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    pending.then((value) => { signal.removeEventListener("abort", abort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", abort); reject(error); });
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

function subprocessArgs(req: TurnRequest, threadId: string): string[] {
  const readonly = req.sandbox === "read-only";
  return ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--restricted", "--safe-mode", "--disable-slash-commands", "--no-chrome",
    "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--permission-prompts", "none",
    "--permission-mode", readonly ? "plan" : "acceptEdits", "--tools", readonly ? READ_TOOLS : EDIT_TOOLS,
    "--disallowedTools", readonly ? DENIED_READ_TOOLS : "mcp__*",
    req.thread_id ? "--resume" : "--session-id", threadId,
    ...(req.model ? ["--model", req.model] : []),
    ...(req.reasoning_effort ? ["--effort", req.reasoning_effort] : []),
  ];
}

export class ClaudeCodeProvider implements AgentProvider {
  readonly id = "claude-code";
  readonly displayName = "Claude Code";
  readonly capabilities: ProviderCapabilities = {
    supportsPersistentSession: true,
    supportsReasoningEffort: true,
    supportsInterrupt: true,
    supportsQuota: false,
    supportedSandboxes: ["read-only", "workspace-write"],
  };

  readonly #env: NodeJS.ProcessEnv;
  readonly #probeTimeoutMs: number;
  readonly #graceMs: number;
  readonly #operations = new Set<CliOperation>();
  readonly #active = new Map<string, CliOperation>();
  readonly #waiting = new Map<string, Set<() => void>>();
  readonly #sessions = new Map<string, ThreadInfo>();
  #command?: string[];
  #discovery?: Promise<string[]>;
  #resetting?: Promise<void>;
  #disposed = false;

  constructor(options: ClaudeCodeProviderOptions = {}) {
    const command = options.command ?? (options.binaryPath ? [options.binaryPath] : undefined);
    if (command && (!command.length || !command[0])) throw new Error("Claude Code command must contain an executable.");
    this.#command = command && [...command];
    this.#env = { ...(options.env ?? process.env) };
    this.#probeTimeoutMs = positiveMs(options.requestTimeoutMs, 4_000);
    this.#graceMs = positiveMs(options.stopGraceMs, DEFAULT_GRACE_MS);
  }

  async healthCheck(): Promise<ProviderHealth> {
    let command: string[] | undefined;
    try {
      command = await this.#findCommand();
      const config = await claudeRuntimeConfig(this.#env);
      const version = await this.#probe(command, ["--version"], config.env);
      const number = version.stdout.match(/\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/)?.[0];
      if (version.code !== 0 || !number) throw new Error("Claude Code --version did not report a version.");
      const [major = 0, minor = 0, patch = 0] = number.split(/[.+-]/).slice(0, 3).map(Number);
      if (major < 2 || (major === 2 && (minor < 1 || (minor === 1 && patch < 259)))) {
        return { healthy: false, binary_path: command[0], message: `Claude Code ${number} is installed. Update to ${MIN_CLAUDE_VERSION} or later for unattended permission controls.` };
      }
      const auth = await this.#withSettings(config, (settings) => this.#probe(command!,
        ["--restricted", "--safe-mode", ...settings, "auth", "status", "--json"], config.env));
      let status: Record<string, unknown> | undefined;
      try { status = object(JSON.parse(auth.stdout)); } catch { /* Only JSON auth status is supported. */ }
      if ((auth.code !== 0 && auth.code !== 1) || (auth.code !== 1 && typeof status?.loggedIn !== "boolean")) {
        throw new Error("Claude Code did not report authentication status.");
      }
      const method = nonempty(status?.authMethod);
      const authenticated = auth.code === 0 && status?.loggedIn === true;
      return { healthy: authenticated, binary_path: command[0], authenticated,
        auth_mode: method && KNOWN_AUTH_METHODS.has(method) ? method : undefined,
        message: authenticated ? `Claude Code ${number} is ready.` : `Claude Code ${number} is installed. Run claude auth login, or configure ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN in the MCP environment or user settings.json (~/.claude/settings.json or $CLAUDE_CONFIG_DIR/settings.json).` };
    } catch (error) {
      return { healthy: false, binary_path: command?.[0], message: error instanceof Error ? error.message : "Claude Code health check failed." };
    }
  }

  async listModels(): Promise<ModelListResult> {
    const config = await claudeRuntimeConfig(this.#env);
    const aliasNames: [string, string][] = [["default", "Claude Code runtime default"],
      ["fable", "Claude Fable"], ["opus", "Claude Opus"], ["sonnet", "Claude Sonnet"], ["haiku", "Claude Haiku"]];
    const defaultModel = config.model?.trim() || "default";
    const defaultEffort = EFFORTS.find((effort) => effort === config.effortLevel);
    if (!aliasNames.some(([alias]) => alias === defaultModel)) aliasNames.unshift([defaultModel, defaultModel]);
    return { provider: this.id, source: "config", default_model: defaultModel, default_reasoning_effort: defaultEffort,
      models: aliasNames.map(([id, display_name]) => ({ id, display_name, is_default: id === defaultModel,
        reasoning_efforts: [...EFFORTS],
        default_reasoning_effort: id === defaultModel ? defaultEffort : undefined })),
      warning: "Claude Code aliases and CLI effort options. Availability and accepted effort depend on the selected model and local account configuration." };
  }

  async executeTurn(req: TurnRequest, onEvent?: (ev: UnifiedEvent) => void): Promise<TurnResult> {
    this.#assertOpen();
    if (this.#resetting) throw new Error("Claude Code is resetting. Retry after reset completes.");
    if (!this.capabilities.supportedSandboxes.includes(req.sandbox)) throw new Error("Unsupported Claude Code sandbox.");
    if (req.thread_id !== undefined && !SESSION_UUID.test(req.thread_id)) throw new Error("Claude Code thread_id must be a session UUID.");
    if (req.reasoning_effort !== undefined && !EFFORTS.includes(req.reasoning_effort)) throw new Error(`Claude Code effort must be one of ${EFFORTS.join(", ")}.`);
    if (req.model?.startsWith("-") || req.model?.includes("\0")) throw new Error("Invalid Claude Code model identifier.");

    const hardMs = optionalPositiveMs(req.hard_timeout_ms);
    const idleMs = optionalPositiveMs(req.idle_timeout_ms);
    const threadId = (req.thread_id ?? crypto.randomUUID()).toLowerCase();
    const turnId = crypto.randomUUID();
    const started = performance.now();
    const controller = new AbortController();
    const done = Promise.withResolvers<void>();
    const operation = { threadId, turnId, controller, finished: done.promise };
    const signal = controller.signal;
    const cancel = () => cancellation(controller);
    const emit = (event: UnifiedEvent) => {
      try { onEvent?.(event); } catch { /* Telemetry callback errors do not stop the CLI. */ }
    };
    this.#operations.add(operation);
    const hardTimer = hardMs !== undefined
      ? setTimeout(() => controller.abort(new ClaudeStopError("hard", hardMs)), hardMs)
      : undefined;
    req.signal?.addEventListener("abort", cancel, { once: true });
    if (req.signal?.aborted) cancel();
    emit({ type: "phase_change", phase: "connecting" });
    try {
      return await this.#withThread(threadId, signal, async () => {
        const command = await awaitSignal(this.#findCommand(), signal);
        signal.throwIfAborted();
        this.#active.set(threadId, operation);
        try { return await this.#run(command, req, operation, emit, started, idleMs); }
        finally { this.#active.delete(threadId); }
      });
    } catch (error) {
      if (!(error instanceof ClaudeStopError && error.kind === "cancelled")) emit({ type: "phase_change", phase: "failed" });
      throw error;
    } finally {
      clearTimeout(hardTimer);
      req.signal?.removeEventListener("abort", cancel);
      this.#operations.delete(operation);
      done.resolve();
    }
  }

  async interrupt(threadId: string, turnId?: string): Promise<void> {
    const operation = this.#active.get(threadId.toLowerCase());
    if (!operation || (turnId && operation.turnId !== turnId)) return;
    cancellation(operation.controller);
    await operation.finished;
  }

  async manageThreads(action: "list" | "close" | "reset", threadId?: string): Promise<ThreadActionResult> {
    this.#assertOpen();
    if (action === "list") return { provider: this.id, action, threads: [...this.#sessions.values()].reverse().map((session) => ({ ...session })) };
    if (action === "reset") {
      await this.#stopAll();
      return { provider: this.id, action, message: "Claude Code subprocesses stopped. Saved sessions are available for resume." };
    }
    if (!threadId) throw new Error("thread_id is required to close a Claude Code thread.");
    const id = threadId.toLowerCase();
    if ([...this.#operations].some((operation) => operation.threadId === id)) throw new Error("Claude Code thread has active or queued work. Cancel that work before closing the thread.");
    this.#sessions.delete(id);
    return { provider: this.id, action, thread_id: id, message: "Session removed from this bridge's list. Local CLI history is retained." };
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.#stopAll();
  }

  #assertOpen(): void {
    if (this.#disposed) throw new Error("Claude Code provider is disposed.");
  }

  async #findCommand(): Promise<string[]> {
    this.#assertOpen();
    if (this.#command) return this.#command;
    this.#discovery ??= discoverClaude(this.#env).then((binary) => {
      if (!binary) throw new Error("Claude Code CLI is unavailable. Install it or set CLAUDE_BIN to the executable.");
      return this.#command = [binary];
    });
    try { return await this.#discovery; } finally { this.#discovery = undefined; }
  }

  async #probe(command: string[], args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string }> {
    try {
      const child = Bun.spawn([...command, ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore",
        env, timeout: this.#probeTimeoutMs, killSignal: "SIGKILL", maxBuffer: 128 * 1024 });
      const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      return { code, stdout };
    } catch {
      throw new Error("Claude Code status probe failed. Check the CLI installation and authentication configuration.");
    }
  }

  async #withSettings<T>(config: ClaudeUserSettings, run: (args: string[]) => Promise<T>): Promise<T> {
    if (!config.apiKeyHelper) return run([]);
    // Helpers can contain embedded credentials. Only a private file path belongs in argv.
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(tmpdir(), "agy-leader-claude-"));
      const path = join(directory, "settings.json");
      await writeFile(path, JSON.stringify({ apiKeyHelper: config.apiKeyHelper }), { flag: "wx", mode: 0o600 });
      return await run(["--settings", path]);
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }

  async #withThread<T>(thread: string, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    let waiting = this.#waiting.get(thread);
    if (waiting) {
      const queue = waiting;
      await new Promise<void>((resolve, reject) => {
        const enter = () => { signal.removeEventListener("abort", leave); resolve(); };
        const leave = () => { queue.delete(enter); reject(signal.reason); };
        queue.add(enter);
        signal.addEventListener("abort", leave, { once: true });
      });
    } else {
      waiting = new Set();
      this.#waiting.set(thread, waiting);
    }
    try {
      signal.throwIfAborted();
      return await run();
    } finally {
      const next = waiting.values().next().value;
      if (next) { waiting.delete(next); next(); }
      else this.#waiting.delete(thread);
    }
  }

  #stopAll(): Promise<void> {
    if (this.#resetting) return this.#resetting;
    const operations = [...this.#operations];
    for (const operation of operations) cancellation(operation.controller);
    const resetting = Promise.all(operations.map((operation) => operation.finished)).then(() => {
      this.#resetting = undefined;
    });
    return this.#resetting = resetting;
  }

  #remember(threadId: string, cwd: string): void {
    this.#sessions.delete(threadId);
    this.#sessions.set(threadId, { id: threadId, cwd });
    if (this.#sessions.size > MAX_LOCAL_SESSIONS) {
      const first = this.#sessions.keys().next().value;
      if (first) this.#sessions.delete(first);
    }
  }

  async #run(command: string[], req: TurnRequest, operation: CliOperation,
    emit: (event: UnifiedEvent) => void, started: number, idleMs: number | undefined): Promise<TurnResult> {
    const config = await claudeRuntimeConfig(this.#env);
    // Claude's effort environment variable takes precedence over --effort.
    if (req.reasoning_effort) config.env.CLAUDE_CODE_EFFORT_LEVEL = req.reasoning_effort;
    return this.#withSettings(config, (settings) => this.#runConfigured(command, req, operation, emit, started, idleMs, config.env, settings));
  }

  async #runConfigured(command: string[], req: TurnRequest, operation: CliOperation,
    emit: (event: UnifiedEvent) => void, started: number, idleMs: number | undefined,
    env: NodeJS.ProcessEnv, settings: string[]): Promise<TurnResult> {
    const { controller, threadId, turnId } = operation;
    const { signal } = controller;
    signal.throwIfAborted();
    const cwd = resolve(req.cwd);
    const stream = new ClaudeStream({ threadId, turnId, model: req.model ?? "unknown", effort: req.reasoning_effort }, (event) => {
      if (event.type === "session") this.#remember(threadId, cwd);
      if (!signal.aborted) emit(event);
    });
    const spawn = () => {
      try {
        return Bun.spawn([...command, ...subprocessArgs(req, threadId), ...settings], {
          cwd, env, stdin: new TextEncoder().encode(req.prompt), stdout: "pipe", stderr: "ignore",
        });
      } catch {
        // Runtime spawn errors may echo command arguments or environment values.
        throw new Error("Claude Code process failed to start. Check the CLI installation and working directory.");
      }
    };
    const child = spawn();
    const reader = child.stdout.getReader();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      clearTimeout(idleTimer);
      // Stop reading before waiting for the child so a pipe kept by a descendant cannot hold the turn open.
      void reader.cancel().catch(() => undefined);
      if (child.exitCode !== null || child.signalCode !== null) return;
      try { child.kill("SIGTERM"); } catch { /* The process may already have exited. */ }
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill("SIGKILL"); } catch { /* The process may already have exited. */ }
        }
      }, this.#graceMs);
    };
    const armIdle = () => {
      if (stopping || idleMs === undefined) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(new ClaudeStopError("idle", idleMs)), idleMs);
    };
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    armIdle();
    try {
      const parsed = stream.read(reader, armIdle, signal).catch((error: unknown) => { stop(); throw error; });
      const [processResult, parseResult] = await Promise.allSettled([child.exited, parsed]);
      const result = (status: TurnResult["status"]): TurnResult => ({ provider: this.id, thread_id: threadId,
        turn_id: turnId, status, model: stream.model, reasoning_effort: stream.effort, text: stream.text,
        elapsed_ms: Math.round(performance.now() - started) });
      if (signal.reason instanceof ClaudeStopError && signal.reason.kind === "cancelled" && stream.announced) return result("cancelled");
      signal.throwIfAborted();
      if (parseResult.status === "rejected") throw parseResult.reason;
      if (stream.error) throw new Error(stream.error);
      if (processResult.status === "rejected") throw new Error("Claude Code process failed to start or exited unexpectedly.");
      if (processResult.value !== 0) throw new Error(`Claude Code exited with code ${processResult.value}. Check the CLI version and authentication with --doctor.`);
      if (!stream.announced || !stream.hasResult) throw new Error("Claude Code exited without a complete stream-json result.");
      emit({ type: "phase_change", phase: "completed" });
      emit({ type: "message", text: stream.text, is_final: true });
      return result("completed");
    } finally {
      clearTimeout(idleTimer);
      clearTimeout(killTimer);
      signal.removeEventListener("abort", stop);
    }
  }
}
