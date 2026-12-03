import { expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditedTurnError, executeAuditedTurn, JobManager } from "../src/core/job-manager.ts";
import { ProviderRegistry } from "../src/core/registry.ts";
import { InMemoryEventBus } from "../src/core/telemetry-hook.ts";
import type { TelemetryRecord } from "../src/core/telemetry-hook.ts";
import { TraceStore } from "../src/core/trace-store.ts";
import type { BeginTrace } from "../src/core/trace-store.ts";
import type { TurnRequest, UnifiedEvent } from "../src/core/types.ts";
import { MockProvider, turnResult } from "./helpers/mock-provider.ts";

async function withFixture(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "mcp-traces-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function git(root: string, ...args: string[]): void {
  const process = Bun.spawnSync([
    "git", "-c", "user.name=Trace Test", "-c", "user.email=trace-test@example.invalid",
    "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${join(root, ".disabled-hooks")}`, ...args,
  ], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (process.exitCode !== 0) throw new Error(process.stderr.toString());
}

function input(cwd: string, options: Partial<BeginTrace> = {}): BeginTrace {
  return { cwd, prompt: "Check the workspace.", tool: "agent_ask", provider: "codex", sandbox: "read-only", ...options };
}

function emit(store: TraceStore, traceId: string, provider: string, event: TelemetryRecord["event"], ts = Date.now()) {
  return store.record({ provider, trace_id: traceId, ts, event });
}

test("groups Git roots, provider-scoped sessions and multiple turns with live stages and bounded steps", () => withFixture(async (root) => {
  const project = join(root, "repo");
  const child = join(project, "feature");
  const other = join(root, "other");
  await mkdir(child, { recursive: true });
  await mkdir(other);
  git(project, "init", "-q");
  const store = new TraceStore({ filePath: null });
  const first = await store.begin(input(child));
  let snapshot = await store.getTraceSnapshot();
  expect(snapshot.active_traces[0]).toMatchObject({
    trace_id: first, session_key: first, project_path: await realpath(project), active_stage: "mcp_prepare",
    stages: { agy_dispatch: { status: "done" }, mcp_prepare: { status: "active" }, cli_execute: { status: "pending" } },
  });

  emit(store, first, "codex", { type: "session", thread_id: "same-thread", turn_id: "first", model: "mock-codex", reasoning_effort: "high" });
  for (let index = 0; index < 16; index++) {
    emit(store, first, "codex", { type: "step", kind: "read", label: `step ${index}`, ts: Date.now() });
  }
  const usage: UnifiedEvent = {
    type: "token_usage", input_tokens: 100, cached_input_tokens: 5, output_tokens: 10,
    reasoning_output_tokens: 5, total_tokens: 110,
  };
  emit(store, first, "codex", usage);
  emit(store, first, "codex", { type: "message", is_final: true, text: "unpersisted result body" });
  const now = Date.now();
  emit(store, first, "codex", { type: "trace_audit_return", status: "completed", started_at: now }, now);
  snapshot = await store.getTraceSnapshot();
  expect(snapshot.active_traces[0]).toMatchObject({
    session_key: "codex:same-thread", active_stage: "audit_return",
    stages: { mcp_prepare: { status: "done" }, cli_execute: { status: "done" }, audit_return: { status: "active" } },
  });
  expect(snapshot.active_traces[0]?.steps).toHaveLength(12);
  expect(snapshot.active_traces[0]?.steps[0]?.label).toBe("step 4");
  await store.finish(first, { status: "completed", git_audit: { is_git_repo: true, changed_files: ["one.ts"], diff_stat: "one.ts | 1 +" } });

  const second = await store.begin(input(project, { thread_id: "same-thread" }));
  await store.finish(second, { status: "completed", git_audit: { is_git_repo: true, changed_files: ["two.ts", "one.ts"], diff_stat: "two.ts | 2 +-" } });
  const third = await store.begin(input(child, { provider: "claude-code", thread_id: "same-thread" }));
  await store.finish(third, { status: "failed", error: "mock failure" });
  const last = await store.begin(input(other));
  store.bindJob(last, "running-job");
  await Bun.sleep(3);

  snapshot = await store.getTraceSnapshot();
  expect(snapshot.active_traces[0]).toMatchObject({ trace_id: last, job_id: "running-job", project_path: await realpath(other) });
  expect(snapshot.active_traces[0]?.elapsed_ms).toBeGreaterThan(0);
  expect(snapshot.summary).toMatchObject({
    active_count: 1, session_count: 3, turn_count: 4, project_count: 2,
    provider_counts: { codex: 3, "claude-code": 1 }, success_rate: 2 / 3,
  });
  expect(snapshot.projects.find((row) => row.project_name === "repo")).toMatchObject({
    session_count: 2, providers: ["claude-code", "codex"], changed_files: ["two.ts", "one.ts"],
  });
  const codex = snapshot.sessions.find((session) => session.session_key === "codex:same-thread");
  expect(codex).toMatchObject({ turn_count: 2, model: "mock-codex", status: "completed" });
  expect(codex?.turns.every((turn) => Object.values(turn.stages).every((stage) => stage.status === "done"))).toBe(true);
  expect(snapshot.sessions.find((session) => session.session_key === "claude-code:same-thread")?.turns[0])
    .toMatchObject({ status: "failed", stages: { mcp_prepare: { status: "failed" }, cli_execute: { status: "pending" } } });
  expect(JSON.stringify(snapshot)).not.toMatch(/(?:total_tokens|unpersisted result body)/);

  const scoped = await store.getTraceSnapshot({ project_path: project, provider: "codex", limit: 1 });
  expect(scoped.sessions).toHaveLength(1);
  expect(scoped.sessions[0]).toMatchObject({ turn_count: 2, turns_truncated: true, turns: [{ trace_id: second }] });
  expect(scoped.summary).toMatchObject({ project_count: 1, session_count: 1, turn_count: 2, active_count: 0 });
  expect(scoped.pagination).toEqual({ offset: 0, limit: 1, total_turns: 2, returned_turns: 1, has_more: true });
  const older = await store.getTraceSnapshot({ session_key: "codex:same-thread", status: "completed", limit: 1, offset: 1 });
  expect(older.sessions[0]?.turns[0]?.trace_id).toBe(first);
  expect(older.pagination.has_more).toBe(false);
  const failures = await store.getTraceSnapshot({ status: "failed" });
  expect(failures.sessions.map((session) => session.session_key)).toEqual(["claude-code:same-thread"]);
}));

test("persists worktree identity while isolated turns remain grouped under their original project", () => withFixture(async (root) => {
  const project = join(root, "source");
  const cwd = join(project, "src");
  const filePath = join(root, "traces.jsonl");
  await mkdir(cwd, { recursive: true });
  git(project, "init", "-q");
  const store = new TraceStore({ filePath });
  const traceId = await store.begin(input(cwd, {
    tool: "agent_start_task", sandbox: "workspace-write", isolated_worktree: true,
  }));

  expect((await store.getTraceSnapshot()).active_traces[0]).toMatchObject({
    isolated_worktree: true, project_path: await realpath(project), cwd: await realpath(cwd),
  });

  emit(store, traceId, "codex", { type: "trace_worktree", worktree_id: "wt_live" });
  emit(store, traceId, "codex", { type: "session", thread_id: "codex-thread", turn_id: "codex-turn" });
  const restored = await store.begin(input(cwd, {
    provider: "claude-code", tool: "agent_run_task", sandbox: "workspace-write", worktree_id: "wt_reused",
  }));
  expect((await store.getTraceSnapshot()).active_traces.map((trace) => trace.worktree_id).sort())
    .toEqual(["wt_live", "wt_reused"]);
  await store.finish(traceId, { status: "completed" });
  await store.finish(restored, { status: "completed" });

  const reopened = await new TraceStore({ filePath }).getTraceSnapshot();
  expect(reopened.summary).toMatchObject({ project_count: 1, session_count: 2, turn_count: 2 });
  expect(reopened.projects[0]?.project_path).toBe(await realpath(project));
  for (const [provider, id] of [["codex", "wt_live"], ["claude-code", "wt_reused"]]) {
    const session = reopened.sessions.find((entry) => entry.provider === provider);
    expect(session).toMatchObject({
      isolated_worktree: true, worktree_id: id,
      turns: [{ isolated_worktree: true, worktree_id: id, project_path: await realpath(project) }],
    });
  }
}));

test("persists valid terminal rows, refreshes changed files, repairs a partial row and rotates history", () => withFixture(async (root) => {
  const filePath = join(root, "telemetry", "traces.jsonl");
  const writer = new TraceStore({ filePath, maxRecords: 3 });
  const reader = new TraceStore({ filePath, maxRecords: 3 });
  const complete = async (id: string) => {
    const traceId = await writer.begin(input(root, { thread_id: id, prompt: `short intro ${"超".repeat(300)} no full prompt` }));
    await writer.finish(traceId, {
      status: "completed",
      result: { thread_id: id, turn_id: id, model: "mock-model", git_audit: { is_git_repo: false, changed_files: [], diff_stat: "" } },
    });
    return traceId;
  };
  await complete("one");
  expect((await reader.getTraceSnapshot()).summary.turn_count).toBe(1);
  await appendFile(filePath, '{"partial":');
  expect((await reader.getTraceSnapshot()).summary.turn_count).toBe(1);
  await complete("two");
  await Promise.all([complete("three"), complete("four"), complete("five")]);
  await writer.flush();

  const raw = await readFile(filePath, "utf8");
  expect(raw.trim().split("\n")).toHaveLength(3);
  expect(raw).not.toMatch(/partial|no full prompt|token_usage/);
  const reopened = await reader.getTraceSnapshot();
  expect(reopened.summary.turn_count).toBe(3);
  expect(reopened.sessions.map((session) => session.thread_id).sort()).toEqual(["five", "four", "three"]);
  const active = await writer.begin(input(root));
  await writer.clearHistory();
  expect(await readFile(filePath, "utf8")).toBe("");
  expect((await reader.getTraceSnapshot()).summary.turn_count).toBe(0);
  expect((await writer.getTraceSnapshot()).active_traces[0]?.trace_id).toBe(active);
}));

test("captures actual workspace Git audit and failed CLI stage through provider-independent callbacks", () => withFixture(async (root) => {
  git(root, "init", "-q");
  await writeFile(join(root, "tracked.txt"), "clean\n");
  git(root, "add", "tracked.txt");
  git(root, "commit", "-qm", "baseline");
  const store = new TraceStore({ filePath: null });
  const bus = new InMemoryEventBus();
  bus.addSink(store);
  const mock = new MockProvider("codex", async (request, onEvent) => {
    onEvent?.({ type: "session", thread_id: "bridge", turn_id: "one", model: "mock-model" });
    onEvent?.({ type: "phase_change", phase: "coding" });
    await writeFile(join(root, "tracked.txt"), request.prompt);
    if (request.prompt === "fail") throw new Error("CLI failed");
    return { ...turnResult("codex", request), thread_id: "bridge", turn_id: "one" };
  });
  const first = await store.begin(input(root, { tool: "agent_run_task", sandbox: "workspace-write" }));
  const request: TurnRequest = { prompt: "edit", cwd: root, sandbox: "workspace-write", trace_id: first };
  const outcome = await executeAuditedTurn(mock, request, undefined, bus);
  expect((await store.getTraceSnapshot()).active_traces[0]?.active_stage).toBe("audit_return");
  await store.finish(first, { status: outcome.status, result: outcome });
  const second = await store.begin(input(root, { tool: "agent_run_task", sandbox: "workspace-write", thread_id: "bridge" }));
  await executeAuditedTurn(mock, { ...request, prompt: "fail", trace_id: second }, undefined, bus).then(
    () => { throw new Error("Expected CLI failure."); },
    async (error: unknown) => {
      if (!(error instanceof AuditedTurnError)) throw error;
      await store.finish(second, { status: "failed", error: error.message, git_audit: error.gitAudit });
    },
  );
  const rows = (await store.getTraceSnapshot()).sessions[0]?.turns;
  expect(rows).toHaveLength(2);
  expect(rows?.find((row) => row.trace_id === first)).toMatchObject({
    status: "completed", changed_files: ["tracked.txt"],
    stages: { cli_execute: { status: "done" }, audit_return: { status: "done" } },
  });
  expect(rows?.find((row) => row.trace_id === second)).toMatchObject({
    status: "failed", changed_files: ["tracked.txt"], error: "CLI failed",
    stages: { cli_execute: { status: "failed" }, audit_return: { status: "done" } },
  });
}));

test("records a queued cancellation before contacting a provider and ignores unrelated events", () => withFixture(async (root) => {
  const store = new TraceStore({ filePath: null });
  const bus = new InMemoryEventBus();
  bus.addSink(store);
  const mock = new MockProvider("codex");
  const registry = new ProviderRegistry().register(mock);
  const jobs = new JobManager(registry, { eventBus: bus });
  try {
    const traceId = await store.begin(input(root, { tool: "agent_start_task" }));
    bus.publish({ provider: "codex", ts: Date.now(), event: { type: "session", thread_id: "outside-mcp" } });
    const job = jobs.start({ prompt: "would run", sandbox: "read-only", cwd: root, trace_id: traceId }, "codex");
    store.bindJob(traceId, job.job_id);
    await jobs.cancel(job.job_id);
    await jobs.dispose();
    const result = await store.getTraceSnapshot();
    expect(mock.calls).toHaveLength(0);
    expect(result.active_traces).toHaveLength(0);
    expect(result.latest_trace).toMatchObject({
      trace_id: traceId, session_key: traceId, job_id: job.job_id, status: "cancelled",
      stages: { mcp_prepare: { status: "cancelled" }, cli_execute: { status: "pending" } },
    });
    expect(result.sessions).toHaveLength(1);
  } finally {
    await jobs.dispose();
    await registry.dispose();
  }
}));

test("concurrent bridge processes recover an orphaned writer lock and compact without dropping extra rows", () => withFixture(async (root) => {
  const filePath = join(root, "shared.jsonl");
  const orphan = Bun.spawn([process.execPath, "-e", ""]);
  await orphan.exited;
  const lockDir = `${filePath}.lock`;
  await mkdir(lockDir);
  await writeFile(join(lockDir, `${orphan.pid}-${crypto.randomUUID()}`), "");

  const source = `
    import { TraceStore } from ${JSON.stringify(new URL("../src/core/trace-store.ts", import.meta.url).href)};
    const [filePath, cwd, prefix] = process.argv.slice(1);
    const traceStore = new TraceStore({ filePath, maxRecords: 7 });
    for (let i = 0; i < 4; i++) {
      const id = await traceStore.begin({ tool: "agent_ask", provider: "codex", thread_id: prefix + i, cwd, prompt: prefix + i, sandbox: "read-only" });
      await traceStore.finish(id, { status: "completed" });
    }
    await traceStore.flush();
  `;
  const children = ["A", "B"].map((prefix) => Bun.spawn(
    [process.execPath, "-e", source, filePath, root, prefix],
    { stdout: "pipe", stderr: "pipe" },
  ));
  await Promise.all(children.map(async (child) => {
    const [code, diagnostics] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(diagnostics).toBe("");
    expect(code).toBe(0);
  }));
  const snapshot = await new TraceStore({ filePath }).getTraceSnapshot();
  expect(snapshot.summary.turn_count).toBe(7);
  expect(snapshot.summary.session_count).toBe(7);
  expect(snapshot.sessions.some((row) => row.thread_id?.startsWith("A"))).toBe(true);
  expect(snapshot.sessions.some((row) => row.thread_id?.startsWith("B"))).toBe(true);
}));

test("retains completed traces in memory when the configured file cannot be written", () => withFixture(async (root) => {
  const parentFile = join(root, "not-a-directory");
  await writeFile(parentFile, "fixture");
  const store = new TraceStore({ filePath: join(parentFile, "trace.jsonl") });
  const id = await store.begin(input(root));
  await store.finish(id, { status: "completed" });
  expect((await store.getTraceSnapshot()).latest_trace).toMatchObject({ trace_id: id, status: "completed" });
  expect(await readFile(parentFile, "utf8")).toBe("fixture");
}));

test("bounds large snapshot detail and project payloads without changing the retained totals", () => withFixture(async (root) => {
  const filePath = join(root, "large.jsonl");
  const store = new TraceStore({ filePath });
  await store.finish(await store.begin(input(root)), { status: "completed" });
  const template: object = JSON.parse(await readFile(filePath, "utf8"));
  const count = 420;
  const rows = Array.from({ length: count }, (_, index) => {
    const path = join(root, `project-${index}-${"a".repeat(3_800)}`);
    return JSON.stringify({
      ...template,
      trace_id: `trace-${index}`,
      session_key: `codex:thread-${index}`,
      thread_id: `thread-${index}`,
      project_path: path,
      project_name: `Project ${index}`,
      cwd: path,
      diff_stat: "d".repeat(4_096),
      changed_files: [`one-${"x".repeat(4_000)}`, `two-${"x".repeat(4_000)}`],
    });
  });
  await writeFile(filePath, rows.join("\n") + "\n");
  const snapshot = await store.getTraceSnapshot({ limit: 500 });
  expect(snapshot.summary).toMatchObject({ turn_count: count, project_count: count, session_count: count });
  expect(snapshot.pagination).toMatchObject({ total_turns: count, has_more: true });
  expect(snapshot.pagination.returned_turns).toBeGreaterThan(0);
  expect(snapshot.projects_truncated).toBe(true);
  expect(snapshot.projects.some((project) => project.changed_files_truncated)).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(6 * 1024 * 1024);
}));
