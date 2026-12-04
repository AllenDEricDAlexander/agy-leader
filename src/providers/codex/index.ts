import { resolve } from "node:path";
import type { AgentProvider } from "../../core/provider.ts";
import type {
  ModelInfo, ModelListResult, ProviderCapabilities, ProviderHealth, ThreadActionResult, ThreadInfo,
  TurnRequest, TurnResult, UnifiedEvent,
} from "../../core/types.ts";
import { discoverCodex, nonempty, parseModel, readCodexSettings, record } from "./discovery.ts";
import type { CodexSettings } from "./discovery.ts";
import { CodexAppServerClient } from "./rpc-client.ts";
import type { CodexConnection } from "./rpc-client.ts";
import { CodexTurn, CodexTurnStoppedError, emitEvent, waitForSignal } from "./turn.ts";

const PAGE_SIZE = 100;
const MAX_PAGES = 20;

export interface CodexProviderOptions {
  binaryPath?: string;
  client?: CodexAppServerClient;
  env?: NodeJS.ProcessEnv;
}

function optionalTimeout(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new Error("Codex turn timeouts must be positive millisecond integers within the timer range.");
  }
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown Codex app-server error.";
}

function parseThread(value: unknown): ThreadInfo | undefined {
  const thread = record(value);
  const id = nonempty(thread?.id);
  return id ? { id, cwd: nonempty(thread?.cwd), preview: nonempty(thread?.preview) } : undefined;
}

interface Listing<T> {
  entries: T[];
  truncated: boolean;
}

async function fetchPages<T>(
  connection: CodexConnection,
  method: "thread/list" | "model/list",
  params: object,
  parseEntry: (value: unknown) => T | undefined,
): Promise<Listing<T>> {
  const entries: T[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; ++page) {
    const reply = record(await connection.request(method, { ...params, limit: PAGE_SIZE, cursor }));
    if (!Array.isArray(reply?.data)) throw new Error(`Codex ${method} returned an invalid list.`);
    for (const item of reply.data) {
      const entry = parseEntry(item);
      if (entry) entries.push(entry);
    }
    cursor = nonempty(reply.nextCursor);
    if (!cursor) return { entries, truncated: false };
    if (cursors.has(cursor)) throw new Error(`Codex ${method} repeated a pagination cursor.`);
    cursors.add(cursor);
  }
  return { entries, truncated: true };
}

export class CodexProvider implements AgentProvider {
  readonly id = "codex";
  readonly displayName = "OpenAI Codex";
  readonly capabilities: ProviderCapabilities = {
    supportsPersistentSession: true,
    supportsReasoningEffort: true,
    supportsInterrupt: true,
    supportsQuota: false,
    supportedSandboxes: ["read-only", "workspace-write"],
  };
  readonly #options: CodexProviderOptions;
  readonly #threadLocks = new Map<string, Promise<void>>();
  readonly #active = new Map<string, CodexTurn>();
  #client?: CodexAppServerClient;
  #clientDiscovery?: Promise<CodexAppServerClient>;
  #binaryPath?: string;
  #disposed = false;

  constructor(options: CodexProviderOptions = {}) {
    this.#options = options;
    this.#client = options.client;
    this.#binaryPath = options.binaryPath;
  }

  async healthCheck(): Promise<ProviderHealth> {
    try {
      const account = (await this.#connect()).account;
      const healthy = account.authenticated || !account.authRequired;
      return {
        healthy,
        binary_path: this.#binaryPath,
        authenticated: account.authenticated,
        auth_mode: account.authMode,
        message: healthy ? "Codex app-server connected." : "Codex app-server connected. Run codex login to authenticate.",
      };
    } catch (error) {
      return { healthy: false, binary_path: this.#binaryPath, message: errorMessage(error) };
    }
  }

  async listModels(): Promise<ModelListResult> {
    const settingsPromise = readCodexSettings(this.#options.env);
    try {
      const listing = await fetchPages(await this.#connect(), "model/list", { includeHidden: false }, parseModel);
      return this.#modelList(
        listing.entries, await settingsPromise, "live",
        listing.truncated ? `Model list stopped after ${MAX_PAGES} pages.` : undefined,
      );
    } catch (error) {
      const settings = await settingsPromise;
      return this.#modelList(settings.cachedModels, settings, settings.cachedModels.length ? "cache" : "config", errorMessage(error));
    }
  }

  async executeTurn(request: TurnRequest, onEvent?: (event: UnifiedEvent) => void): Promise<TurnResult> {
    const idleMs = optionalTimeout(request.idle_timeout_ms);
    const hardMs = optionalTimeout(request.hard_timeout_ms);
    const startedAt = performance.now();
    const deadline = new AbortController();
    const timer = hardMs !== undefined
      ? setTimeout(() => deadline.abort(new CodexTurnStoppedError("hard", hardMs)), hardMs)
      : undefined;
    const cancel = () => deadline.abort(new CodexTurnStoppedError("cancelled"));
    if (request.signal?.aborted) cancel();
    else request.signal?.addEventListener("abort", cancel, { once: true });
    emitEvent(onEvent, { type: "phase_change", phase: "connecting" });
    try {
      deadline.signal.throwIfAborted();
      const start = () => this.#execute(request, deadline.signal, startedAt, idleMs, hardMs, onEvent);
      return request.thread_id ? await this.#withThreadLock(request.thread_id, start, deadline.signal) : await start();
    } catch (error) {
      if (!(error instanceof CodexTurnStoppedError && error.kind === "cancelled")) {
        emitEvent(onEvent, { type: "phase_change", phase: "failed" });
      }
      throw error;
    } finally {
      request.signal?.removeEventListener("abort", cancel);
      clearTimeout(timer);
    }
  }

  async interrupt(threadId: string, turnId?: string): Promise<void> {
    const active = this.#active.get(threadId);
    if (!active || (turnId !== undefined && active.id !== turnId)) return;
    await active.cancel();
  }

  async manageThreads(action: "list" | "close" | "reset", threadId?: string): Promise<ThreadActionResult> {
    if (action === "reset") {
      await this.#client?.reset();
      return { provider: this.id, action, message: "Codex app-server reset. It will reconnect on the next request." };
    }
    if (action === "list") {
      const listing = await fetchPages(await this.#connect(), "thread/list", {
        currentAccountOnly: true,
        sortKey: "updated_at",
        sourceKinds: ["appServer", "cli", "vscode", "exec"],
      }, parseThread);
      return {
        provider: this.id, action, threads: listing.entries,
        message: listing.truncated ? `Thread list stopped after ${MAX_PAGES} pages.` : undefined,
      };
    }
    if (!threadId) throw new Error("thread_id is required to close a Codex thread.");
    if (this.#threadLocks.has(threadId) || this.#active.has(threadId)) {
      throw new Error("Codex thread has active or queued work. Cancel that work before closing the thread.");
    }
    return this.#withThreadLock(threadId, async () => {
      const reply = record(await (await this.#connect()).request("thread/unsubscribe", { threadId }));
      const status = nonempty(reply?.status);
      if (status !== "unsubscribed" && status !== "notLoaded" && status !== "notSubscribed") {
        throw new Error("Codex thread/unsubscribe returned an invalid status.");
      }
      return { provider: this.id, action, thread_id: threadId, message: status };
    });
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.#client?.dispose();
  }

  async #getClient(): Promise<CodexAppServerClient> {
    if (this.#disposed) throw new Error("Codex provider is disposed.");
    if (this.#client) return this.#client;
    this.#clientDiscovery ??= (async () => {
      this.#binaryPath ??= await discoverCodex(this.#options.env);
      if (this.#disposed) throw new Error("Codex provider is disposed.");
      if (!this.#binaryPath) throw new Error("Codex CLI is unavailable. Install it or set CODEX_BIN to its executable path.");
      const client = new CodexAppServerClient({
        command: [this.#binaryPath, "app-server", "--stdio"],
        env: this.#options.env,
      });
      this.#client = client;
      return client;
    })();
    try {
      return await this.#clientDiscovery;
    } finally {
      this.#clientDiscovery = undefined;
    }
  }

  async #connect(): Promise<CodexConnection> {
    return (await this.#getClient()).connect();
  }

  async #execute(
    request: TurnRequest,
    signal: AbortSignal,
    startedAt: number,
    idleMs: number | undefined,
    hardMs: number | undefined,
    onEvent?: (event: UnifiedEvent) => void,
  ): Promise<TurnResult> {
    signal.throwIfAborted();
    const connection = await waitForSignal(this.#connect(), signal);
    const threadId = request.thread_id;
    const params = {
      cwd: resolve(request.cwd),
      sandbox: request.sandbox,
      approvalPolicy: "never",
      ...(request.model ? { model: request.model } : {}),
    };
    signal.throwIfAborted();
    let session: Record<string, unknown> | undefined;
    try {
      // A resume can change thread settings. Hold its lock until the bounded RPC settles.
      const rpcTimeoutMs = hardMs !== undefined
        ? Math.min(10_000, Math.max(1, Math.ceil(hardMs - (performance.now() - startedAt))))
        : 10_000;
      session = record(await connection.request(
        threadId ? "thread/resume" : "thread/start",
        threadId ? { ...params, threadId, excludeTurns: true } : params,
        rpcTimeoutMs,
      ));
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
    signal.throwIfAborted();
    const thread = record(session?.thread);
    const id = nonempty(thread?.id);
    if (!id || (threadId && threadId !== id)) {
      throw new Error("Codex returned an unexpected thread ID.");
    }
    const model = request.model ?? nonempty(session?.model) ?? nonempty(thread?.model) ?? "unknown";
    const effort = request.reasoning_effort ?? nonempty(session?.reasoningEffort) ?? nonempty(thread?.reasoningEffort);
    const run = async () => {
      if (record(thread?.status)?.type === "active" || this.#active.has(id)) {
        throw new Error("Codex thread already has an active turn.");
      }
      emitEvent(onEvent, { type: "session", thread_id: id, model, reasoning_effort: effort });
      signal.throwIfAborted();

      const turn = new CodexTurn({ connection, request, signal, threadId: id, model, effort, startedAt, idleMs, onEvent });
      this.#active.set(id, turn);
      try {
        return await turn.run();
      } finally {
        this.#active.delete(id);
      }
    };
    // Existing threads acquired their lock before resuming. For a new session,
    // acquire its newly assigned ID before making it visible to consumers.
    return threadId ? run() : this.#withThreadLock(id, run, signal);
  }

  async #withThreadLock<T>(id: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const previous = this.#threadLocks.get(id) ?? Promise.resolve();
    const gate = Promise.withResolvers<void>();
    const tail = previous.then(() => gate.promise);
    this.#threadLocks.set(id, tail);
    try {
      await (signal ? waitForSignal(previous, signal) : previous);
      signal?.throwIfAborted();
      return await work();
    } finally {
      gate.resolve();
      void tail.then(() => {
        if (this.#threadLocks.get(id) === tail) this.#threadLocks.delete(id);
      });
    }
  }

  #modelList(models: ModelInfo[], settings: CodexSettings, source: ModelListResult["source"], warning?: string): ModelListResult {
    const byId = new Map(models.map((model) => [model.id, model]));
    const defaultModel = settings.model ?? models.find((model) => model.is_default)?.id;
    const defaultEffort = settings.reasoningEffort ?? (defaultModel ? byId.get(defaultModel)?.default_reasoning_effort : undefined);
    if (source === "config" && defaultModel && !byId.has(defaultModel)) {
      byId.set(defaultModel, {
        id: defaultModel, display_name: defaultModel, reasoning_efforts: defaultEffort ? [defaultEffort] : [],
        default_reasoning_effort: defaultEffort, is_default: true,
      });
    }
    return {
      provider: this.id,
      models: [...byId.values()].map((model) => defaultModel ? { ...model, is_default: model.id === defaultModel } : model),
      default_model: defaultModel,
      default_reasoning_effort: defaultEffort,
      source,
      warning,
    };
  }
}
