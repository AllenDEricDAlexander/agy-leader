import { expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { JobManager } from "../src/core/job-manager.ts";
import { ProviderRegistry } from "../src/core/registry.ts";
import { TraceStore } from "../src/core/trace-store.ts";
import { WorktreeManager } from "../src/core/worktree.ts";
import { createMcpServer } from "../src/mcp/server.ts";
import { MockProvider, turnResult } from "./helpers/mock-provider.ts";

type Fields = Record<string, unknown>;

function object(value: unknown, description: string): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected ${description} to be an object`);
  }
  return value as Fields;
}

function string(value: unknown, description: string): string {
  if (typeof value !== "string" || !value) throw new Error(`Expected ${description} to be a nonempty string`);
  return value;
}

function worktree(value: Fields): Fields {
  return object(value.worktree, "task worktree");
}

async function call(client: Client, name: string, args: Fields = {}) {
  return CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
}

async function tool(client: Client, name: string, args?: Fields): Promise<Fields> {
  const result = await call(client, name, args);
  if (result.isError) throw new Error(`${name} failed: ${JSON.stringify(result.structuredContent ?? result.content)}`);
  return object(result.structuredContent, `${name} result`);
}

async function status(client: Client, started: Fields): Promise<Fields> {
  const args = { job_id: string(started.job_id, "job ID") };
  const deadline = performance.now() + 7_000;
  while (performance.now() < deadline) {
    const result = await tool(client, "agent_task_status", args);
    if (result.status !== "queued" && result.status !== "running") return result;
    await Bun.sleep(15);
  }
  throw new Error(`Job ${args.job_id} did not finish`);
}

async function manage(client: Client, action: "list" | "diff" | "apply" | "cleanup", params: Fields = {}) {
  return tool(client, "agent_manage_worktrees", { action, ...params });
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const child = Bun.spawn(["git", "-c", "core.fsmonitor=false", "-C", cwd, ...args], {
    env, stdout: "pipe", stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout;
}

async function withFixture(
  providers: MockProvider[],
  run: (client: Client, repo: string, temp: string, manager: WorktreeManager) => Promise<void>,
) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "mcp-worktree-e2e-")));
  const repo = join(temp, "repo");
  const worktreeManager = new WorktreeManager({ baseDir: join(temp, "sandboxes") });
  const registry = new ProviderRegistry("codex");
  for (const provider of providers) registry.register(provider);
  const jobs = new JobManager(registry, { worktreeManager });
  const traceStore = new TraceStore({ filePath: null });
  const server = createMcpServer(registry, jobs, { traceStore, worktreeManager });
  const client = new Client({ name: "worktree-integration", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await mkdir(join(repo, "modules"), { recursive: true });
    await git(repo, "init", "-q");
    await git(repo, "config", "core.hooksPath", join(temp, "no-hooks"));
    await git(repo, "config", "core.autocrlf", "false");
    await writeFile(join(repo, "modules", "alpha.txt"), "baseline alpha\n");
    await writeFile(join(repo, "modules", "beta.txt"), "baseline beta\n");
    await writeFile(join(repo, "separate.txt"), "baseline separate\n");
    await git(repo, "add", "--", ".");
    await git(repo, "-c", "user.name=Worktree Test", "-c", "user.email=worktree-test@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "-qm", "Baseline");

    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await run(client, repo, temp, worktreeManager);
  } finally {
    await client.close();
    await server.close();
    await jobs.dispose();
    await registry.dispose();
    await traceStore.flush();
    await rm(temp, { recursive: true, force: true });
  }
}

function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  if (!signal || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

async function within<T>(promise: Promise<T>, milliseconds: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("MCP runs two providers in parallel worktrees, reviews added files, and safely applies or rejects a patch", async () => {
  const bothRunning = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const arrivals = new Set<string>();
  function writer(provider: string, path: string, newPath: string) {
    return new MockProvider(provider, async (req, emit) => {
      const result = turnResult(provider, req);
      emit?.({ type: "session", thread_id: result.thread_id, turn_id: result.turn_id, model: result.model });
      await writeFile(join(req.cwd, path), `edit from ${provider}\n`);
      await writeFile(join(req.cwd, newPath), `new from ${provider}\n`);
      arrivals.add(provider);
      if (arrivals.size === 2) bothRunning.resolve();
      await Promise.race([release.promise, waitForAbort(req.signal)]);
      return result;
    });
  }
  const codex = writer("codex", "alpha.txt", "alpha added.txt");
  const claude = writer("claude-code", "beta.txt", "beta added.txt");
  await withFixture([codex, claude], async (client, repo) => {
    const cwd = join(repo, "modules");
    const head = (await git(repo, "rev-parse", "HEAD")).trim();
    await writeFile(join(repo, "separate.txt"), "user staged change\n");
    await git(repo, "add", "--", "separate.txt");
    const userIndex = await git(repo, "diff", "--cached");

    const args = { cwd, isolate_worktree: true, prompt: "Implement an isolated module change." };
    const [first, second] = await Promise.all([
      tool(client, "agent_start_task", { ...args, provider: "codex" }),
      tool(client, "agent_start_task", { ...args, provider: "claude-code" }),
    ]);
    try {
      await within(bothRunning.promise, 6_000, "Both isolated providers did not enter execution together");
      expect(arrivals.size).toBe(2);
      const codexCwd = string(codex.calls[0]?.cwd, "Codex effective cwd");
      const claudeCwd = string(claude.calls[0]?.cwd, "Claude effective cwd");
      expect(codexCwd).not.toBe(claudeCwd);
      expect(codexCwd).not.toBe(cwd);
      expect(claudeCwd).not.toBe(cwd);
      expect(basename(codexCwd)).toBe("modules");
      expect(basename(claudeCwd)).toBe("modules");
      expect(await readFile(join(codexCwd, "beta.txt"), "utf8")).toBe("baseline beta\n");
      expect(await readFile(join(claudeCwd, "alpha.txt"), "utf8")).toBe("baseline alpha\n");
      expect(await readFile(join(codexCwd, "..", "separate.txt"), "utf8")).toBe("baseline separate\n");
      expect(await readFile(join(cwd, "alpha.txt"), "utf8")).toBe("baseline alpha\n");
      expect(await readFile(join(cwd, "beta.txt"), "utf8")).toBe("baseline beta\n");

      const traces = await tool(client, "agent_app_traces");
      const active = traces.active_traces;
      expect(active).toHaveLength(2);
      expect(active).toEqual(expect.arrayContaining([
        expect.objectContaining({ provider: "codex", project_path: repo, isolated_worktree: true, worktree_id: expect.any(String) }),
        expect.objectContaining({ provider: "claude-code", project_path: repo, isolated_worktree: true, worktree_id: expect.any(String) }),
      ]));
    } finally {
      release.resolve();
    }

    const [codexJob, claudeJob] = await Promise.all([status(client, first), status(client, second)]);
    expect(codexJob.status).toBe("completed");
    expect(claudeJob.status).toBe("completed");
    const codexResult = object(codexJob.result, "Codex turn result");
    const claudeResult = object(claudeJob.result, "Claude turn result");
    const alpha = worktree(codexResult);
    const beta = worktree(claudeResult);
    const alphaId = string(alpha.worktree_id, "Codex worktree ID");
    const betaId = string(beta.worktree_id, "Claude worktree ID");
    expect(alphaId).not.toBe(betaId);
    expect(alpha).toMatchObject({ repo_root: repo, base_commit: head, kept: true });
    expect(beta).toMatchObject({ repo_root: repo, base_commit: head, kept: true });
    expect(codexResult.git_audit).toMatchObject({ changed_files: ["modules/alpha added.txt", "modules/alpha.txt"] });
    expect(claudeResult.git_audit).toMatchObject({ changed_files: ["modules/beta added.txt", "modules/beta.txt"] });

    const listed = await manage(client, "list");
    expect(listed.worktrees).toEqual(expect.arrayContaining([
      expect.objectContaining({ worktree_id: alphaId, repo_root: repo, exists: true, dirty_files: 2 }),
      expect.objectContaining({ worktree_id: betaId, repo_root: repo, exists: true, dirty_files: 2 }),
    ]));
    const patch = await manage(client, "diff", { worktree_id: alphaId });
    expect(patch.changed_files).toEqual(expect.arrayContaining(["modules/alpha.txt", "modules/alpha added.txt"]));
    expect(patch.diff).toContain("+new from codex");
    expect(patch.diff).toContain("+edit from codex");

    expect(await manage(client, "apply", { worktree_id: alphaId })).toMatchObject({ applied: true, kept: false });
    expect(await readFile(join(cwd, "alpha.txt"), "utf8")).toBe("edit from codex\n");
    expect(await readFile(join(cwd, "alpha added.txt"), "utf8")).toBe("new from codex\n");
    expect(await git(repo, "diff", "--cached")).toBe(userIndex);
    await expect(lstat(string(alpha.worktree_path, "removed worktree path"))).rejects.toMatchObject({ code: "ENOENT" });

    await writeFile(join(cwd, "beta.txt"), "user conflicting content\n");
    const mainStatus = await git(repo, "status", "--porcelain=v1", "-uall");
    const mainDiff = await git(repo, "diff", "--");
    const conflict = await call(client, "agent_manage_worktrees", { action: "apply", worktree_id: betaId });
    expect(conflict.isError).toBe(true);
    expect(await git(repo, "status", "--porcelain=v1", "-uall")).toBe(mainStatus);
    expect(await git(repo, "diff", "--")).toBe(mainDiff);
    expect(await git(repo, "diff", "--cached")).toBe(userIndex);
    expect(await Bun.file(join(cwd, "beta added.txt")).exists()).toBe(false);
    expect(await readFile(join(cwd, "beta.txt"), "utf8")).toBe("user conflicting content\n");

    expect((await manage(client, "cleanup", { all: true })).removed).toContain(betaId);
    expect((await manage(client, "list")).worktrees).toEqual([]);
  });
}, 20_000);

test("MCP keeps a worktree across resumed turns and honors both cleanup policies", async () => {
  const provider = new MockProvider("codex", async (req) => {
    if (req.prompt === "fail before editing") throw new Error("Mock failure before edit");
    if (req.prompt !== "inspect") await writeFile(join(req.cwd, "alpha.txt"), `${req.prompt}\n`);
    if (req.prompt === "fail after editing") throw new Error("Mock failure after edit");
    return turnResult("codex", req);
  });
  await withFixture([provider], async (client, repo) => {
    const cwd = join(repo, "modules");
    const base = { cwd, isolate_worktree: true };
    const empty = worktree(await tool(client, "agent_run_task", { ...base, prompt: "inspect" }));
    expect(empty.kept).toBe(false);
    expect((await manage(client, "list")).worktrees).toEqual([]);

    const failedClean = await call(client, "agent_run_task", { ...base, prompt: "fail before editing" });
    expect(failedClean.isError).toBe(true);
    expect(worktree(object(failedClean.structuredContent, "failed clean run")).kept).toBe(false);
    const failedDirty = await call(client, "agent_run_task", { ...base, prompt: "fail after editing" });
    expect(failedDirty.isError).toBe(true);
    const failedWorktree = worktree(object(failedDirty.structuredContent, "failed dirty run"));
    expect(failedWorktree.kept).toBe(true);
    const failedId = string(failedWorktree.worktree_id, "failed worktree ID");
    expect((await manage(client, "diff", { worktree_id: failedId })).diff).toContain("+fail after editing");
    await manage(client, "cleanup", { worktree_id: failedId });

    const first = await tool(client, "agent_run_task", { ...base, prompt: "first change" });
    const original = worktree(first);
    expect(original.kept).toBe(true);
    const id = string(original.worktree_id, "original worktree ID");
    const threadId = string(first.thread_id, "original thread ID");
    const next = await tool(client, "agent_run_task", {
      cwd, prompt: "revised change", thread_id: threadId, worktree_id: id,
    });
    expect(next.thread_id).toBe(threadId);
    expect(worktree(next)).toMatchObject({ worktree_id: id, worktree_path: original.worktree_path, kept: true });
    expect((await manage(client, "diff", { worktree_id: id })).diff).toContain("+revised change");

    const discarded = await tool(client, "agent_start_task", {
      ...base, prompt: "temporary change", worktree_cleanup: "always",
    });
    const finish = await status(client, discarded);
    expect(finish.status).toBe("completed");
    const discardedResult = object(finish.result, "discarded task result");
    expect(worktree(discardedResult).kept).toBe(false);
    expect(discardedResult.git_audit).toMatchObject({ changed_files: ["modules/alpha.txt"] });

    const kept = await tool(client, "agent_run_task", {
      ...base, prompt: "inspect", worktree_cleanup: "keep",
    });
    const keptId = string(worktree(kept).worktree_id, "kept empty worktree ID");
    expect(worktree(kept).kept).toBe(true);
    expect((await manage(client, "cleanup", { worktree_id: keptId })).removed).toEqual([keptId]);
    expect((await manage(client, "cleanup", { all: true })).removed).toContain(id);
    expect(await readFile(join(cwd, "alpha.txt"), "utf8")).toBe("baseline alpha\n");
  });
}, 20_000);

test("MCP rejects integration or cleanup of an active worktree, then preserves cancelled edits", async () => {
  const ready = Promise.withResolvers<void>();
  const codex = new MockProvider("codex", async (req, emit) => {
    const result = turnResult("codex", req);
    emit?.({ type: "session", thread_id: result.thread_id, turn_id: result.turn_id });
    await writeFile(join(req.cwd, "alpha.txt"), "partial edit\n");
    ready.resolve();
    await waitForAbort(req.signal);
    return { ...result, status: "cancelled" };
  });
  await withFixture([codex], async (client, repo) => {
    const start = await tool(client, "agent_start_task", { cwd: join(repo, "modules"), prompt: "edit until cancellation", isolate_worktree: true });
    await within(ready.promise, 5_000, "Isolated task never started");
    const listed = await manage(client, "list");
    if (!Array.isArray(listed.worktrees)) throw new Error("Expected worktree list");
    const active = object(listed.worktrees[0], "active worktree entry");
    const id = string(active.worktree_id, "active worktree ID");
    expect(active.active).toBe(true);
    for (const action of ["diff", "apply", "cleanup"]) {
      const refused = await call(client, "agent_manage_worktrees", { action, worktree_id: id });
      expect(refused.isError).toBe(true);
    }

    const cancelled = await tool(client, "agent_cancel_task", { job_id: start.job_id });
    expect(cancelled.status).toBe("cancelled");
    const deadline = performance.now() + 5_000;
    let listedAfter: Fields | undefined;
    while (performance.now() < deadline) {
      const value = await manage(client, "list");
      if (Array.isArray(value.worktrees) && value.worktrees.length === 1) {
        const entry = object(value.worktrees[0], "cancelled worktree entry");
        if (!entry.active) { listedAfter = entry; break; }
      }
      await Bun.sleep(15);
    }
    expect(listedAfter).toMatchObject({ worktree_id: id, dirty_files: 1, exists: true });
    expect((await manage(client, "diff", { worktree_id: id })).diff).toContain("+partial edit");
    expect(await readFile(join(repo, "modules", "alpha.txt"), "utf8")).toBe("baseline alpha\n");
    expect((await manage(client, "cleanup", { worktree_id: id })).removed).toContain(id);
  });
}, 15_000);

test("cancelling an MCP apply while the target checkout is occupied leaves it untouched", async () => {
  const mainWriterEntered = Promise.withResolvers<void>();
  const releaseMainWriter = Promise.withResolvers<void>();
  const codex = new MockProvider("codex", async (req) => {
    if (req.prompt === "prepare reviewable edit") {
      await writeFile(join(req.cwd, "alpha.txt"), "patch to apply\n");
    } else if (req.prompt === "occupy target") {
      mainWriterEntered.resolve();
      await Promise.race([releaseMainWriter.promise, waitForAbort(req.signal)]);
    }
    return turnResult("codex", req);
  });
  await withFixture([codex], async (client, repo, _temp, manager) => {
    const cwd = join(repo, "modules");
    const prepared = await tool(client, "agent_run_task", { cwd, prompt: "prepare reviewable edit", isolate_worktree: true });
    const id = string(worktree(prepared).worktree_id, "worktree to apply");
    const writer = await tool(client, "agent_start_task", { cwd, prompt: "occupy target" });
    const inspected = Promise.withResolvers<void>();
    const controller = new AbortController();
    const originalList = manager.list.bind(manager);
    const lookup = spyOn(manager, "list").mockImplementation(async () => {
      const rows = await originalList();
      inspected.resolve();
      return rows;
    });

    try {
      await within(mainWriterEntered.promise, 5_000, "Main checkout writer did not acquire its workspace");
      const apply = client.callTool({
        name: "agent_manage_worktrees", arguments: { action: "apply", worktree_id: id },
      }, undefined, { signal: controller.signal });
      const outcome = apply.then(() => "completed", () => "cancelled");
      await within(inspected.promise, 5_000, "Apply did not look up its managed checkout");
      // Give the MCP handler a turn to enqueue on the held workspace lock.
      await Bun.sleep(0);
      controller.abort();
      expect(await outcome).toBe("cancelled");
    } finally {
      controller.abort();
      lookup.mockRestore();
      releaseMainWriter.resolve();
    }

    expect(await status(client, writer)).toMatchObject({ status: "completed" });
    // A later write turn acts as a fence for any uninterruptible apply already in the queue.
    await tool(client, "agent_run_task", { cwd, prompt: "finish workspace queue" });
    expect(await readFile(join(cwd, "alpha.txt"), "utf8")).toBe("baseline alpha\n");
    expect((await manage(client, "diff", { worktree_id: id })).diff).toContain("+patch to apply");
    expect((await manage(client, "cleanup", { worktree_id: id })).removed).toContain(id);
  });
}, 15_000);

test("MCP refuses worktree isolation outside Git or without a committed HEAD", async () => {
  const codex = new MockProvider("codex");
  await withFixture([codex], async (client, _repo, temp) => {
    const directory = join(temp, "plain");
    const unborn = join(temp, "unborn");
    await mkdir(directory);
    await mkdir(unborn);
    await git(unborn, "init", "-q");
    for (const [cwd, message] of [[directory, /git|repository/i], [unborn, /HEAD|commit/i]] as const) {
      const result = await call(client, "agent_run_task", { cwd, isolate_worktree: true, prompt: "impossible setup" });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.structuredContent ?? result.content)).toMatch(message);
    }
    const background = await tool(client, "agent_start_task", {
      cwd: unborn, isolate_worktree: true, prompt: "invalid background workspace",
    });
    expect(await status(client, background)).toMatchObject({ status: "failed" });
    const traceSnapshot = await tool(client, "agent_app_traces");
    expect(traceSnapshot.active_traces).toEqual([]);
    expect(traceSnapshot.latest_trace).toMatchObject({
      trace_id: background.trace_id, status: "failed", isolated_worktree: true,
      stages: { mcp_prepare: { status: "failed" }, cli_execute: { status: "pending" } },
    });
    expect(codex.calls).toHaveLength(0);
    expect((await manage(client, "list")).worktrees).toEqual([]);
  });
}, 12_000);
