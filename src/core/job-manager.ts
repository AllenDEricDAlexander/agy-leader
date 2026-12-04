import { WorktreeManager } from "./worktree.ts";
import { truncateUtf8Bytes } from "./accelerator.ts";
import { captureGitSnapshot, compareGitSnapshots, findGitWorktreeRoot } from "./git-audit.ts";
import type { GitSnapshot } from "./git-audit.ts";
import type { AgentProvider } from "./provider.ts";
import type { ProviderRegistry } from "./registry.ts";
import { InMemoryEventBus, publishTurnLifecycle } from "./telemetry-hook.ts";
import type { EventBus, TurnLifecycleEvent, TurnTelemetryOutcome } from "./telemetry-hook.ts";
import type { GitAuditResult, JobSnapshot, JobStatus, Phase, TurnRequest, TurnResult, UnifiedEvent, WorktreeResult } from "./types.ts";

export class AuditedTurnError extends Error {
  constructor(cause: unknown, readonly gitAudit: GitAuditResult) {
    super(errorText(cause), { cause });
    this.name = "AuditedTurnError";
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Operation failed.";
}

function checkCapabilities(provider: AgentProvider, req: TurnRequest): void {
  if (!provider.capabilities.supportedSandboxes.includes(req.sandbox)) {
    throw new Error(`Provider "${provider.id}" does not support the "${req.sandbox}" sandbox.`);
  }
  if (req.thread_id !== undefined && !provider.capabilities.supportsPersistentSession) {
    throw new Error(`Provider "${provider.id}" does not support resuming threads.`);
  }
  if (req.reasoning_effort !== undefined && !provider.capabilities.supportsReasoningEffort) {
    throw new Error(`Provider "${provider.id}" does not support setting reasoning effort.`);
  }
}

// Bridge tasks that can edit the same worktree take turns holding its audit
// window. External writers can still make changes during a snapshot.
const worktrees = new Map<string, Set<() => void>>();

function waitForWorktree(waiting: Set<() => void>, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const grant = () => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => {
      waiting.delete(grant);
      reject(signal?.reason);
    };
    waiting.add(grant);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function withWorktree<T>(root: string, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  let waiting = worktrees.get(root);
  if (waiting) {
    await waitForWorktree(waiting, signal);
  } else {
    waiting = new Set();
    worktrees.set(root, waiting);
  }
  try {
    return await run();
  } finally {
    const [next] = waiting;
    if (next) {
      waiting.delete(next);
      next();
    } else {
      worktrees.delete(root);
    }
  }
}

async function finalizeAudit(cwd: string, before: GitSnapshot): Promise<GitAuditResult> {
  try {
    return await compareGitSnapshots(before, await captureGitSnapshot(cwd));
  } catch (error) {
    return {
      is_git_repo: before.root !== undefined,
      changed_files: [],
      diff_stat: "",
      warnings: [`Git audit could not finish: ${errorText(error)}`],
    };
  }
}

export class WorktreeTurnError extends Error {
  readonly gitAudit?: GitAuditResult;
  constructor(cause: unknown, readonly worktree: WorktreeResult) {
    super(errorText(cause), { cause });
    this.name = "WorktreeTurnError";
    if (cause instanceof AuditedTurnError) this.gitAudit = cause.gitAudit;
  }
}

/** Run the same provider/audit pipeline in either the original or a leased worktree. */
export async function executeAuditedTurn(
  provider: AgentProvider,
  req: TurnRequest,
  onEvent?: (event: UnifiedEvent) => void,
  eventBus?: EventBus,
  jobId?: string,
  worktreeManager?: WorktreeManager,
  onWorktree?: (worktree: WorktreeResult) => void,
): Promise<TurnResult> {
  if (!req.isolate_worktree && !req.worktree_id) {
    return executeInWorkspace(provider, req, onEvent, eventBus, jobId);
  }
  let lease;
  try {
    checkCapabilities(provider, req);
    req.signal?.throwIfAborted();
    const manager = worktreeManager ?? new WorktreeManager();
    lease = await manager.prepare(req.cwd, {
      worktree_id: req.worktree_id,
      provider: provider.id,
      job_id: jobId,
    });
  } catch (error) {
    publishTurnLifecycle(eventBus, req.trace_id, provider.id, jobId, {
      type: "trace_terminal",
      outcome: { status: req.signal?.aborted ? "cancelled" : "failed", error: errorText(error) },
    });
    throw error;
  }
  const initial: WorktreeResult = {
    worktree_id: lease.worktree.worktree_id,
    repo_root: lease.worktree.repo_root,
    worktree_path: lease.worktree.worktree_path,
    base_commit: lease.worktree.base_commit,
    kept: true,
  };
  publishTurnLifecycle(eventBus, req.trace_id, provider.id, jobId, {
    type: "trace_worktree", worktree_id: initial.worktree_id,
  });
  try { onWorktree?.(initial); } catch { /* Observation cannot strand a leased workspace. */ }
  let terminal: Extract<TurnLifecycleEvent, { type: "trace_terminal" }> | undefined;
  const executionBus: EventBus = {
    publish(entry) {
      if (entry.event.type === "trace_terminal") terminal = entry.event;
      else eventBus?.publish(entry);
    },
  };
  let result: TurnResult | undefined;
  let failure: unknown;
  let failed = false;
  try {
    req.signal?.throwIfAborted();
    result = await executeInWorkspace(provider, {
      ...req, cwd: lease.worktree.effective_cwd, worktree_id: initial.worktree_id,
    }, onEvent, executionBus, jobId);
  } catch (error) {
    failed = true;
    failure = error;
  }
  let worktree: WorktreeResult;
  try {
    worktree = await lease.complete(req.worktree_cleanup ?? "keep_on_changes");
    if (worktree.cleanup_error) await lease.release().catch(() => undefined);
  } catch (error) {
    // Keep recoverable work and surface the cleanup failure without losing the turn's result.
    worktree = { ...initial, cleanup_error: errorText(error) };
    await lease.release().catch(() => undefined);
  }
  try { onWorktree?.(worktree); } catch { /* Observer error cannot change execution outcome. */ }
  publishTurnLifecycle(eventBus, req.trace_id, provider.id, jobId, terminal ? {
    ...terminal,
    outcome: { ...terminal.outcome, status: req.signal?.aborted ? "cancelled" : terminal.outcome.status },
  } : {
    type: "trace_terminal",
    outcome: { status: req.signal?.aborted ? "cancelled" : "failed", error: errorText(failure) },
  });
  if (failed) throw new WorktreeTurnError(failure, worktree);
  if (!result) throw new WorktreeTurnError(new Error("Provider returned no turn result."), worktree);
  return { ...result, status: req.signal?.aborted ? "cancelled" : result.status, worktree };
}

/** Use the same turn and audit path for both MCP calls and background jobs. */
async function executeInWorkspace(
  provider: AgentProvider,
  req: TurnRequest,
  onEvent?: (event: UnifiedEvent) => void,
  eventBus?: EventBus,
  jobId?: string,
): Promise<TurnResult> {
  const publish = (event: TurnLifecycleEvent) =>
    publishTurnLifecycle(eventBus, req.trace_id, provider.id, jobId, event);
  const onProviderEvent = (event: UnifiedEvent) => {
    if (req.signal?.aborted) return;
    try {
      onEvent?.({ ...event });
    } catch {
      // The provider still needs to finish even if a progress callback fails.
    }
    if (req.trace_id && event.type === "token_usage") return;
    try {
      eventBus?.publish({ provider: provider.id, job_id: jobId, trace_id: req.trace_id, ts: Date.now(), event: { ...event } });
    } catch {
      // Consumer errors must not stop the turn or interfere with its audit.
    }
  };
  const invoke = async () => {
    const startedAt = Date.now();
    let status: TurnTelemetryOutcome["status"] = "failed";
    try {
      const result = await provider.executeTurn(req, onProviderEvent);
      status = result.status;
      return result;
    } finally {
      publish({ type: "trace_audit_return", started_at: startedAt, status: req.signal?.aborted ? "cancelled" : status });
    }
  };

  try {
    checkCapabilities(provider, req);
    req.signal?.throwIfAborted();
    let result;
    if (req.sandbox === "workspace-write") {
      const root = await findGitWorktreeRoot(req.cwd);
      const run = async (): Promise<TurnResult> => {
        req.signal?.throwIfAborted();
        const before = await captureGitSnapshot(req.cwd);
        req.signal?.throwIfAborted();
        let result: TurnResult;
        try {
          result = await invoke();
        } catch (error) {
          throw new AuditedTurnError(error, await finalizeAudit(req.cwd, before));
        }
        return { ...result, git_audit: await finalizeAudit(req.cwd, before) };
      };
      result = root === undefined ? await run() : await withWorktree(root, req.signal, run);
    } else {
      result = await invoke();
    }
    publish({
      type: "trace_terminal",
      outcome: {
        status: req.signal?.aborted ? "cancelled" : result.status,
        result: {
          thread_id: result.thread_id,
          turn_id: result.turn_id,
          model: result.model,
          reasoning_effort: result.reasoning_effort,
          git_audit: result.git_audit,
        },
      },
    });
    return result;
  } catch (error) {
    publish({
      type: "trace_terminal",
      outcome: {
        status: req.signal?.aborted ? "cancelled" : "failed",
        error: errorText(error),
        git_audit: error instanceof AuditedTurnError ? error.gitAudit : undefined,
      },
    });
    throw error;
  }
}

export interface JobManagerOptions {
  maxJobs?: number;
  maxActiveJobs?: number;
  retentionMs?: number;
  shutdownTimeoutMs?: number;
  eventBus?: EventBus;
  worktreeManager?: WorktreeManager;
}

interface Job {
  snapshot: JobSnapshot;
  provider: AgentProvider;
  controller: AbortController;
  startTime: number;
  lastActivityTime: number;
  completion?: Promise<void>;
  detachSignal?: () => void;
}

const MAX_STEPS = 12;
const PROGRESS_BYTES = 640;
const PHASE_NOTES: Record<Phase, string> = {
  connecting: "Connecting to provider.",
  thinking: "Thinking.",
  coding: "Editing files.",
  executing: "Running commands.",
  completed: "Turn completed.",
  failed: "Turn failed.",
};

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer.`);
  }
  return value;
}

function elapsed(job: Job): number {
  return Math.round(performance.now() - job.startTime);
}

export class JobManager {
  readonly eventBus: EventBus;
  readonly worktreeManager: WorktreeManager;
  readonly #jobs = new Map<string, Job>();
  readonly #active = new Set<Job>();
  readonly #maxJobs: number;
  readonly #maxActiveJobs: number;
  readonly #retentionMs: number;
  readonly #shutdownTimeoutMs: number;
  #disposal?: Promise<void>;

  constructor(readonly registry: ProviderRegistry, options: JobManagerOptions = {}) {
    this.#maxJobs = positiveInteger(options.maxJobs ?? 128, "maxJobs");
    this.#maxActiveJobs = positiveInteger(options.maxActiveJobs ?? Math.min(16, this.#maxJobs), "maxActiveJobs");
    if (this.#maxActiveJobs > this.#maxJobs) {
      throw new RangeError("maxActiveJobs must not exceed maxJobs.");
    }
    this.#retentionMs = positiveInteger(options.retentionMs ?? 3_600_000, "retentionMs");
    this.#shutdownTimeoutMs = positiveInteger(options.shutdownTimeoutMs ?? 3_000, "shutdownTimeoutMs");
    this.eventBus = options.eventBus ?? new InMemoryEventBus();
    this.worktreeManager = options.worktreeManager ?? new WorktreeManager();
  }

  start(req: TurnRequest, providerId?: string): JobSnapshot {
    if (this.#disposal) throw new Error("Job manager is closed.");
    const provider = this.registry.get(providerId);
    checkCapabilities(provider, req);
    this.#pruneExpired();
    if (this.#active.size >= this.#maxActiveJobs) {
      throw new Error("Too many active tasks. Try again after a task finishes.");
    }
    if (this.#jobs.size >= this.#maxJobs) this.#evictOldestFinished();

    const nowPerf = performance.now();
    const nowWall = Date.now();
    const job: Job = {
      provider,
      controller: new AbortController(),
      startTime: nowPerf,
      lastActivityTime: nowPerf,
      snapshot: {
        job_id: crypto.randomUUID(),
        provider: provider.id,
        status: "queued",
        thread_id: req.thread_id,
        model: req.model,
        reasoning_effort: req.reasoning_effort,
        progress_note: "Queued.",
        steps: [],
        elapsed_ms: 0,
        created_at: nowWall,
        last_activity_at: nowWall,
        idle_ms: 0,
      },
    };
    this.#jobs.set(job.snapshot.job_id, job);
    this.#active.add(job);
    const input = { ...req, signal: job.controller.signal };
    job.completion = Promise.resolve().then(() => this.#run(job, input));
    const inputSignal = req.signal;
    if (inputSignal) {
      const abort = () => this.#cancel(job);
      inputSignal.addEventListener("abort", abort, { once: true });
      job.detachSignal = () => inputSignal.removeEventListener("abort", abort);
      if (inputSignal.aborted) abort();
    }
    return this.#copy(job);
  }

  status(jobId: string, providerId?: string): JobSnapshot {
    return this.#copy(this.#find(jobId, providerId));
  }

  async cancel(jobId: string, providerId?: string): Promise<JobSnapshot> {
    const job = this.#find(jobId, providerId);
    this.#cancel(job);
    return this.#copy(job);
  }

  dispose(): Promise<void> {
    return this.#disposal ??= Promise.resolve().then(() => this.#dispose());
  }

  #find(jobId: string, providerId: string | undefined): Job {
    this.#pruneExpired();
    const job = this.#jobs.get(jobId);
    if (!job || (providerId !== undefined && providerId !== job.provider.id)) {
      throw new Error(`Unknown job "${jobId}"${providerId === undefined ? "" : ` for provider "${providerId}"`}.`);
    }
    return job;
  }

  #copy(job: Job): JobSnapshot {
    const running = job.snapshot.finished_at === undefined;
    return structuredClone({
      ...job.snapshot,
      elapsed_ms: running ? elapsed(job) : job.snapshot.elapsed_ms,
      idle_ms: running ? Math.max(0, Math.round(performance.now() - job.lastActivityTime)) : 0,
    });
  }

  #pruneExpired(): void {
    const cutoff = Date.now() - this.#retentionMs;
    for (const [id, job] of this.#jobs) {
      const finished = job.snapshot.finished_at;
      if (!this.#active.has(job) && finished !== undefined && finished <= cutoff) this.#jobs.delete(id);
    }
  }

  #evictOldestFinished(): void {
    for (const [id, job] of this.#jobs) {
      if (!this.#active.has(job)) {
        this.#jobs.delete(id);
        return;
      }
    }
  }

  async #run(job: Job, req: TurnRequest): Promise<void> {
    let executing = false;
    try {
      req.signal?.throwIfAborted();
      job.snapshot.status = "running";
      job.snapshot.phase = "connecting";
      job.snapshot.progress_note = PHASE_NOTES.connecting;
      executing = true;
      const result = await executeAuditedTurn(job.provider, req, (event) => this.#onEvent(job, event),
        this.eventBus, job.snapshot.job_id, this.worktreeManager, (worktree) => { job.snapshot.worktree = worktree; });
      job.snapshot.result = result;
      job.snapshot.thread_id = result.thread_id;
      job.snapshot.turn_id = result.turn_id;
      job.snapshot.model = result.model;
      job.snapshot.reasoning_effort = result.reasoning_effort ?? job.snapshot.reasoning_effort;
      if (job.snapshot.finished_at !== undefined) return;
      this.#finish(job, result.status, result.status === "completed" ? "Completed." : "Cancelled.");
    } catch (error) {
      if (!executing) {
        publishTurnLifecycle(this.eventBus, req.trace_id, job.provider.id, job.snapshot.job_id, {
          type: "trace_terminal",
          outcome: { status: req.signal?.aborted ? "cancelled" : "failed", error: errorText(error) },
        });
      }
      if (error instanceof AuditedTurnError || error instanceof WorktreeTurnError) job.snapshot.git_audit = error.gitAudit;
      if (error instanceof WorktreeTurnError) job.snapshot.worktree = error.worktree;
      if (job.snapshot.finished_at !== undefined) return;
      job.snapshot.error = errorText(error);
      this.#finish(job, "failed", "Failed.");
    } finally {
      job.detachSignal?.();
      this.#active.delete(job);
      if (job.snapshot.status === "cancelled") job.snapshot.progress_note = "Cancelled.";
    }
  }

  #onEvent(job: Job, event: UnifiedEvent): void {
    const snapshot = job.snapshot;
    if (snapshot.status !== "running") return;
    job.lastActivityTime = performance.now();
    snapshot.last_activity_at = Date.now();
    switch (event.type) {
      case "phase_change":
        snapshot.phase = event.phase;
        snapshot.progress_note = PHASE_NOTES[event.phase];
        break;
      case "step": {
        const label = truncateUtf8Bytes(event.label, PROGRESS_BYTES);
        snapshot.steps.push({ kind: event.kind, label, ts: event.ts });
        if (snapshot.steps.length > MAX_STEPS) snapshot.steps.shift();
        snapshot.progress_note = label;
        break;
      }
      case "message":
        if (event.text.trim()) snapshot.progress_note = truncateUtf8Bytes(event.text, PROGRESS_BYTES);
        break;
      case "session":
        snapshot.thread_id = event.thread_id;
        if (event.turn_id !== undefined) snapshot.turn_id = event.turn_id;
        if (event.model !== undefined) snapshot.model = event.model;
        if (event.reasoning_effort !== undefined) snapshot.reasoning_effort = event.reasoning_effort;
        break;
      case "token_usage":
        // The full event is available to telemetry consumers.
        break;
    }
  }

  #cancel(job: Job): void {
    const snapshot = job.snapshot;
    if (snapshot.finished_at !== undefined) return;
    const { thread_id: threadId, turn_id: turnId, phase } = snapshot;
    const canInterrupt = snapshot.status === "running" && phase !== "completed" && phase !== "failed"
      && job.provider.capabilities.supportsInterrupt;
    this.#finish(job, "cancelled", "Cancellation requested.");
    if (canInterrupt && threadId !== undefined && turnId !== undefined) {
      void this.#interrupt(job, threadId, turnId);
    }
    job.controller.abort(new DOMException("Task cancelled.", "AbortError"));
  }

  async #interrupt(job: Job, threadId: string, turnId: string): Promise<void> {
    try {
      await job.provider.interrupt(threadId, turnId);
    } catch {
      if (this.#active.has(job)) job.snapshot.progress_note = "Cancellation requested. Provider interrupt failed.";
    }
  }

  #finish(job: Job, status: Extract<JobStatus, "completed" | "failed" | "cancelled">, note: string): void {
    const snapshot = job.snapshot;
    snapshot.status = status;
    if (status !== "cancelled") snapshot.phase = status;
    snapshot.progress_note = note;
    snapshot.elapsed_ms = elapsed(job);
    snapshot.finished_at = Date.now();
  }

  async #dispose(): Promise<void> {
    const active = [...this.#active];
    for (const job of active) this.#cancel(job);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.#shutdownTimeoutMs);
    });
    try {
      await Promise.race([Promise.allSettled(active.map((job) => job.completion)), grace]);
    } finally {
      clearTimeout(timer);
    }
  }
}
