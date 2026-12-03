import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnRequest, TurnResult, UnifiedEvent } from "../src/core/types.ts";
import { discoverClaude, readClaudeUserSettings } from "../src/providers/claude-code/discovery.ts";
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
  env?: NodeJS.ProcessEnv;
  settings_fields?: string[];
  helper_present?: boolean;
  settings_mode?: number;
}

async function setup(env: NodeJS.ProcessEnv = {}) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "bridge-test-claude-")));
  const log = join(cwd, "observations.jsonl");
  const configDir = join(cwd, "user-config");
  await mkdir(configDir);
  // Do not inherit developer credentials, cloud routing or the real user's Claude config.
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:ANTHROPIC_|CLAUDE_|AWS_|CLOUD_ML_REGION$|BRIDGE_TEST_CLAUDE_)/.test(key)));
  const provider = new ClaudeCodeProvider({ command: [process.execPath, fixture], stopGraceMs: 140,
    env: { ...cleanEnv, HOME: cwd, USERPROFILE: cwd, CLAUDE_CONFIG_DIR: configDir, ...env, BRIDGE_TEST_CLAUDE_LOG: log } });
  disposals.push(async () => { await provider.dispose(); await rm(cwd, { recursive: true, force: true }); });
  const req = (prompt: string, overrides: Partial<TurnRequest> = {}): TurnRequest => ({ cwd, prompt,
    sandbox: "read-only", idle_timeout_ms: 1_000, hard_timeout_ms: 4_000, ...overrides });
  const observations = async (): Promise<Observation[]> => {
    if (!(await Bun.file(log).exists())) return [];
    return (await Bun.file(log).text()).trim().split("\n").filter(Boolean).map((entry) => JSON.parse(entry));
  };
  const settings = (value: unknown) => Bun.write(join(configDir, "settings.json"), JSON.stringify(value));
  return { provider, cwd, req, observations, configDir, settings };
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

test("an API key in the MCP process authenticates and runs without an OAuth login", async () => {
  const { provider, req, observations } = await setup({ BRIDGE_TEST_CLAUDE_LOGGED_OUT: "yes", ANTHROPIC_API_KEY: "fixture-process-key" });
  expect(await provider.healthCheck()).toMatchObject({ healthy: true, authenticated: true, auth_mode: "api_key" });
  expect((await provider.executeTurn(req("key auth"))).status).toBe("completed");
  const [launch] = await observations();
  expect(launch?.env?.ANTHROPIC_API_KEY).toBe("fixture-process-key");
  expect(JSON.stringify(launch?.args)).not.toContain("fixture-process-key");
  expect(launch?.args).not.toContain("--settings");
});

test("user token and gateway settings work under restricted mode and reload on every call", async () => {
  const { provider, req, observations, settings, configDir } = await setup({ BRIDGE_TEST_CLAUDE_LOGGED_OUT: "yes", BRIDGE_TEST_CLAUDE_CONFIG_MODELS: "yes" });
  for (const generation of ["first", "updated"]) {
    const secret = `fixture-${generation}-token`;
    await settings({ env: { ANTHROPIC_AUTH_TOKEN: secret, ANTHROPIC_BASE_URL: "https://gateway.example.invalid",
      ANTHROPIC_CUSTOM_HEADERS: "X-Private: fixture-header", ANTHROPIC_MODEL: `custom-${generation}`, CLAUDE_CODE_EFFORT_LEVEL: "high" } });
    const health = await provider.healthCheck();
    expect(health).toMatchObject({ healthy: true, auth_mode: "oauth_token" });
    const models = await provider.listModels();
    expect(models).toMatchObject({ default_model: `custom-${generation}`, default_reasoning_effort: "high" });
    const events: UnifiedEvent[] = [];
    const result = await provider.executeTurn(req("gateway auth"), (event) => events.push(event));
    expect(result).toMatchObject({ status: "completed", model: `custom-${generation}`, reasoning_effort: "high" });
    const launch = (await observations()).filter(({ type }) => type === "start").at(-1);
    expect(launch?.args).toContain("--restricted");
    expect(launch?.args).toContain("--safe-mode");
    expect(launch?.args).not.toContain("--settings");
    expect(launch?.env).toMatchObject({ ANTHROPIC_AUTH_TOKEN: secret, ANTHROPIC_BASE_URL: "https://gateway.example.invalid",
      ANTHROPIC_CUSTOM_HEADERS: "X-Private: fixture-header" });
    expect(JSON.stringify([health, models, result, events, launch?.args])).not.toContain(secret);
    expect(JSON.stringify([health, models, result, events, launch?.args])).not.toContain("fixture-header");
    expect(JSON.stringify(health)).not.toContain("private@example.invalid");
  }
  await rm(join(configDir, "settings.json"));
  expect(await provider.healthCheck()).toMatchObject({ healthy: false, authenticated: false, auth_mode: "none" });
  expect((await provider.listModels()).default_model).toBe("default");
  await expect(provider.executeTurn(req("credentials removed"))).rejects.toThrow("authentication_failed");
});

test("process values override user env and top-level defaults, while turn effort wins for one call", async () => {
  const { provider, req, settings, observations } = await setup({ BRIDGE_TEST_CLAUDE_LOGGED_OUT: "yes", BRIDGE_TEST_CLAUDE_CONFIG_MODELS: "yes",
    ANTHROPIC_API_KEY: "fixture-process-key", ANTHROPIC_DEFAULT_MODEL: "process-model", CLAUDE_CODE_EFFORT_LEVEL: "medium",
    ANTHROPIC_BASE_URL: "https://process.example.invalid" });
  await settings({ env: { ANTHROPIC_API_KEY: "fixture-file-key", ANTHROPIC_MODEL: "file-model",
    CLAUDE_CODE_EFFORT_LEVEL: "max", ANTHROPIC_BASE_URL: "https://file.example.invalid" }, model: "top-model", effortLevel: "low" });
  expect(await provider.listModels()).toMatchObject({ default_model: "process-model", default_reasoning_effort: "medium" });
  expect(await provider.executeTurn(req("priority", { model: "request-model", reasoning_effort: "high" })))
    .toMatchObject({ model: "request-model", reasoning_effort: "high" });
  expect((await provider.executeTurn(req("defaults"))).reasoning_effort).toBe("medium");
  const launches = (await observations()).filter(({ type }) => type === "start");
  expect(launches[0]?.env).toMatchObject({ ANTHROPIC_API_KEY: "fixture-process-key", ANTHROPIC_MODEL: "process-model",
    ANTHROPIC_BASE_URL: "https://process.example.invalid", CLAUDE_CODE_EFFORT_LEVEL: "high" });
  expect(launches[1]?.env?.CLAUDE_CODE_EFFORT_LEVEL).toBe("medium");
});

test("top-level model/effort and file env defaults work with blank process values", async () => {
  const { provider, req, settings } = await setup({ ANTHROPIC_MODEL: "  ", CLAUDE_CODE_EFFORT_LEVEL: "", BRIDGE_TEST_CLAUDE_CONFIG_MODELS: "yes" });
  await settings({ model: "top-model", effortLevel: "low" });
  expect(await provider.listModels()).toMatchObject({ default_model: "top-model", default_reasoning_effort: "low" });
  expect(await provider.executeTurn(req("top defaults"))).toMatchObject({ model: "top-model", reasoning_effort: "low" });
  await settings({ model: "top-model", effortLevel: "low", env: { ANTHROPIC_DEFAULT_MODEL: "file-default", CLAUDE_CODE_EFFORT_LEVEL: "max" } });
  expect(await provider.listModels()).toMatchObject({ default_model: "file-default", default_reasoning_effort: "max" });
});

test("only the strict user env allowlist reaches the restricted subprocess", async () => {
  const { provider, req, settings, observations, cwd } = await setup({ BRIDGE_TEST_CLAUDE_LOGGED_OUT: "yes" });
  await mkdir(join(cwd, ".claude"));
  for (const filename of ["settings.json", "settings.local.json"]) {
    await Bun.write(join(cwd, ".claude", filename), JSON.stringify({ apiKeyHelper: "untrusted-repo-command", env: { ANTHROPIC_API_KEY: "fixture-repo-key" } }));
  }
  expect(await provider.healthCheck()).toMatchObject({ healthy: false });
  await expect(provider.executeTurn(req("untrusted project"))).rejects.toThrow("authentication_failed");
  const allowed = { ANTHROPIC_API_KEY: "fixture-user-key", ANTHROPIC_AUTH_TOKEN: "fixture-user-token",
    ANTHROPIC_BASE_URL: "https://user.example.invalid", ANTHROPIC_CUSTOM_HEADERS: "X-Key: fixture-header",
    ANTHROPIC_FOUNDRY_API_KEY: "fixture-foundry-key", ANTHROPIC_FOUNDRY_BASE_URL: "https://foundry.example.invalid", ANTHROPIC_FOUNDRY_RESOURCE: "resource",
    ANTHROPIC_MODEL: "custom", ANTHROPIC_DEFAULT_MODEL: "default-custom", ANTHROPIC_DEFAULT_OPUS_MODEL: "opus-custom",
    ANTHROPIC_DEFAULT_SONNET_MODEL: "sonnet-custom", ANTHROPIC_DEFAULT_HAIKU_MODEL: "haiku-custom", CLAUDE_CODE_SUBAGENT_MODEL: "subagent-custom",
    CLAUDE_CODE_EFFORT_LEVEL: "high", CLAUDE_CODE_USE_BEDROCK: "0", CLAUDE_CODE_USE_VERTEX: "0", CLAUDE_CODE_USE_FOUNDRY: "0",
    ANTHROPIC_VERTEX_PROJECT_ID: "project", CLOUD_ML_REGION: "us-central1", AWS_REGION: "us-east-1", AWS_PROFILE: "profile", AWS_BEARER_TOKEN_BEDROCK: "fixture-bedrock-token" };
  await settings({ env: { ...allowed, PATH: "/untrusted/bin", NODE_OPTIONS: "--require=/untrusted.js", LD_PRELOAD: "/untrusted.so",
    DYLD_INSERT_LIBRARIES: "/untrusted.dylib", permissions: "untrusted-permission", hooks: "untrusted-hook", mcpServers: "untrusted-mcp",
    ANTHROPIC_UNKNOWN_SECRET: "untrusted-extra" }, permissions: { allow: ["Bash"] }, hooks: { command: "untrusted-command" }, mcpServers: { injected: {} } });
  expect((await provider.executeTurn(req("trusted user env"))).status).toBe("completed");
  const launch = (await observations()).filter(({ type }) => type === "start").at(-1);
  expect(launch?.env).toMatchObject(allowed);
  expect(launch?.args).not.toContain("--settings");
  expect(JSON.stringify(launch)).not.toContain("untrusted");
  expect(JSON.stringify(launch)).not.toContain("fixture-repo-key");
});

test("user apiKeyHelper is forwarded alone through a private file, with key/token taking priority", async () => {
  const { provider, req, settings, observations } = await setup({ BRIDGE_TEST_CLAUDE_LOGGED_OUT: "yes" });
  const helper = "/absolute/credential-helper --private fixture-helper-secret";
  await settings({ apiKeyHelper: helper, hooks: { command: "never-forward" }, permissions: { allow: ["Bash"] } });
  expect(await provider.healthCheck()).toMatchObject({ healthy: true, auth_mode: "api_key_helper" });
  const result = await provider.executeTurn(req("helper auth"));
  expect(result.status).toBe("completed");
  const [launch] = await observations();
  expect(launch?.settings_fields).toEqual(["apiKeyHelper"]);
  expect(launch?.helper_present).toBe(true);
  if (process.platform !== "win32") expect(launch?.settings_mode).toBe(0o600);
  const path = flag(launch?.args, "--settings");
  expect(path).toBeDefined();
  expect(await Bun.file(path!).exists()).toBe(false);
  expect(JSON.stringify([result, launch?.args, await provider.healthCheck()])).not.toContain(helper);
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
    await settings({ apiKeyHelper: helper, env: { [key]: "fixture-direct-credential" } });
    expect(await provider.healthCheck()).toMatchObject({ healthy: true, auth_mode: key === "ANTHROPIC_AUTH_TOKEN" ? "oauth_token" : "api_key" });
    await provider.executeTurn(req("direct auth"));
    expect((await observations()).filter(({ type }) => type === "start").at(-1)?.args).not.toContain("--settings");
  }
  const processKey = await setup({ BRIDGE_TEST_CLAUDE_LOGGED_OUT: "yes", ANTHROPIC_API_KEY: "fixture-process-key" });
  await processKey.settings({ apiKeyHelper: helper });
  await processKey.provider.executeTurn(processKey.req("process overrides helper"));
  expect((await processKey.observations())[0]?.args).not.toContain("--settings");
});

test("temporary helper settings are removed after failure, cancellation and spawn errors", async () => {
  const { provider, req, settings, observations, cwd } = await setup();
  await settings({ apiKeyHelper: "/absolute/private-helper" });
  await expect(provider.executeTurn(req("api failure authentication_failed"))).rejects.toThrow("authentication_failed");
  await expect(provider.executeTurn(req("silent-before-init", { idle_timeout_ms: 180 }))).rejects.toThrow("idle timeout");
  await expect(provider.executeTurn(req("bad cwd", { cwd: join(cwd, "missing") }))).rejects.toThrow("process failed to start");
  for (const observation of (await observations()).filter(({ type }) => type === "start")) {
    expect(await Bun.file(flag(observation.args, "--settings")!).exists()).toBe(false);
  }
});

test("unauthenticated health gives login and API key/settings guidance and exit one is unhealthy", async () => {
  const { provider } = await setup({ BRIDGE_TEST_CLAUDE_LOGGED_OUT: "yes" });
  const health = await provider.healthCheck();
  expect(health).toMatchObject({ healthy: false, authenticated: false, auth_mode: "none" });
  for (const text of ["claude auth login", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "MCP", "settings.json"]) expect(health.message).toContain(text);
  const exitOne = await setup({ BRIDGE_TEST_CLAUDE_AUTH_EXIT_ONE: "yes" });
  expect(await exitOne.provider.healthCheck()).toMatchObject({ healthy: false, authenticated: false });
  const invalid = await setup({ BRIDGE_TEST_CLAUDE_AUTH_INVALID: "yes" });
  const invalidHealth = await invalid.provider.healthCheck();
  expect(invalidHealth).toMatchObject({ healthy: false, authenticated: false, message: expect.stringContaining("ANTHROPIC_API_KEY") });
  expect(JSON.stringify(invalidHealth)).not.toContain("private malformed");
});

test("auth status recognizes OAuth and all cloud routes without returning credentials or account data", async () => {
  for (const env of [{ CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth-token" }, { CLAUDE_CODE_USE_BEDROCK: "1", AWS_BEARER_TOKEN_BEDROCK: "fixture-cloud-token" },
    { CLAUDE_CODE_USE_VERTEX: "1", ANTHROPIC_VERTEX_PROJECT_ID: "project", CLOUD_ML_REGION: "us-central1" },
    { CLAUDE_CODE_USE_FOUNDRY: "1", ANTHROPIC_FOUNDRY_API_KEY: "fixture-foundry-key" }]) {
    const { provider, req } = await setup({ BRIDGE_TEST_CLAUDE_LOGGED_OUT: "yes", ...env });
    const health = await provider.healthCheck();
    expect(health).toMatchObject({ healthy: true, auth_mode: "CLAUDE_CODE_OAUTH_TOKEN" in env ? "oauth_token" : "third_party" });
    expect(JSON.stringify(health)).not.toContain("fixture-");
    expect(JSON.stringify(health)).not.toContain("private@example.invalid");
    expect((await provider.executeTurn(req("cloud auth"))).status).toBe("completed");
  }
});

test("API error frames retain only safe codes and never emit private text or metadata", async () => {
  const secret = "fixture-key token header helper private@example.invalid private result details";
  const { provider, req } = await setup({ BRIDGE_TEST_CLAUDE_PRIVATE_DETAILS: secret });
  for (const code of ["authentication_failed", "billing_error", "rate_limit", "invalid_request", "server_error", secret]) {
    const events: UnifiedEvent[] = [];
    let message = "";
    try { await provider.executeTurn(req(`api failure ${code}`), (event) => events.push(event)); }
    catch (error) { message = (error as Error).message; }
    expect(message).toContain(code === secret ? "API error" : code);
    if (code === "authentication_failed") for (const text of ["claude auth login", "ANTHROPIC_API_KEY", "settings.json"]) expect(message).toContain(text);
    expect(JSON.stringify([events, message])).not.toContain(secret);
    expect(events.some(({ type }) => type === "message" || type === "session")).toBe(false);
    expect(events.at(-1)).toEqual({ type: "phase_change", phase: "failed" });
  }
  await expect(provider.executeTurn(req("api result only"))).rejects.toThrow("authentication_failed");
  await expect(provider.executeTurn(req("api failure unknown-then-401"))).rejects.toThrow("authentication_failed");
});

test("user settings reads honor HOME/USERPROFILE, ignore invalid data, and enforce the file size limit", async () => {
  const { cwd, configDir, settings } = await setup();
  const homeConfig = join(cwd, ".claude");
  await mkdir(homeConfig);
  await Bun.write(join(homeConfig, "settings.json"), JSON.stringify({ model: "home-model" }));
  expect(await readClaudeUserSettings({ HOME: cwd })).toMatchObject({ model: "home-model" });
  expect(await readClaudeUserSettings({ USERPROFILE: cwd })).toMatchObject({ model: "home-model" });
  const env = { CLAUDE_CONFIG_DIR: configDir, HOME: cwd };
  for (const invalid of [null, [], "private-invalid", { env: [] }, { env: { ANTHROPIC_API_KEY: " ", ANTHROPIC_AUTH_TOKEN: 123, ANTHROPIC_MODEL: null }, apiKeyHelper: [], model: 1, effortLevel: false }]) {
    await settings(invalid);
    expect(await readClaudeUserSettings(env)).toEqual({ env: {} });
  }
  await Bun.write(join(configDir, "settings.json"), '{"env":{"ANTHROPIC_API_KEY":"private-broken-json"');
  expect(await readClaudeUserSettings(env)).toEqual({ env: {} });
  await settings({ env: { ANTHROPIC_API_KEY: "x".repeat(2 * 1024 * 1024) } });
  expect(await readClaudeUserSettings(env)).toEqual({ env: {} });
  await rm(join(configDir, "settings.json"));
  await mkdir(join(configDir, "settings.json"));
  expect(await readClaudeUserSettings(env)).toEqual({ env: {} });
  expect(await readClaudeUserSettings({ CLAUDE_CONFIG_DIR: ".claude" })).toEqual({ env: {} });
  const relativeConfig = await setup({ CLAUDE_CONFIG_DIR: ".claude" });
  expect(await relativeConfig.provider.healthCheck()).toMatchObject({ healthy: false, message: expect.stringContaining("absolute path") });
});

test("the mock reproduces CLI user settings auth and restricted-mode settings isolation", async () => {
  const { configDir, settings, cwd } = await setup();
  await settings({ env: { ANTHROPIC_AUTH_TOKEN: "fixture-direct-cli-token" } });
  const env = { HOME: cwd, CLAUDE_CONFIG_DIR: configDir, BRIDGE_TEST_CLAUDE_LOGGED_OUT: "yes" };
  const probe = Bun.spawn([process.execPath, fixture, "auth", "status", "--json"], { env, stdout: "pipe" });
  expect(JSON.parse(await new Response(probe.stdout).text())).toMatchObject({ loggedIn: true, authMethod: "oauth_token" });
  expect(await probe.exited).toBe(0);
  const turn = Bun.spawn([process.execPath, fixture, "-p", "--restricted", "--session-id", crypto.randomUUID()], {
    cwd, env, stdin: new TextEncoder().encode("unbridged"), stdout: "pipe" });
  expect(await new Response(turn.stdout).text()).toContain('"error":"authentication_failed"');
  expect(await turn.exited).toBe(1);
});
