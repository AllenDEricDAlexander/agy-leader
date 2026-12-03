import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TurnRequest, UnifiedEvent } from "../src/core/types.ts";
import { CodexProvider } from "../src/providers/codex/index.ts";
import { discoverCodex, readCodexSettings } from "../src/providers/codex/discovery.ts";
import { CodexAppServerClient } from "../src/providers/codex/rpc-client.ts";

const fixture = fileURLToPath(new URL("./fixtures/mock-codex.ts", import.meta.url));
const disposables: CodexProvider[] = [];

function setup(env: NodeJS.ProcessEnv = process.env) {
  const client = new CodexAppServerClient({
    command: [process.execPath, fixture, "app-server", "--stdio"],
    env,
    requestTimeoutMs: 1_800,
  });
  const provider = new CodexProvider({ client, env });
  disposables.push(provider);
  return { client, provider };
}

function req(prompt: string, overrides: Partial<TurnRequest> = {}): TurnRequest {
  return { prompt, cwd: process.cwd(), sandbox: "read-only", idle_timeout_ms: 1_000, hard_timeout_ms: 3_000, ...overrides };
}

interface Observation {
  pid: number;
  argv: string[];
  received: { method: string; params: Record<string, unknown> }[];
  callbacks: { id: string; code: number }[];
}

async function stats(client: CodexAppServerClient): Promise<Observation> {
  return await client.request("test/stats") as Observation;
}

function turnEvents(events: UnifiedEvent[]) {
  return events.filter((event) => event.type === "session" && event.turn_id !== undefined);
}

afterEach(async () => {
  await Promise.all(disposables.splice(0).map((provider) => provider.dispose()));
});

describe("Codex app-server stdio", () => {
  test("handshakes once, strips API keys, and routes out-of-order responses by id", async () => {
    const { client, provider } = setup({
      ...process.env, CODEX_ALLOW_API_KEY: undefined, OPENAI_API_KEY: "fake", CODEX_API_KEY: "fake",
    });
    const completion: string[] = [];
    const slow = client.request("test/delay", { ms: 80, value: "slow" }).then((value) => completion.push(String(value)));
    const fast = client.request("test/delay", { ms: 1, value: "fast" }).then((value) => completion.push(String(value)));
    const healthPromise = provider.healthCheck();
    await Promise.all([slow, fast]);
    expect(completion).toEqual(["fast", "slow"]);
    const health = await healthPromise;
    expect(health).toMatchObject({ healthy: true, authenticated: true, auth_mode: "chatgpt" });
    expect(JSON.stringify(health)).not.toContain("private");
    expect(await client.request("test/env")).toEqual({ openai: false, codex: false });
    const log = await stats(client);
    expect(log.argv).toEqual(["app-server", "--stdio"]);
    expect(log.received.slice(0, 3).map(({ method }) => method)).toEqual(["initialize", "initialized", "account/read"]);
    expect(log.received.filter(({ method }) => method === "initialize")).toHaveLength(1);
    expect(log.received[0]?.params.clientInfo).toEqual({ name: "agy_leader", title: "AGY Leader", version: "0.3.0" });
  });

  test("passes API-key environment variables only when opted in", async () => {
    const { client } = setup({ ...process.env, CODEX_ALLOW_API_KEY: "1", OPENAI_API_KEY: "fake", CODEX_API_KEY: "fake" });
    expect(await client.request("test/env")).toEqual({ openai: true, codex: true });
  });

  test("updates provider health after a Codex auth change", async () => {
    const { client, provider } = setup();
    expect(await provider.healthCheck()).toMatchObject({ healthy: true, authenticated: true });
    await client.request("test/auth-changed", { authMode: null });
    expect(await provider.healthCheck()).toMatchObject({ healthy: false, authenticated: false });
    await client.request("test/auth-changed", { authMode: "chatgpt" });
    expect(await provider.healthCheck()).toMatchObject({ healthy: true, authenticated: true, auth_mode: "chatgpt" });
  });

  test("maps events to their thread, preserves overlapping turns, and rejects server callbacks", async () => {
    const { client, provider } = setup();
    const first: UnifiedEvent[] = [];
    const second: UnifiedEvent[] = [];
    const completion: string[] = [];
    const slow = provider.executeTurn(req("slow first"), (event) => first.push(event)).then((result) => {
      completion.push(result.text);
      return result;
    });
    const fast = provider.executeTurn(req("callback"), (event) => second.push(event)).then((result) => {
      completion.push(result.text);
      return result;
    });
    const [a, b] = await Promise.all([slow, fast]);
    expect(a.thread_id).not.toBe(b.thread_id);
    expect(completion).toEqual(["Answer: callback 中文", "Answer: slow first 中文"]);
    expect(turnEvents(first)).toMatchObject([{ thread_id: a.thread_id, turn_id: a.turn_id }]);
    expect(turnEvents(second)).toMatchObject([{ thread_id: b.thread_id, turn_id: b.turn_id }]);
    expect(first).toContainEqual({ type: "message", text: a.text, is_final: true });
    expect(b.usage).toEqual({
      input_tokens: 7, cached_input_tokens: 3, output_tokens: 5, reasoning_output_tokens: 1, total_tokens: 12,
    });
    expect((await stats(client)).callbacks).toEqual([{ id: "server-approval", code: -32601 }]);
  });

  test("reassembles split UTF-8 and retains terminal notifications arriving before turn/start replies", async () => {
    const { provider } = setup();
    const events: UnifiedEvent[] = [];
    const result = await provider.executeTurn(req("before-response"), (event) => events.push(event));
    expect(result.text).toBe("拼接中文");
    expect(events).toContainEqual({ type: "message", text: "拼接中文", is_final: false });
  });

  test("serializes turns on one thread and explicitly scopes the sandbox of each turn", async () => {
    const { client, provider } = setup();
    const a = provider.executeTurn(req("slow writable", { thread_id: "shared", sandbox: "workspace-write" }));
    const b = provider.executeTurn(req("read only", {
      thread_id: "shared", model: "mock-alt", reasoning_effort: "high",
    }));
    const [first, second] = await Promise.all([a, b]);
    expect(first.thread_id).toBe("shared");
    expect(second.thread_id).toBe("shared");
    expect(first.turn_id).not.toBe(second.turn_id);
    expect(second).toMatchObject({ model: "mock-alt", reasoning_effort: "high", status: "completed" });
    const log = (await stats(client)).received.filter(({ method }) => method === "turn/start");
    expect(log.map(({ params }) => params)).toMatchObject([
      { approvalPolicy: "never",
        sandboxPolicy: { type: "workspaceWrite", networkAccess: false, writableRoots: [process.cwd()] } },
      { approvalPolicy: "never", effort: "high", sandboxPolicy: { type: "readOnly", networkAccess: false } },
    ]);
  });

  test("queues a resumed turn as soon as the original turn announces a newly created thread", async () => {
    const { client, provider } = setup();
    const thread = Promise.withResolvers<string>();
    const first = provider.executeTurn(req("slow fresh thread"), (event) => {
      if (event.type === "session" && event.turn_id) thread.resolve(event.thread_id);
    });
    const id = await thread.promise;
    const second = provider.executeTurn(req("resume fresh thread", { thread_id: id }));
    expect((await first).status).toBe("completed");
    expect(await second).toMatchObject({ status: "completed", thread_id: id });
    const sent = (await stats(client)).received.filter(({ method }) => method === "turn/start");
    expect(sent.map(({ params }) => params.input)).toMatchObject([
      [{ text: "slow fresh thread" }],
      [{ text: "resume fresh thread" }],
    ]);
  });

  test("extends the idle window only while this turn receives events", async () => {
    const { provider } = setup();
    const result = await provider.executeTurn(req("pulse", { idle_timeout_ms: 130 }));
    expect(result.status).toBe("completed");
    expect(result.elapsed_ms).toBeGreaterThan(230);
  });

  test("interrupts an idle turn and keeps the connection for subsequent work", async () => {
    const { client, provider } = setup();
    const initial = await stats(client);
    await expect(provider.executeTurn(req("silent", { idle_timeout_ms: 90 }))).rejects.toThrow("idle timeout (90 ms)");
    const next = await provider.executeTurn(req("second", { thread_id: "thread-1" }));
    expect(next.status).toBe("completed");
    const log = await stats(client);
    expect(log.pid).toBe(initial.pid);
    expect(log.received.filter(({ method }) => method === "turn/interrupt")).toMatchObject([
      { params: { threadId: "thread-1", turnId: "turn-1" } },
    ]);
  });

  test("enforces the hard cap despite continued notifications", async () => {
    const { client, provider } = setup();
    await client.connect();
    await expect(provider.executeTurn(req("hard", {
      idle_timeout_ms: 140, hard_timeout_ms: 275,
    }))).rejects.toThrow("hard time limit (275 ms)");
    expect((await stats(client)).received.filter(({ method }) => method === "turn/interrupt")).toHaveLength(1);
  });

  test("cancels after start acceptance is delayed and sends one targeted interrupt", async () => {
    const { client, provider } = setup();
    await client.connect();
    const control = new AbortController();
    const ready = Promise.withResolvers<void>();
    const run = provider.executeTurn(req("delayed-start", { signal: control.signal }), (event) => {
      if (event.type === "phase_change" && event.phase === "thinking") ready.resolve();
    });
    await ready.promise;
    control.abort();
    const result = await run;
    expect(result.status).toBe("cancelled");
    const log = (await stats(client)).received.filter(({ method }) => method === "turn/interrupt");
    expect(log).toMatchObject([{ params: { threadId: result.thread_id, turnId: result.turn_id } }]);
  });

  test("coalesces direct and signal cancellation and ignores a stale turn id", async () => {
    const { client, provider } = setup();
    const control = new AbortController();
    const started = Promise.withResolvers<{ thread: string; turn: string }>();
    const run = provider.executeTurn(req("silent", { signal: control.signal }), (event) => {
      if (event.type === "session" && event.turn_id) started.resolve({ thread: event.thread_id, turn: event.turn_id });
    });
    const { thread, turn } = await started.promise;
    await provider.interrupt(thread, "stale");
    const direct = provider.interrupt(thread, turn);
    control.abort();
    expect((await run).status).toBe("cancelled");
    await direct;
    expect((await stats(client)).received.filter(({ method }) => method === "turn/interrupt")).toHaveLength(1);
  });

  test("cancels queued work without interrupting the earlier turn or starting the cancelled prompt", async () => {
    const { client, provider } = setup();
    const activeReady = Promise.withResolvers<void>();
    const active = provider.executeTurn(req("slow active", { thread_id: "locked" }), (event) => {
      if (event.type === "session" && event.turn_id) activeReady.resolve();
    });
    await activeReady.promise;
    const control = new AbortController();
    const queued = provider.executeTurn(req("queued", { thread_id: "locked", signal: control.signal }));
    control.abort();
    await expect(queued).rejects.toThrow("cancelled");
    expect((await active).status).toBe("completed");
    expect((await stats(client)).received.filter(({ method }) => method === "turn/start")).toHaveLength(1);
    expect((await stats(client)).received.filter(({ method }) => method === "turn/interrupt")).toHaveLength(0);
  });

  test("cleans up active listeners and pending requests on exit and reconnects on demand", async () => {
    const { client, provider } = setup();
    const before = await stats(client);
    const ready = Promise.withResolvers<void>();
    const run = provider.executeTurn(req("silent"), (event) => {
      if (event.type === "session" && event.turn_id) ready.resolve();
    });
    await ready.promise;
    const pending = client.request("test/gate");
    const exiting = client.request("test/exit");
    const settled = await Promise.allSettled([run, pending, exiting]);
    expect(settled).toHaveLength(3);
    for (const value of settled) {
      expect(value.status).toBe("rejected");
      if (value.status === "rejected") expect(String(value.reason)).toMatch(/exited|stdout closed/);
    }
    const after = await stats(client);
    expect(after.pid).not.toBe(before.pid);
    expect(after.received.slice(0, 3).map(({ method }) => method)).toEqual(["initialize", "initialized", "account/read"]);
    expect((await provider.executeTurn(req("after exit"))).status).toBe("completed");
  });

  test("handles async pipe rejection when a child exits with a buffered write", async () => {
    const { client } = setup();
    const before = await stats(client);
    await client.request("test/stop-reading");
    await expect(client.request("test/delay", { value: "a".repeat(2 * 1024 * 1024), ms: 1 }))
      .rejects.toThrow(/exited|stdout closed|could not write/i);
    expect((await stats(client)).pid).not.toBe(before.pid);
  });

  test("resets the process if the server acknowledges an interrupt but never completes the turn", async () => {
    const { client, provider } = setup();
    const before = await stats(client);
    await expect(provider.executeTurn(req("ignore-interrupt", { idle_timeout_ms: 80 }))).rejects.toThrow("idle timeout");
    expect((await stats(client)).pid).not.toBe(before.pid);
  });

  test("lists two model pages, closes without deleting, and resets the process", async () => {
    const env = { ...process.env, CODEX_HOME: join(tmpdir(), "multi-cli-mock-settings-missing") };
    const { client, provider } = setup(env);
    const before = await stats(client);
    const models = await provider.listModels();
    expect(models.source).toBe("live");
    expect(models.models.map(({ id }) => id)).toEqual(["mock-default", "mock-alt"]);
    expect(models.default_model).toBe("mock-default");
    expect(models.default_reasoning_effort).toBe("medium");
    expect(models.models[0]?.reasoning_efforts).toEqual(["medium", "high"]);
    const { thread_id: threadId } = await provider.executeTurn(req("thread history"));
    expect((await provider.manageThreads("list")).threads?.[0]?.id).toBe(threadId);
    expect(await provider.manageThreads("close", threadId)).toMatchObject({ message: "unsubscribed" });
    expect((await stats(client)).received.map(({ method }) => method)).toContain("thread/unsubscribe");
    await provider.manageThreads("reset");
    expect((await stats(client)).pid).not.toBe(before.pid);
  });

  test("returns CLI failures as errors and emits a terminal failed phase", async () => {
    const { provider } = setup();
    const events: UnifiedEvent[] = [];
    await expect(provider.executeTurn(req("failure"), (event) => events.push(event))).rejects.toThrow("fixture turn failure");
    expect(events.at(-1)).toEqual({ type: "phase_change", phase: "failed" });
  });
});

test("discovers an executable override and reads only model defaults and metadata from Codex settings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-discovery-"));
  try {
    const env = { ...process.env, CODEX_BIN: process.execPath, CODEX_HOME: directory };
    await Bun.write(join(directory, "config.toml"), 'model = "test-model"\nmodel_reasoning_effort = "high"\n');
    await Bun.write(join(directory, "models_cache.json"), JSON.stringify({ models: [
      { slug: "test-model", display_name: "Test", supported_reasoning_levels: [{ effort: "medium" }, { effort: "high" }] },
      { slug: "hidden-model", visibility: "hide" },
    ] }));
    expect(await discoverCodex(env)).toBe(process.execPath);
    expect(await readCodexSettings(env)).toMatchObject({
      model: "test-model", reasoningEffort: "high",
      cachedModels: [{ id: "test-model", display_name: "Test", reasoning_efforts: ["medium", "high"] }],
    });
    const offline = new CodexProvider({ env: { ...env, CODEX_BIN: join(directory, "missing-codex") } });
    disposables.push(offline);
    expect(await offline.listModels()).toMatchObject({ source: "cache", default_model: "test-model" });
    expect(await offline.healthCheck()).toMatchObject({ healthy: false });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
