import type { Phase, UnifiedEvent } from "../../core/types.ts";

const MAX_FRAME_CHARS = 16 * 1024 * 1024;
const READ_TOOLS = new Set(["Read", "Grep", "Glob"]);
const WRITE_TOOLS = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);
const API_ERRORS = new Set(["authentication_failed", "billing_error", "rate_limit", "invalid_request", "server_error", "cloud_credential_error"]);
const TERMINAL_REASONS = new Set(["api_error", "authentication_failed", "billing_error", "rate_limit", "invalid_request", "server_error"]);

function apiError(code: string): string {
  return code === "authentication_failed"
    ? "Claude Code authentication_failed. Check claude auth login or ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN in the MCP environment or user settings.json."
    : `Claude Code reported ${code}.`;
}

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

interface StreamIdentity {
  threadId: string;
  turnId: string;
  model: string;
  effort?: string;
}

export class ClaudeStream {
  readonly #identity: StreamIdentity;
  readonly #emit: (event: UnifiedEvent) => void;
  #announced = false;
  #phase?: Phase;
  #lastText = "";
  #resultText?: string;
  #resultError?: string;
  #seenResult = false;

  constructor(identity: StreamIdentity, emit: (event: UnifiedEvent) => void) {
    this.#identity = identity;
    this.#emit = emit;
  }

  get announced(): boolean { return this.#announced; }
  get model(): string { return this.#identity.model; }
  get effort(): string | undefined { return this.#identity.effort; }
  get hasResult(): boolean { return this.#seenResult; }
  get error(): string | undefined { return this.#resultError; }
  get text(): string { return this.#resultText || this.#lastText; }

  async read(reader: ReadableStreamDefaultReader<Uint8Array>, onFrame: () => void, signal: AbortSignal): Promise<void> {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let rest = "";
    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done || signal.aborted) break;
        const chunk = rest + decoder.decode(value, { stream: true });
        let start = 0;
        for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
          if (signal.aborted) return;
          if (this.#acceptLine(chunk.slice(start, end))) onFrame();
          start = end + 1;
        }
        rest = chunk.slice(start);
        if (rest.length > MAX_FRAME_CHARS) throw new Error("Claude Code output exceeded the stream frame limit.");
      }
      if (!signal.aborted && this.#acceptLine(rest + decoder.decode())) onFrame();
    } finally {
      reader.releaseLock();
    }
  }

  #acceptLine(line: string): boolean {
    if (line.length > MAX_FRAME_CHARS) throw new Error("Claude Code output exceeded the stream frame limit.");
    if (!line.trim()) return false;
    let record: Record<string, unknown> | undefined;
    try { record = object(JSON.parse(line)); } catch { /* Invalid stream JSON does not count as activity. */ }
    const type = nonempty(record?.type);
    if (!record || !type) throw new Error("Claude Code emitted an invalid stream-json frame.");
    const reportedId = nonempty(record.session_id);
    if (reportedId && reportedId.toLowerCase() !== this.#identity.threadId.toLowerCase()) {
      throw new Error("Claude Code returned an unexpected session ID.");
    }
    if (type === "assistant" && record.is_api_error_message === true && !record.parent_tool_use_id) {
      const code = nonempty(record.error);
      if (code === "authentication_failed" || !this.#resultError) {
        this.#resultError = code && API_ERRORS.has(code) ? apiError(code) : "Claude Code reported an API error.";
      }
      this.#lastText = "";
      this.#resultText = undefined;
      return true;
    }
    // A failed result's model, effort and private diagnostic text are not session metadata.
    const terminalReason = nonempty(record.terminal_reason);
    const failedResult = type === "result" && (record.is_error === true || record.subtype !== "success" ||
      (terminalReason !== undefined && TERMINAL_REASONS.has(terminalReason)));
    if (this.#resultError && type !== "result") return true;
    if (reportedId && !record.parent_tool_use_id && !failedResult && !this.#resultError) this.#announce(record);
    if (type === "assistant" && !record.parent_tool_use_id) this.#assistant(record);
    if (type === "stream_event" && !record.parent_tool_use_id) this.#streamEvent(record.event);
    if (type === "result") this.#result(record);
    return true;
  }

  #announce(record: Record<string, unknown>): void {
    const message = record.type === "assistant" ? object(record.message) : undefined;
    const foundModel = nonempty(record.model) ?? nonempty(message?.model);
    const model = foundModel?.startsWith("<") ? undefined : foundModel;
    const effort = nonempty(record.effort) ?? nonempty(record.reasoning_effort);
    const changed = (model !== undefined && model !== this.model) || (effort !== undefined && effort !== this.effort);
    if (model) this.#identity.model = model;
    if (effort) this.#identity.effort = effort;
    if (this.#announced && !changed) return;
    this.#announced = true;
    this.#emit({ type: "session", thread_id: this.#identity.threadId, turn_id: this.#identity.turnId,
      model: this.model, reasoning_effort: this.effort });
    this.#setPhase("thinking");
  }

  #assistant(record: Record<string, unknown>): void {
    const message = object(record.message);
    if (!Array.isArray(message?.content)) return;
    const text: string[] = [];
    for (const content of message.content) {
      const block = object(content);
      if (block?.type === "thinking" || block?.type === "redacted_thinking") this.#setPhase("thinking");
      if (block?.type === "text" && typeof block.text === "string") text.push(block.text);
      if (block?.type !== "tool_use") continue;
      const tool = nonempty(block.name);
      if (!tool) continue;
      const name = tool.slice(0, 128);
      const phase: Phase = READ_TOOLS.has(name) ? "thinking" : WRITE_TOOLS.has(name) ? "coding" : "executing";
      this.#setPhase(phase);
      // Tool input may contain file content or commands. Only retain the tool's name.
      this.#emit({ type: "step", kind: name, label: name, ts: Date.now() });
    }
    if (text.length > 0) this.#lastText = text.join("\n");
  }

  #streamEvent(event: unknown): void {
    const delta = object(object(event)?.delta);
    if (delta?.type === "thinking_delta") this.#setPhase("thinking");
    if (delta?.type === "text_delta" && typeof delta.text === "string") {
      this.#emit({ type: "message", text: delta.text, is_final: false });
    }
  }

  #result(record: Record<string, unknown>): void {
    this.#seenResult = true;
    const subtype = nonempty(record.subtype);
    const reason = nonempty(record.terminal_reason);
    if (this.#resultError || record.is_error === true || subtype !== "success" || (reason && TERMINAL_REASONS.has(reason))) {
      if (reason === "authentication_failed" || (reason === "api_error" && record.api_error_status === 401)) {
        this.#resultError = apiError("authentication_failed");
      }
      this.#resultError ??= reason && TERMINAL_REASONS.has(reason) ? apiError(reason)
        : `Claude Code reported ${subtype?.match(/^error_[a-z_]{1,64}$/)?.[0] ?? "a failed result"}.`;
      this.#lastText = "";
      this.#resultText = undefined;
      return;
    }
    this.#resultText = typeof record.result === "string" ? record.result : undefined;
  }

  #setPhase(phase: Phase): void {
    if (this.#phase !== phase) this.#emit({ type: "phase_change", phase });
    this.#phase = phase;
  }
}
