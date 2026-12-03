import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditedTurnError, executeAuditedTurn, JobManager } from "../src/core/job-manager.ts";
import { ProviderRegistry } from "../src/core/registry.ts";
import { InMemoryEventBus } from "../src/core/telemetry-hook.ts";
import type { JobSnapshot, TurnRequest } from "../src/core/types.ts";
import { MockProvider, turnResult } from "./helpers/mock-provider.ts";

const readOnly: TurnRequest = { cwd: tmpdir(), prompt: "read files", sandbox: "read-only" };

async function waitForStatus(
  manager: JobManager, jobId: string, predicate: (snapshot: JobSnapshot) => boolean,
): Promise<JobSnapshot> {
  const deadline = performance.now() + 2_000;
  do {
    const snapshot = manager.status(jobId);
    if (predicate(snapshot)) return snapshot;
    await Bun.sleep(5);
  } while (performance.now() < deadline);
  throw new Error(`Task ${jobId} stayed at status "${manager.status(jobId).status}".`);
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "ignore", stderr: "pipe" });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(stderr);
}

async function gitFixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "agent-job-test-"));
  try {
    await git(root, "init", "-q");
    await Bun.write(join(root, "seed.txt"), "clean\n");
    await git(root, "add", "seed.txt");
    await git(root, "-c", "user.name=Bridge Test", "-c", "user.email=bridge-test@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "--no-verify", "-qm", "seed");
    return root;
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

test("starts immediately, tracks session progress, and keeps only the last 12 steps", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const provider = new MockProvider("codex", async (req, emit) => {
    emit?.({ type: "session", thread_id: "thread-1", turn_id: "turn-1", model: "live-model", reasoning_effort: "high" });
    emit?.({ type: "phase_change", phase: "coding" });
    for (let index = 0; index < 15; index++) emit?.({ type: "step", kind: "file", label: `step ${index}`, ts: index });
    started.resolve();
    await release.promise;
    return turnResult("codex", { ...req, model: "live-model" });
  });
  const alternate = new MockProvider("gemini-cli");
  const registry = new ProviderRegistry(provider.id).register(provider).register(alternate);
  const eventBus = new InMemoryEventBus(4);
  const manager = new JobManager(registry, { eventBus });
  try {
    const queued = manager.start(readOnly);
    expect(queued.status).toBe("queued");
    expect(provider.calls).toHaveLength(0);
    await started.promise;
    const running = manager.status(queued.job_id);
    expect(running).toMatchObject({
      status: "running", phase: "coding", thread_id: "thread-1", turn_id: "turn-1",
      model: "live-model", reasoning_effort: "high", progress_note: "step 14",
    });
    expect(running.steps).toHaveLength(12);
    expect(running.steps[0]?.label).toBe("step 3");
    running.steps.length = 0;
    expect(manager.status(queued.job_id).steps).toHaveLength(12);
    expect(eventBus.snapshot(queued.job_id)).toHaveLength(4);
    expect(eventBus.snapshot(queued.job_id).at(-1)?.event).toMatchObject({ type: "step", label: "step 14" });
    expect(() => manager.status(queued.job_id, alternate.id)).toThrow("Unknown job");

    const alternateJob = manager.start(readOnly, alternate.id);
    const alternateDone = await waitForStatus(manager, alternateJob.job_id, (snapshot) => snapshot.status === "completed");
    expect(alternateDone.result?.provider).toBe(alternate.id);
    release.resolve();
    const completed = await waitForStatus(manager, queued.job_id, (snapshot) => snapshot.status === "completed");
    expect(completed.result).toMatchObject({ provider: provider.id, status: "completed", text: "Mock reply." });
    expect(completed.elapsed_ms).toBeGreaterThanOrEqual(running.elapsed_ms);
  } finally {
    release.resolve();
    await manager.dispose();
    await registry.dispose();
  }
});

test("cancels the specific active turn without resuming progress when it finishes late", async () => {
  const started = Promise.withResolvers<void>();
  const observedAbort = Promise.withResolvers<void>();
  const provider = new MockProvider("codex", async (req, emit) => {
    const abort = () => observedAbort.resolve();
    req.signal?.addEventListener("abort", abort, { once: true });
    emit?.({ type: "session", thread_id: "same-thread", turn_id: "active-turn" });
    started.resolve();
    await observedAbort.promise;
    emit?.({ type: "step", kind: "late", label: "late progress", ts: 1 });
    return { ...turnResult("codex", req), turn_id: "active-turn", status: "cancelled" };
  });
  const registry = new ProviderRegistry(provider.id).register(provider);
  const eventBus = new InMemoryEventBus();
  const manager = new JobManager(registry, { eventBus });
  try {
    const running = manager.start({ ...readOnly, thread_id: "same-thread" });
    await started.promise;
    // This job has the same requested thread ID but has never started a turn.
    const queued = manager.start({ ...readOnly, thread_id: "same-thread" });
    expect((await manager.cancel(queued.job_id)).status).toBe("cancelled");
    expect(provider.calls).toHaveLength(1);
    expect(provider.interrupts).toHaveLength(0);

    const cancelled = await manager.cancel(running.job_id);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.turn_id).toBe("active-turn");
    expect(provider.interrupts).toEqual([{ threadId: "same-thread", turnId: "active-turn" }]);
    await manager.cancel(running.job_id);
    const final = await waitForStatus(manager, running.job_id, (snapshot) => snapshot.result !== undefined);
    expect(provider.interrupts).toHaveLength(1);
    expect(final.result?.status).toBe("cancelled");
    expect(final.steps).toEqual([]);
    expect(eventBus.snapshot(running.job_id).some((entry) => entry.event.type === "step")).toBe(false);
  } finally {
    observedAbort.resolve();
    await manager.dispose();
    await registry.dispose();
  }
});

test("keeps Git audit evidence for synchronous and background provider failures", async () => {
  const root = await gitFixture();
  const provider = new MockProvider("codex", async (req) => {
    await Bun.write(join(root, "seed.txt"), `${req.prompt}\n`);
    throw new Error("provider disconnected");
  });
  const registry = new ProviderRegistry(provider.id).register(provider);
  const manager = new JobManager(registry);
  const request: TurnRequest = { cwd: root, prompt: "after sync", sandbox: "workspace-write" };
  try {
    try {
      await executeAuditedTurn(provider, request);
      throw new Error("expected provider failure");
    } catch (error) {
      expect(error).toBeInstanceOf(AuditedTurnError);
      if (!(error instanceof AuditedTurnError)) throw error;
      expect(error.gitAudit).toMatchObject({ is_git_repo: true, changed_files: ["seed.txt"] });
      expect(error.gitAudit.diff_stat).toContain("seed.txt");
    }
    const queued = manager.start({ ...request, prompt: "after job" });
    const failure = await waitForStatus(manager, queued.job_id, (snapshot) => snapshot.status === "failed");
    expect(failure.error).toBe("provider disconnected");
    expect(failure.git_audit?.changed_files).toEqual(["seed.txt"]);
  } finally {
    await manager.dispose();
    await registry.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps overlapping workspace writers separate across providers and releases a cancelled wait", async () => {
  const root = await gitFixture();
  const nested = join(root, "src");
  await mkdir(nested);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const a = new MockProvider("codex", async (req) => {
    await Bun.write(join(root, "seed.txt"), "from a\n");
    started.resolve();
    await release.promise;
    return turnResult("codex", req);
  });
  const b = new MockProvider("gemini-cli", async (req) => {
    await Bun.write(join(nested, "new.txt"), "from b\n");
    return turnResult("gemini-cli", req);
  });
  const registry = new ProviderRegistry(a.id).register(a).register(b);
  const manager = new JobManager(registry);
  const write: TurnRequest = { cwd: root, prompt: "write", sandbox: "workspace-write" };
  try {
    const first = manager.start(write);
    await started.promise;
    const waiting = manager.start({ ...write, cwd: nested }, b.id);
    await waitForStatus(manager, waiting.job_id, (snapshot) => snapshot.status === "running");
    expect((await manager.cancel(waiting.job_id)).status).toBe("cancelled");
    const third = manager.start({ ...write, cwd: nested }, b.id);
    await waitForStatus(manager, third.job_id, (snapshot) => snapshot.status === "running");
    expect(b.calls).toHaveLength(0);
    release.resolve();
    const one = await waitForStatus(manager, first.job_id, (snapshot) => snapshot.status === "completed");
    const two = await waitForStatus(manager, third.job_id, (snapshot) => snapshot.status === "completed");
    expect(one.result?.git_audit?.changed_files).toEqual(["seed.txt"]);
    expect(two.result?.git_audit?.changed_files).toEqual(["src/new.txt"]);
    expect(b.calls).toHaveLength(1);
    expect(b.interrupts).toEqual([]);
  } finally {
    release.resolve();
    await manager.dispose();
    await registry.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects unsupported turn options and keeps job history bounded", async () => {
  const provider = new MockProvider("codex");
  provider.capabilities.supportedSandboxes = ["read-only"];
  const registry = new ProviderRegistry(provider.id).register(provider);
  const manager = new JobManager(registry, { maxJobs: 1 });
  try {
    expect(() => manager.start({ ...readOnly, sandbox: "workspace-write" })).toThrow("does not support");
    const first = manager.start(readOnly);
    expect(() => manager.start(readOnly)).toThrow("Too many active tasks");
    await waitForStatus(manager, first.job_id, (snapshot) => snapshot.status === "completed");
    const second = manager.start(readOnly);
    expect(() => manager.status(first.job_id)).toThrow("Unknown job");
    expect(second.status).toBe("queued");
  } finally {
    await manager.dispose();
    await registry.dispose();
  }
});
