import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnRequest, TurnResult, UnifiedEvent } from "../src/core/types.ts";
import { discoverClaude } from "../src/providers/claude-code/discovery.ts";
import { ClaudeCodeProvider } from "../src/providers/claude-code/index.ts";

const fixture = join(import.meta.dir, "fixtures", "mock-claude.ts");
const disposals: Array<() => Promise<unknown>> = [];

interface Observation {
  type: "start" | "end" | "sigterm";
  pid: number;
  prompt: string;
  thread: string;
  args?: string[];
  cwd?: string;
}

async function setup(env: NodeJS.ProcessEnv = {}) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "bridge-test-claude-")));
  const log = join(cwd, "observations.jsonl");
  const provider = new ClaudeCodeProvider({ command: [process.execPath, fixture], stopGraceMs: 140,
    env: { ...process.env, ...env, BRIDGE_TEST_CLAUDE_LOG: log } });
  disposals.push(async () => { await provider.dispose(); await rm(cwd, { recursive: true, force: true }); });
  const req = (prompt: string, overrides: Partial<TurnRequest> = {}): TurnRequest => ({ cwd, prompt,
    sandbox: "read-only", idle_timeout_ms: 1_000, hard_timeout_ms: 4_000, ...overrides });
  const observations = async (): Promise<Observation[]> => {
    if (!(await Bun.file(log).exists())) return [];
    return (await Bun.file(log).text()).trim().split("\n").filter(Boolean).map((entry) => JSON.parse(entry));
  };
  return { provider, cwd, req, observations };
}

function flag(args: string[] | undefined, name: string): string | undefined {
  const index = args?.indexOf(name) ?? -1;
  return index === -1 ? undefined : args?.[index + 1];
}

function liveSession() {
  const session = Promise.withResolvers<Extract<UnifiedEvent, { type: "session" }>>();
  const onEvent = (event: UnifiedEvent) => { if (event.type === "session" && event.turn_id) session.resolve(event); };
  return { promise: session.promise, onEvent };
}

afterEach(async () => { for (const dispose of disposals.splice(0)) await dispose(); });

test("Claude Code CLI discovery and health use official commands and omit account data", async () => {
  const { provider } = await setup({ ANTHROPIC_MODEL: "sonnet", CLAUDE_CODE_EFFORT_LEVEL: "high" });
  expect(await discoverClaude({ CLAUDE_BIN: process.execPath })).toBe(process.execPath);
  await expect(discoverClaude({ CLAUDE_BIN: join(tmpdir(), crypto.randomUUID()), PATH: "" })).rejects.toThrow("CLAUDE_BIN");
  const health = await provider.healthCheck();
  expect(health).toMatchObject({ healthy: true, authenticated: true, auth_mode: "claude.ai" });
  expect(JSON.stringify(health)).not.toContain("private");
  expect(await provider.listModels()).toMatchObject({ provider: "claude-code", source: "config",
    default_model: "sonnet", default_reasoning_effort: "high" });
  const unauthenticated = await setup({ BRIDGE_TEST_CLAUDE_LOGGED_OUT: "yes" });
  expect(await unauthenticated.provider.healthCheck()).toMatchObject({ healthy: false, authenticated: false });
  const outdated = await setup({ BRIDGE_TEST_CLAUDE_VERSION: "2.1.258" });
  expect(await outdated.provider.healthCheck()).toMatchObject({ healthy: false, message: expect.stringContaining("2.1.259") });
});

test("Claude Code parses split UTF-8, streams normalized events and keeps prompt text out of argv", async () => {
  const { provider, cwd, req, observations } = await setup();
  const events: UnifiedEvent[] = [];
  const prompt = '--model fake, literal "你好"\n第二行';
  const result = await provider.executeTurn(req(prompt, { model: "sonnet", reasoning_effort: "high" }), (event) => events.push(event));
  expect(result).toMatchObject({ provider: "claude-code", status: "completed", text: `回答 ${prompt}`,
    model: "claude-fixture-serving-model", reasoning_effort: "high" });
  expect(result.usage).toBeUndefined();
  expect(events).toContainEqual({ type: "message", text: "增量", is_final: false });
  expect(events.at(-1)).toEqual({ type: "message", text: result.text, is_final: true });
  expect(events.filter((event) => event.type === "step").map(({ kind }) => kind)).toEqual(["Read", "Grep"]);
  expect(events.filter((event) => event.type === "session")).toMatchObject([
    { thread_id: result.thread_id, turn_id: result.turn_id, model: "claude-fixture-model" },
    { thread_id: result.thread_id, turn_id: result.turn_id, model: "claude-fixture-serving-model" },
  ]);
  expect(JSON.stringify(events)).not.toContain("not retained");
  const [launch] = await observations();
  expect(launch?.cwd).toBe(cwd);
  expect(launch?.prompt).toBe(prompt);
  expect(launch?.args).not.toContain(prompt);
  expect(flag(launch?.args, "--session-id")).toBe(result.thread_id);
  expect(flag(launch?.args, "--model")).toBe("sonnet");
  expect(flag(launch?.args, "--effort")).toBe("high");
  expect(flag(launch?.args, "--permission-mode")).toBe("plan");
  expect(flag(launch?.args, "--tools")).toBe("Read,Grep,Glob");
  expect(flag(launch?.args, "--disallowedTools")).toContain("Bash");
  expect(flag(launch?.args, "--disallowedTools")).toContain("mcp__*");
  expect(flag(launch?.args, "--permission-prompts")).toBe("none");
  expect(launch?.args).toContain("--restricted");
  expect(launch?.args).toContain("--strict-mcp-config");
  expect(flag(launch?.args, "--mcp-config")).toBe('{"mcpServers":{}}');
});

test("same-session turns queue behind a fresh session and resume in workspace edit mode", async () => {
  const { provider, cwd, req, observations } = await setup();
  const phases: UnifiedEvent[] = [];
  const ready = liveSession();
  const first = provider.executeTurn(req("slow first"), ready.onEvent);
  const identity = await ready.promise;
  const second = provider.executeTurn(req("second", { thread_id: identity.thread_id, sandbox: "workspace-write" }), (ev) => phases.push(ev));
  const [a, b] = await Promise.all([first, second]);
  expect(a.thread_id).toBe(b.thread_id);
  expect(a.turn_id).not.toBe(b.turn_id);
  expect(phases).toContainEqual({ type: "phase_change", phase: "coding" });
  expect(phases).toContainEqual({ type: "phase_change", phase: "executing" });
  const log = await observations();
  expect(log.map((entry) => [entry.type, entry.prompt])).toEqual([
    ["start", "slow first"], ["end", "slow first"], ["start", "second"], ["end", "second"],
  ]);
  expect(flag(log[2]?.args, "--resume")).toBe(a.thread_id);
  expect(flag(log[2]?.args, "--session-id")).toBeUndefined();
  expect(flag(log[2]?.args, "--permission-mode")).toBe("acceptEdits");
  expect(flag(log[2]?.args, "--tools")).toBe("Read,Grep,Glob,Edit,Write,NotebookEdit");
  expect(flag(log[2]?.args, "--disallowedTools")).toBe("mcp__*");
  expect(await provider.manageThreads("list")).toMatchObject({ threads: [{ id: a.thread_id, cwd }] });
  await provider.manageThreads("close", a.thread_id);
  expect((await provider.manageThreads("list")).threads).toHaveLength(0);
});

test("unrelated Claude Code sessions overlap", async () => {
  const { provider, req, observations } = await setup();
  const ready = liveSession();
  const silent = provider.executeTurn(req("silent"), ready.onEvent);
  const identity = await ready.promise;
  try {
    const fast = await provider.executeTurn(req("parallel"));
    expect(fast.thread_id).not.toBe(identity.thread_id);
    expect(fast.status).toBe("completed");
    expect((await observations()).map(({ type }) => type)).toEqual(["start", "start", "end"]);
  } finally { await provider.interrupt(identity.thread_id, identity.turn_id); await silent; }
});

test("valid stream frames refresh idle time, while a hard deadline is absolute", async () => {
  const { provider, req, observations } = await setup();
  const complete = await provider.executeTurn(req("heartbeat", { idle_timeout_ms: 200 }));
  expect(complete.status).toBe("completed");
  expect(complete.elapsed_ms).toBeGreaterThan(300);
  await expect(provider.executeTurn(req("hard limit", { idle_timeout_ms: 220, hard_timeout_ms: 300 })))
    .rejects.toThrow("hard time limit (300 ms)");
  expect((await observations()).some(({ type, prompt }) => type === "sigterm" && prompt === "hard limit")).toBe(true);
});

test("idle timeout applies before the initial session event and interrupts with SIGTERM", async () => {
  const { provider, req, observations } = await setup();
  await expect(provider.executeTurn(req("silent-before-init", { idle_timeout_ms: 230 })))
    .rejects.toThrow("idle timeout (230 ms)");
  expect((await observations()).map(({ type }) => type)).toEqual(["start", "sigterm"]);
  expect((await provider.manageThreads("list")).threads).toHaveLength(0);
});

test("abort and targeted interrupt coalesce, and SIGKILL reaps a child which ignores SIGTERM", async () => {
  const { provider, req, observations } = await setup();
  const ready = liveSession();
  const controller = new AbortController();
  const turn = provider.executeTurn(req("stubborn", { signal: controller.signal }), ready.onEvent);
  const identity = await ready.promise;
  await provider.interrupt(identity.thread_id, "old-turn");
  expect((await observations()).map(({ type }) => type)).toEqual(["start"]);
  const interrupt = provider.interrupt(identity.thread_id, identity.turn_id);
  controller.abort();
  await interrupt;
  expect(await turn).toMatchObject({ status: "cancelled", thread_id: identity.thread_id, turn_id: identity.turn_id });
  const log = await observations();
  expect(log.map(({ type }) => type)).toEqual(["start", "sigterm"]);
  const pid = log[0]?.pid;
  if (!pid) throw new Error("Fixture did not record a process ID.");
  expect(() => process.kill(pid, 0)).toThrow();
});

test("queued cancellation cannot interrupt an active same-session turn or spawn a child", async () => {
  const { provider, req, observations } = await setup();
  const ready = liveSession();
  const first = provider.executeTurn(req("slow active"), ready.onEvent);
  const identity = await ready.promise;
  const controller = new AbortController();
  const queued = provider.executeTurn(req("cancel in queue", { thread_id: identity.thread_id, signal: controller.signal }));
  controller.abort();
  await expect(queued).rejects.toThrow("cancelled");
  expect((await first).status).toBe("completed");
  expect((await observations()).map(({ prompt }) => prompt)).toEqual(["slow active", "slow active"]);
});

test("reset stops active and queued Claude Code turns and the bridge can resume later", async () => {
  const { provider, req, observations } = await setup();
  const ready = liveSession();
  const first = provider.executeTurn(req("silent"), ready.onEvent);
  const identity = await ready.promise;
  const queued = provider.executeTurn(req("prevent start", { thread_id: identity.thread_id }));
  const outcomes = Promise.allSettled([first, queued]);
  await provider.manageThreads("reset");
  const [done, skipped] = await outcomes;
  expect(done?.status).toBe("fulfilled");
  expect((done as PromiseFulfilledResult<TurnResult>).value.status).toBe("cancelled");
  expect(skipped?.status).toBe("rejected");
  expect((await observations()).some(({ prompt }) => prompt === "prevent start")).toBe(false);
  expect((await provider.executeTurn(req("resumed", { thread_id: identity.thread_id }))).status).toBe("completed");
});

test("invalid, incomplete, wrong-session or failed Claude Code frames fail the turn", async () => {
  const { provider, req } = await setup();
  const events: UnifiedEvent[] = [];
  await expect(provider.executeTurn(req("error result"), (event) => events.push(event))).rejects.toThrow("error_during_execution");
  expect(events.at(-1)).toEqual({ type: "phase_change", phase: "failed" });
  expect(events.some((event) => event.type === "message" && event.is_final)).toBe(false);
  await expect(provider.executeTurn(req("malformed"))).rejects.toThrow("invalid stream-json frame");
  await expect(provider.executeTurn(req("no result"))).rejects.toThrow("without a complete stream-json result");
  await expect(provider.executeTurn(req("wrong id"))).rejects.toThrow("unexpected session ID");
  await expect(provider.executeTurn(req("bad resume", { thread_id: "/tmp/other.jsonl" }))).rejects.toThrow("session UUID");
});
