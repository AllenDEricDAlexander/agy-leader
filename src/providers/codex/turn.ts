import { resolve } from "node:path";
import type { Phase, TokenUsage, TurnRequest, TurnResult, UnifiedEvent } from "../../core/types.ts";
import { nonempty, record } from "./discovery.ts";
import { CodexRpcError, CodexRpcTimeoutError } from "./rpc-client.ts";
import type { CodexConnection } from "./rpc-client.ts";

const INTERRUPT_GRACE_MS = 1_500;
const EARLY_EVENT_LIMIT = 64;

export class CodexTurnStoppedError extends Error {
  constructor(readonly kind: "cancelled" | "idle" | "hard", timeoutMs?: number) {
    const message = kind === "cancelled" ? "Codex turn was cancelled." :
      `Codex turn exceeded its ${kind === "idle" ? "idle timeout" : "hard time limit"} (${timeoutMs} ms).`;
    super(message);
    this.name = kind === "cancelled" ? "AbortError" : "CodexTurnTimeoutError";
  }
}

export function emitEvent(callback: ((event: UnifiedEvent) => void) | undefined, event: UnifiedEvent): void {
  try {
    callback?.(event);
  } catch {
    // A telemetry consumer cannot break protocol processing.
  }
}

export function waitForSignal<T>(source: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    source.then(
      (value) => { signal.removeEventListener("abort", abort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", abort); reject(error); },
    );
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function tokenValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function tokenUsage(value: unknown): TokenUsage | undefined {
  const usage = record(value);
  const totals = record(usage?.total) ?? record(usage?.last);
  if (!totals) return undefined;
  return {
    input_tokens: tokenValue(totals.inputTokens),
    cached_input_tokens: tokenValue(totals.cachedInputTokens),
    output_tokens: tokenValue(totals.outputTokens),
    reasoning_output_tokens: tokenValue(totals.reasoningOutputTokens),
    total_tokens: tokenValue(totals.totalTokens),
  };
}

function stepLabel(item: Record<string, unknown>, kind: string): string {
  switch (kind) {
    case "commandExecution": return "Run command";
    case "fileChange": return "Apply file changes";
    case "webSearch": return "Search the web";
    case "mcpToolCall": return `MCP tool ${nonempty(item.tool) ?? "call"}`.slice(0, 160);
    case "reasoning": return "Reason about task";
    case "plan": return "Update plan";
    case "agentMessage": return "Compose response";
    default: return kind.slice(0, 160);
  }
}

interface TurnContext {
  connection: CodexConnection;
  request: TurnRequest;
  signal: AbortSignal;
  threadId: string;
  model: string;
  effort?: string;
  startedAt: number;
  idleMs?: number;
  onEvent?: (event: UnifiedEvent) => void;
}

type RpcRecord = Record<string, unknown>;
type Outcome =
  | { kind: "terminal"; turn: RpcRecord }
  | { kind: "stop"; error: Error }
  | { kind: "rejected"; error: Error }
  | { kind: "disconnected"; error: Error };

export class CodexTurn {
  readonly #context: TurnContext;
  readonly #update = Promise.withResolvers<Outcome>();
  readonly #identified = Promise.withResolvers<string>();
  readonly #terminal = Promise.withResolvers<boolean>();
  readonly #cleanup = Promise.withResolvers<void>();
  readonly #early: { method: string; params: RpcRecord }[] = [];
  readonly #deltas = new Map<string, string>();
  #turnId?: string;
  #idle?: ReturnType<typeof setTimeout>;
  #outcomeSet = false;
  #ended = false;
  #released = false;
  #lastText?: string;
  #finalText?: string;
  #lastPhase?: Phase;
  #usage?: TokenUsage;
  #model: string;
  #effort?: string;

  constructor(context: TurnContext) {
    this.#context = context;
    this.#model = context.model;
    this.#effort = context.effort;
  }

  get id(): string | undefined { return this.#turnId; }

  async cancel(): Promise<void> {
    this.#stop(new CodexTurnStoppedError("cancelled"));
    await this.#cleanup.promise;
  }

  async run(): Promise<TurnResult> {
    const { connection, signal, threadId, request } = this.#context;
    let unsubscribe: (() => void) | undefined;
    const stopOnAbort = () => this.#stop(signal.reason instanceof CodexTurnStoppedError
      ? signal.reason : new CodexTurnStoppedError("cancelled"));
    try {
      signal.throwIfAborted();
      unsubscribe = connection.subscribe(threadId, {
        notification: (method, params) => this.#notification(method, params),
        disconnected: (error) => {
          this.#end();
          this.#settle({ kind: "disconnected", error });
        },
      });
      signal.addEventListener("abort", stopOnAbort, { once: true });
      this.#touch();
      this.#phase("thinking");
      if (this.#outcomeSet) {
        const stopped = await this.#update.promise;
        if (stopped.kind === "stop") throw stopped.error;
      }

      // Explicit per-turn restrictions also apply when a writable thread is resumed as a read-only ask.
      const cwd = resolve(request.cwd);
      const sandboxPolicy = request.sandbox === "read-only"
        ? { type: "readOnly", networkAccess: false }
        : {
            type: "workspaceWrite", networkAccess: false, writableRoots: [cwd],
            excludeTmpdirEnvVar: true, excludeSlashTmp: true,
          };
      void connection.request("turn/start", {
        threadId,
        cwd,
        input: [{ type: "text", text: request.prompt, text_elements: [] }],
        ...(request.model ? { model: request.model } : {}),
        ...(request.reasoning_effort ? { effort: request.reasoning_effort } : {}),
        approvalPolicy: "never",
        sandboxPolicy,
      }).then((result) => {
        if (this.#released) return;
        const turn = record(record(result)?.turn);
        const id = nonempty(turn?.id);
        if (!id || !turn) {
          void connection.terminate(new Error("Codex turn/start returned an invalid turn."));
          return;
        }
        if (!this.#identify(id)) return;
        if (turn.status !== "inProgress" && turn.status !== undefined) this.#complete(turn);
      }, (error: unknown) => {
        if (this.#released) return;
        if (error instanceof CodexRpcError && !this.#turnId) {
          this.#end();
          this.#settle({ kind: "rejected", error });
        } else if (error instanceof CodexRpcTimeoutError) {
          // A started turn can stream before the acknowledgment. Otherwise its fate is unknown.
          if (!this.#turnId) this.#stop(error);
        } else if (error instanceof CodexRpcError) {
          this.#stop(error);
        } else if (!connection.closed) {
          void connection.terminate(new Error("Codex app-server did not establish the turn's state."));
        }
      });

      const outcome = await this.#update.promise;
      switch (outcome.kind) {
        case "stop":
          await this.#interruptStartedTurn();
          if (!(outcome.error instanceof CodexTurnStoppedError) || outcome.error.kind !== "cancelled" || !this.#turnId) {
            throw outcome.error;
          }
          return this.#result("cancelled");
        case "terminal":
          if (outcome.turn.status === "failed") {
            const message = nonempty(record(outcome.turn.error)?.message)?.slice(0, 1024) ?? "Unknown Codex error.";
            throw new Error(`Codex turn failed: ${message}`);
          }
          if (outcome.turn.status === "interrupted") return this.#result("cancelled");
          if (outcome.turn.status !== "completed") throw new Error("Codex returned an unknown terminal turn status.");
          this.#phase("completed");
          const result = this.#result("completed");
          this.#emit({ type: "message", text: result.text, is_final: true });
          return result;
        default:
          throw outcome.error;
      }
    } finally {
      this.#released = true;
      clearTimeout(this.#idle);
      unsubscribe?.();
      signal.removeEventListener("abort", stopOnAbort);
      this.#cleanup.resolve();
    }
  }

  #touch(): void {
    if (this.#outcomeSet || this.#context.idleMs === undefined) return;
    clearTimeout(this.#idle);
    this.#idle = setTimeout(() => this.#stop(new CodexTurnStoppedError("idle", this.#context.idleMs)), this.#context.idleMs);
  }

  #settle(outcome: Outcome): void {
    if (this.#outcomeSet) return;
    this.#outcomeSet = true;
    clearTimeout(this.#idle);
    this.#update.resolve(outcome);
  }

  #stop(error: Error): void { this.#settle({ kind: "stop", error }); }

  #end(): void {
    this.#ended = true;
    this.#terminal.resolve(true);
  }

  async #interruptStartedTurn(): Promise<void> {
    const { connection, threadId } = this.#context;
    // If cancellation beats turn/start's response, the notification or response can still supply its ID.
    const id = this.#turnId ?? await within(Promise.race([
      this.#identified.promise,
      this.#terminal.promise.then(() => undefined),
    ]), INTERRUPT_GRACE_MS);
    if (connection.closed || this.#ended) return;
    if (id) {
      void connection.request("turn/interrupt", { threadId, turnId: id }, INTERRUPT_GRACE_MS).catch(() => {
        // A concurrent terminal event is authoritative even if the interrupt response is an error.
      });
      if (await within(this.#terminal.promise, INTERRUPT_GRACE_MS)) return;
    }
    await connection.terminate(new Error("Codex app-server was reset because turn interruption could not be confirmed."));
  }

  #identify(id: string): boolean {
    if (this.#turnId) {
      if (this.#turnId === id) return true;
      void this.#context.connection.terminate(new Error("Codex app-server reported conflicting turn IDs."));
      return false;
    }
    this.#turnId = id;
    this.#identified.resolve(id);
    this.#emitSession();
    for (const event of this.#early.splice(0)) this.#notification(event.method, event.params);
    return true;
  }

  #notification(method: string, params: RpcRecord): void {
    const turn = record(params.turn);
    const id = nonempty(params.turnId) ?? nonempty(turn?.id);
    if (this.#turnId) {
      if (id && id !== this.#turnId) return;
    } else if (method === "turn/started" && id) {
      if (!this.#identify(id)) return;
    } else {
      if (id) {
        if (method === "turn/completed" && this.#early.length === EARLY_EVENT_LIMIT) this.#early.pop();
        if (this.#early.length < EARLY_EVENT_LIMIT) this.#early.push({ method, params });
        this.#touch();
      }
      return;
    }

    this.#touch();
    if (method === "turn/completed" && turn && id) {
      this.#complete(turn);
      return;
    }
    if (this.#outcomeSet) return;
    switch (method) {
      case "item/started":
      case "item/completed": {
        const item = record(params.item);
        if (!item) break;
        const kind = nonempty(item.type);
        if (!kind || kind === "userMessage") break;
        if (method === "item/started") {
          if (kind === "fileChange") this.#phase("coding");
          else if (kind === "commandExecution" || kind === "mcpToolCall" || kind === "webSearch") this.#phase("executing");
          else if (kind === "reasoning") this.#phase("thinking");
        }
        this.#emit({
          type: "step", kind,
          label: `${stepLabel(item, kind)}${method === "item/completed" ? " (finished)" : ""}`,
          ts: Date.now(),
        });
        if (method === "item/completed") this.#rememberMessage(item);
        break;
      }
      case "item/agentMessage/delta": {
        const itemId = nonempty(params.itemId);
        const delta = nonempty(params.delta);
        if (!delta || !itemId) break;
        this.#deltas.set(itemId, (this.#deltas.get(itemId) ?? "") + delta);
        this.#emit({ type: "message", text: delta, is_final: false });
        break;
      }
      case "item/commandExecution/outputDelta":
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        const delta = nonempty(params.delta);
        if (!delta) break;
        const line = delta.replace(/\s+/g, " ").trim();
        if (line) this.#emit({ type: "message", text: line.slice(-240), is_final: false });
        break;
      }
      case "thread/tokenUsage/updated":
        this.#usage = tokenUsage(params.tokenUsage) ?? this.#usage;
        if (this.#usage) this.#emit({ type: "token_usage", ...this.#usage });
        break;
      case "model/rerouted": {
        this.#model = nonempty(params.toModel) ?? this.#model;
        this.#emitSession();
        break;
      }
      case "thread/settings/updated": {
        const settings = record(params.threadSettings);
        this.#model = nonempty(settings?.model) ?? this.#model;
        this.#effort = nonempty(settings?.effort) ?? this.#effort;
        this.#emitSession();
        break;
      }
    }
  }

  #complete(turn: RpcRecord): void {
    if (Array.isArray(turn.items)) {
      for (const item of turn.items) this.#rememberMessage(record(item));
    }
    this.#end();
    this.#settle({ kind: "terminal", turn });
  }

  #rememberMessage(item: RpcRecord | undefined): void {
    if (item?.type !== "agentMessage" || typeof item.text !== "string") return;
    const id = nonempty(item.id);
    if (id) this.#deltas.delete(id);
    if (item.phase === "final_answer") this.#finalText = item.text;
    if (item.phase !== "commentary" || this.#lastText === undefined) this.#lastText = item.text;
  }

  #emitSession(): void {
    this.#emit({
      type: "session", thread_id: this.#context.threadId, turn_id: this.#turnId,
      model: this.#model, reasoning_effort: this.#effort,
    });
  }

  #phase(phase: Phase): void {
    if (phase === this.#lastPhase) return;
    this.#lastPhase = phase;
    this.#emit({ type: "phase_change", phase });
  }

  #emit(event: UnifiedEvent): void { emitEvent(this.#context.onEvent, event); }

  #result(status: TurnResult["status"]): TurnResult {
    const turnId = this.#turnId;
    if (!turnId) throw new Error("Codex app-server did not supply a turn ID.");
    return {
      provider: "codex",
      thread_id: this.#context.threadId,
      turn_id: turnId,
      status,
      model: this.#model,
      reasoning_effort: this.#effort,
      text: this.#finalText ?? [...this.#deltas.values()].at(-1) ?? this.#lastText ?? "",
      usage: this.#usage,
      elapsed_ms: Math.round(performance.now() - this.#context.startedAt),
    };
  }
}
