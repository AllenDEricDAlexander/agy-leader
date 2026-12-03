import { truncateUtf8Bytes } from "./accelerator.ts";
import type { GitAuditResult, TurnResult, UnifiedEvent } from "./types.ts";

type TurnOutcomeStatus = TurnResult["status"] | "failed";

export interface TurnTelemetryOutcome {
  status: TurnOutcomeStatus;
  result?: Pick<TurnResult, "thread_id" | "turn_id" | "model" | "reasoning_effort" | "git_audit">;
  git_audit?: GitAuditResult;
  error?: string;
}

export type TurnLifecycleEvent =
  | { type: "trace_worktree"; worktree_id: string }
  | { type: "trace_audit_return"; started_at: number; status: TurnOutcomeStatus }
  | { type: "trace_terminal"; outcome: TurnTelemetryOutcome };

export interface TelemetryRecord {
  provider: string;
  job_id?: string;
  trace_id?: string;
  ts: number;
  event: UnifiedEvent | TurnLifecycleEvent;
}

export interface TelemetrySink {
  record(entry: TelemetryRecord): void | Promise<void>;
}

export interface EventBus {
  publish(entry: TelemetryRecord): void;
  addSink?(sink: TelemetrySink): () => void;
}

const RETAINED_TEXT_BYTES = 4096;

function copyEntry(entry: TelemetryRecord): TelemetryRecord {
  if (entry.event.type === "trace_terminal") return structuredClone(entry);
  return { ...entry, event: { ...entry.event } };
}

export function publishTurnLifecycle(
  eventBus: EventBus | undefined,
  traceId: string | undefined,
  provider: string,
  jobId: string | undefined,
  event: TurnLifecycleEvent,
): void {
  if (!traceId) return;
  try {
    eventBus?.publish({ provider, job_id: jobId, trace_id: traceId, ts: Date.now(), event });
  } catch {
    // Recording or persisting a trace must not change an agent turn's outcome.
  }
}

/**
 * Holds recent progress in memory. Optional sinks get the full event and own
 * their buffering, so persistence and UI subscribers can be added separately.
 */
export class InMemoryEventBus implements EventBus {
  readonly #capacity: number;
  readonly #records: TelemetryRecord[] = [];
  readonly #sinks = new Set<TelemetrySink>();
  readonly #failedSinks = new WeakSet<TelemetrySink>();

  constructor(capacity = 256) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError("Telemetry capacity must be a positive integer.");
    }
    this.#capacity = capacity;
  }

  addSink(sink: TelemetrySink): () => void {
    this.#sinks.add(sink);
    return () => this.#sinks.delete(sink);
  }

  publish(entry: TelemetryRecord): void {
    if (entry.trace_id && entry.event.type === "token_usage") return;
    if (entry.event.type !== "trace_terminal" && entry.event.type !== "trace_audit_return" && entry.event.type !== "trace_worktree") {
      const retained = copyEntry(entry);
      if (retained.event.type === "message") {
        retained.event.text = truncateUtf8Bytes(retained.event.text, RETAINED_TEXT_BYTES);
      } else if (retained.event.type === "step") {
        retained.event.label = truncateUtf8Bytes(retained.event.label, RETAINED_TEXT_BYTES);
      }
      this.#records.push(retained);
      if (this.#records.length > this.#capacity) this.#records.shift();
    }
    for (const sink of this.#sinks) {
      try {
        void Promise.resolve(sink.record(copyEntry(entry))).catch(() => this.#sinkFailed(sink));
      } catch {
        this.#sinkFailed(sink);
      }
    }
  }

  snapshot(jobId?: string): TelemetryRecord[] {
    return this.#records
      .filter((entry) => jobId === undefined || entry.job_id === jobId)
      .map(copyEntry);
  }

  #sinkFailed(sink: TelemetrySink): void {
    if (this.#failedSinks.has(sink)) return;
    this.#failedSinks.add(sink);
    console.error("[telemetry] A telemetry sink failed.");
  }
}
