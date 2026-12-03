import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobManager } from "../src/core/job-manager.ts";
import { ProviderRegistry } from "../src/core/registry.ts";
import { TraceStore } from "../src/core/trace-store.ts";
import type { TraceSnapshot } from "../src/core/trace-types.ts";
import type { TokenUsage } from "../src/core/types.ts";
import { createMcpServer } from "../src/mcp/server.ts";
import { MockProvider, turnResult } from "./helpers/mock-provider.ts";
import type { AgentProvider } from "../src/core/provider.ts";
import { ClaudeCodeProvider } from "../src/providers/claude-code/index.ts";

const root = join(import.meta.dir, "..");
const viewMime = "text/html;profile=mcp-app";
const views = [
  { file: "sidebar.html", tool: "agent_open_status", type: "aux_pane", title: "AGY Leader · Trace", icon: "icon-trace.png" },
  { file: "dashboard.html", tool: "agent_open_monitor", type: "global", title: "AGY Leader · Monitor", icon: "icon-app.png" },
] as const;

async function ensureViewsBuilt(): Promise<void> {
  const present = await Promise.all(views.map(({ file }) => Bun.file(join(root, "ui/dist", file)).exists()));
  if (present.every(Boolean)) return;
  const build = Bun.spawn([process.execPath, "run", "build:ui"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    build.exited, new Response(build.stdout).text(), new Response(build.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`MCP App build failed (${code})\n${stdout}\n${stderr}`);
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  return CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
}

async function withServer(providers: AgentProvider[], run: (client: Client) => Promise<void>) {
  const registry = new ProviderRegistry("codex");
  for (const provider of providers) registry.register(provider);
  const jobs = new JobManager(registry);
  const traceStore = new TraceStore({ filePath: null });
  const server = createMcpServer(registry, jobs, { traceStore });
  const client = new Client({ name: "mcp-app-test-host", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await run(client);
  } finally {
    await client.close();
    await server.close();
    await jobs.dispose();
    await registry.dispose();
    await traceStore.flush();
  }
}

test("MCP routes Claude stream-json subprocess turns into one app session without usage or cost data", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "agent-app-claude-flow-"));
  const claude = new ClaudeCodeProvider({ command: [process.execPath, join(import.meta.dir, "fixtures/mock-claude.ts")],
    env: { PATH: process.env.PATH, HOME: cwd, USERPROFILE: cwd, CLAUDE_CONFIG_DIR: join(cwd, "user-config") } });
  try {
    await withServer([new MockProvider("codex"), claude], async (client) => {
      const first = await call(client, "agent_ask", { provider: "claude-code", cwd, prompt: "first review", task_intensity: "medium" });
      expect(first.isError).not.toBe(true);
      expect(first.structuredContent?.reasoning_effort).toBe("medium");
      const threadId = first.structuredContent?.thread_id;
      expect(threadId).toMatch(/^[\da-f-]{36}$/);
      const second = await call(client, "agent_run_task", { provider: "claude-code", cwd, prompt: "update files", thread_id: threadId });
      expect(second.isError).not.toBe(true);
      expect(second.structuredContent?.git_audit).toMatchObject({ is_git_repo: false, changed_files: [] });
      const data = await snapshot(client, { provider: "claude-code" });
      expect(data.summary).toMatchObject({ project_count: 1, session_count: 1, turn_count: 2 });
      expect(data.sessions[0]).toMatchObject({ provider: "claude-code", thread_id: threadId, turn_count: 2, model: "claude-fixture-serving-model" });
      expect(data.sessions[0]?.turns.every((turn) => turn.stages.audit_return.status === "done")).toBe(true);
      expect(JSON.stringify(data)).not.toMatch(/total_cost_usd|input_tokens|not retained/);
    });
  } finally { await claude.dispose(); await rm(cwd, { recursive: true, force: true }); }
});

async function snapshot(client: Client, args: Record<string, unknown> = {}): Promise<TraceSnapshot> {
  const result = await call(client, "agent_app_traces", args);
  expect(result.isError).not.toBe(true);
  const content = result.structuredContent;
  if (!content || !Array.isArray(content.active_traces) || !Array.isArray(content.projects) ||
      !Array.isArray(content.sessions) || !content.summary || typeof content.summary !== "object") {
    throw new Error("MCP tool did not return a trace snapshot");
  }
  return content as unknown as TraceSnapshot;
}

async function git(cwd: string, args: string[]) {
  const child = Bun.spawn(["git", "-C", cwd, ...args], { stdout: "ignore", stderr: "pipe" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`Git fixture failed (${code}): ${stderr}`);
}

const usage: TokenUsage = {
  input_tokens: 10, cached_input_tokens: 3, output_tokens: 7, reasoning_output_tokens: 2, total_tokens: 17,
};

test("MCP registers and serves built, self-contained app resources and app-only tools", async () => {
  await ensureViewsBuilt();
  await withServer([new MockProvider("codex"), new MockProvider("claude-code")], async (client) => {
    const { tools } = await client.listTools();
    const { resources } = await client.listResources();

    for (const view of views) {
      const uri = `ui://agy-leader/${view.file}`;
      const resource = resources.find((entry) => entry.uri === uri);
      expect(resource).toMatchObject({ name: view.title, mimeType: viewMime, _meta: { ui: { prefersBorder: false } } });
      const { contents } = await client.readResource({ uri });
      expect(contents).toHaveLength(1);
      const content = contents[0];
      if (!content || !("text" in content) || typeof content.text !== "string") throw new Error(`Missing HTML for ${uri}`);
      expect(content).toMatchObject({ uri, mimeType: viewMime, _meta: { ui: { prefersBorder: false } } });
      expect(content.text).toBe(await Bun.file(join(root, "ui/dist", view.file)).text());
      expect(content.text).toMatch(/<!doctype html>/i);
      expect(content.text).toContain(`<title>${view.title}</title>`);
      expect(content.text).toMatch(/<style(?:\s[^>]*)?>[\s\S]+?<\/style>/i);
      expect(content.text).toMatch(/<script(?:\s[^>]*)?>[\s\S]+?<\/script>/i);
      const brandMark = content.text.match(/<img class="brand-mark"[^>]*\bsrc="data:image\/png;base64,([A-Za-z0-9+/=]+)"[^>]*>/i);
      if (!brandMark?.[1]) throw new Error(`Missing inline brand PNG for ${uri}`);
      const embeddedIcon = Buffer.from(brandMark[1], "base64");
      const iconFile = Bun.file(join(root, "assets", view.icon));
      expect(embeddedIcon.equals(Buffer.from(await iconFile.arrayBuffer()))).toBe(true);
      expect(embeddedIcon.byteLength).toBeLessThanOrEqual(35 * 1024);
      expect(content.text.replace(brandMark[0], "")).not.toMatch(/<(?:script|link|img|iframe)\b[^>]*\s(?:src|href)\s*=/i);
      if (view.file === "dashboard.html") {
        const html = content.text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
        for (const id of ["overview-view", "models-view", "project-tree", "session-detail", "archive-filters", "model-tab-codex", "model-tab-claude-code"]) {
          expect(html).toContain(`id="${id}"`);
        }
        expect(html.indexOf('id="project-tree"')).toBeGreaterThan(html.indexOf('id="overview-view"'));
        expect(html.indexOf('id="session-detail"')).toBeLessThan(html.indexOf('id="models-view"'));
        expect(html).toMatch(/<[^>]*\bid="models-view"[^>]*\bhidden\b/);
        expect(content.text).toContain("agent_app_set_archived");
        expect(content.text).not.toMatch(/清空历史|agent_app_clear_traces|clear-history|clear-dialog/);
      }

      const entry = tools.find((tool) => tool.name === view.tool);
      expect(entry?._meta).toMatchObject({
        ui: { resourceUri: uri },
        "com.google.antigravity/ui": { entrypoints: [{ type: view.type, title: view.title }] },
      });
    }

    for (const name of ["agent_app_traces", "agent_app_set_archived", "agent_app_health", "agent_app_get_model_config", "agent_app_set_model_config"]) {
      expect(tools.find((tool) => tool.name === name)?._meta?.ui).toMatchObject({ visibility: ["app"] });
    }
    expect(tools.some((tool) => tool.name === "agent_app_clear_traces")).toBe(false);
    const health = await call(client, "agent_app_health");
    expect(health.isError).not.toBe(true);
    expect(health.structuredContent).toMatchObject({
      providers: expect.arrayContaining([
        expect.objectContaining({ id: "codex", health: { healthy: true } }),
        expect.objectContaining({ id: "claude-code", health: { healthy: true } }),
      ]),
      wasm_active: expect.any(Boolean),
      ui: { sidebar: { built: true }, dashboard: { built: true } },
    });
    expect((await snapshot(client)).summary.turn_count).toBe(0);
  });
}, 15_000);

test("MCP asks and writes aggregate by Git project and provider session with scoped audit data", async () => {
  const temp = await mkdtemp(join(tmpdir(), "agent-app-trace-test-"));
  try {
    const project = join(await realpath(temp), "repository");
    const nested = join(project, "subdirectory");
    const other = join(await realpath(temp), "separate-project");
    await mkdir(nested, { recursive: true });
    await mkdir(other);
    await git(project, ["init", "-q"]);
    await Bun.write(join(nested, "task.txt"), "baseline\n");
    await git(project, ["add", "subdirectory/task.txt"]);
    await git(project, ["-c", "user.name=App Test", "-c", "user.email=app-test@example.invalid",
      "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${join(temp, "no-hooks")}`, "commit", "-qm", "baseline"]);

    const codex = new MockProvider("codex", async (req, emit) => {
      const turnId = req.thread_id ? "turn-2" : "turn-1";
      emit?.({ type: "session", thread_id: "thread-1", turn_id: turnId, model: "effective-model", reasoning_effort: "high" });
      emit?.({ type: "phase_change", phase: "coding" });
      emit?.({ type: "step", kind: "edit", label: "Apply change", ts: Date.now() });
      emit?.({ type: "token_usage", ...usage });
      if (req.sandbox === "workspace-write") await Bun.write(join(req.cwd, "task.txt"), "updated\n");
      return { ...turnResult("codex", req), turn_id: turnId, model: "effective-model", reasoning_effort: "high", usage, text: "Private provider response" };
    });

    await withServer([codex, new MockProvider("review-helper")], async (client) => {
      const first = await call(client, "agent_ask", { cwd: nested, prompt: "Inspect this file" });
      expect(first.structuredContent?.thread_id).toBe("thread-1");
      const second = await call(client, "agent_run_task", { cwd: nested, prompt: "Update this file", thread_id: "thread-1" });
      expect(second.structuredContent?.git_audit).toMatchObject({ changed_files: ["subdirectory/task.txt"] });
      const third = await call(client, "agent_ask", { provider: "review-helper", cwd: other, prompt: "Review this workspace" });
      expect(third.structuredContent?.thread_id).toBe("thread-1");

      const all = await snapshot(client);
      expect(all.summary).toMatchObject({ active_count: 0, project_count: 2, session_count: 2, turn_count: 3 });
      expect(all.sessions.map((session) => session.session_key)).toEqual(expect.arrayContaining(["codex:thread-1", "review-helper:thread-1"]));
      expect(all.projects.find((entry) => entry.project_path === project)).toMatchObject({
        session_count: 1, providers: ["codex"], changed_files: ["subdirectory/task.txt"],
      });
      const filtered = await snapshot(client, { project_path: project, provider: "codex", limit: 2 });
      expect(filtered.sessions).toHaveLength(1);
      const session = filtered.sessions[0];
      expect(session).toMatchObject({ project_path: project, session_key: "codex:thread-1", model: "effective-model", turn_count: 2 });
      expect(session?.turns.map((turn) => turn.tool)).toEqual(expect.arrayContaining(["agent_ask", "agent_run_task"]));
      const write = session?.turns.find((turn) => turn.tool === "agent_run_task");
      expect(write).toMatchObject({
        cwd: nested, status: "completed", phase: expect.any(String), prompt_preview: "Update this file",
        model: "effective-model", reasoning_effort: "high", changed_files: ["subdirectory/task.txt"],
        steps: [expect.objectContaining({ label: "Apply change" })],
        stages: {
          agy_dispatch: { status: "done", elapsed_ms: expect.any(Number) },
          mcp_prepare: { status: "done", elapsed_ms: expect.any(Number) },
          cli_execute: { status: "done", elapsed_ms: expect.any(Number) },
          audit_return: { status: "done", elapsed_ms: expect.any(Number) },
        },
      });
      expect(write?.diff_stat).toContain("subdirectory/task.txt");
      expect(JSON.stringify(all)).not.toMatch(/"(?:usage|[a-z_]*tokens|[a-z_]*quota|rate_limits?)"|Private provider response/i);
      expect((await snapshot(client, { project_path: project, provider: "review-helper" })).summary.turn_count).toBe(0);
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("a dispatch rejected during provider routing is visible without recording a CLI execution", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "agent-app-routing-test-"));
  const provider = new MockProvider("codex");
  try {
    await withServer([provider], async (client) => {
      const rejected = await call(client, "agent_ask", { cwd, provider: "missing-provider", prompt: "Review a file" });
      expect(rejected.isError).toBe(true);
      expect(provider.calls).toHaveLength(0);
      const data = await snapshot(client);
      expect(data.summary).toMatchObject({ active_count: 0, turn_count: 1 });
      expect(data.sessions[0]?.turns[0]).toMatchObject({
        provider: "missing-provider", status: "failed",
        stages: {
          agy_dispatch: { status: "done" }, mcp_prepare: { status: "failed" },
          cli_execute: { status: "pending" }, audit_return: { status: "pending" },
        },
      });
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the app can filter older failed sessions and paginate a multi-turn timeline", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "agent-app-pages-test-"));
  const provider = new MockProvider("codex", async (req, emit) => {
    if (req.prompt === "Fail this review") {
      emit?.({ type: "session", thread_id: "failed-thread", turn_id: "failed-turn" });
      throw new Error("Mock review failure");
    }
    return { ...turnResult("codex", req), turn_id: req.prompt };
  });
  try {
    await withServer([provider], async (client) => {
      expect((await call(client, "agent_ask", { cwd, prompt: "Fail this review" })).isError).toBe(true);
      await call(client, "agent_ask", { cwd, prompt: "first-review" });
      await call(client, "agent_ask", { cwd, prompt: "second-review", thread_id: "thread-1" });

      const failed = await snapshot(client, { status: "failed", limit: 1 });
      expect(failed.sessions.map((session) => session.session_key)).toEqual(["codex:failed-thread"]);

      const query = { session_key: "codex:thread-1", limit: 1 };
      const first = await snapshot(client, query);
      const second = await snapshot(client, { ...query, offset: 1 });
      expect(first).toMatchObject({ pagination: { offset: 0, total_turns: 2, returned_turns: 1, has_more: true } });
      expect(second).toMatchObject({ pagination: { offset: 1, total_turns: 2, returned_turns: 1, has_more: false } });
      expect(first.sessions[0]?.turn_count).toBe(2);
      expect(second.sessions[0]?.turn_count).toBe(2);
      expect([...first.sessions[0]!.turns, ...second.sessions[0]!.turns].map((turn) => turn.turn_id).sort()).toEqual([
        "first-review", "second-review",
      ]);
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("app-only archive hides and restores traces while an active turn can still be cancelled", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "agent-app-cancel-test-"));
  const entered = Promise.withResolvers<void>();
  const provider = new MockProvider("codex", async (req, emit) => {
    if (req.prompt !== "Wait for cancellation") return turnResult("codex", req);
    emit?.({ type: "session", thread_id: "active-thread", turn_id: "active-turn", model: "background-model" });
    emit?.({ type: "phase_change", phase: "executing" });
    emit?.({ type: "step", kind: "execute", label: "Wait for interrupt", ts: Date.now() });
    entered.resolve();
    const signal = req.signal;
    if (!signal) throw new Error("No job abort signal");
    if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    return { ...turnResult("codex", req), thread_id: "active-thread", turn_id: "active-turn", status: "cancelled" };
  });

  try {
    await withServer([provider], async (client) => {
      await call(client, "agent_ask", { cwd, prompt: "Finished history" });
      const started = await call(client, "agent_start_task", { cwd, prompt: "Wait for cancellation", sandbox: "read-only" });
      const jobId = started.structuredContent?.job_id;
      if (typeof jobId !== "string") throw new Error("Background start returned no job id");
      await entered.promise;
      const before = await snapshot(client);
      expect(before.summary).toMatchObject({ active_count: 1, turn_count: 2 });
      expect(before.active_traces).toMatchObject([{
        job_id: jobId, thread_id: "active-thread", status: "running", phase: "executing", active_stage: "cli_execute",
        steps: [expect.objectContaining({ label: "Wait for interrupt" })],
      }]);

      const sessionKey = "codex:thread-1";
      const projectPath = before.projects[0]?.project_path;
      expect(projectPath).toBe(await realpath(cwd));
      for (const invalid of [{ archived: true }, { session_key: sessionKey, project_path: projectPath, archived: true }]) {
        expect((await call(client, "agent_app_set_archived", invalid)).isError).toBe(true);
      }
      expect((await call(client, "agent_app_set_archived", { session_key: sessionKey, archived: true })).isError).not.toBe(true);
      expect((await snapshot(client)).summary).toMatchObject({ active_count: 1, turn_count: 1, archived_session_count: 1 });
      expect((await snapshot(client, { archived: "archived" })).sessions).toMatchObject([{ session_key: sessionKey, archived: true }]);
      expect((await call(client, "agent_app_set_archived", { project_path: projectPath, archived: true })).isError).not.toBe(true);
      expect((await snapshot(client)).sessions).toHaveLength(0);
      const complete = await snapshot(client, { archived: "all" });
      expect(complete.summary).toMatchObject({ turn_count: 2, archived_project_count: 1, archived_session_count: 2 });
      expect(complete.active_traces[0]?.job_id).toBe(jobId);

      const cancel = await call(client, "agent_cancel_task", { provider: "codex", job_id: jobId });
      expect(cancel.structuredContent?.status).toBe("cancelled");
      expect(provider.interrupts).toEqual([{ threadId: "active-thread", turnId: "active-turn" }]);

      const deadline = performance.now() + 2_000;
      let final = await snapshot(client, { archived: "all" });
      while (final.active_traces.some((trace) => trace.job_id === jobId) && performance.now() < deadline) {
        await Bun.sleep(5);
        final = await snapshot(client, { archived: "all" });
      }
      expect(final.summary).toMatchObject({ active_count: 0, turn_count: 2 });
      expect(final.sessions.flatMap(({ turns }) => turns).find(({ job_id }) => job_id === jobId)).toMatchObject({ status: "cancelled" });
      expect((await call(client, "agent_app_set_archived", { project_path: projectPath, archived: false })).isError).not.toBe(true);
      expect((await snapshot(client)).summary).toMatchObject({ turn_count: 1, archived_project_count: 0, archived_session_count: 1 });
      expect((await call(client, "agent_app_set_archived", { session_key: sessionKey, archived: false })).isError).not.toBe(true);
      expect((await snapshot(client)).summary).toMatchObject({ turn_count: 2, archived_session_count: 0 });
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
