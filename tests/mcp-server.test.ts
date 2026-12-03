import { afterEach, expect, spyOn, test } from "bun:test";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobManager } from "../src/core/job-manager.ts";
import { ProviderRegistry } from "../src/core/registry.ts";
import type { AgentProvider } from "../src/core/provider.ts";
import type { ModelListResult, ProviderCapabilities, ThreadActionResult, TurnRequest, TurnResult, UnifiedEvent } from "../src/core/types.ts";
import { createMcpServer, formatToolResult } from "../src/mcp/server.ts";
import { CodexProvider } from "../src/providers/codex/index.ts";
import { CodexAppServerClient } from "../src/providers/codex/rpc-client.ts";

async function call(client: Client, name: string, args: Record<string, unknown>) {
  return CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
}

class LocalProvider implements AgentProvider {
  readonly displayName = "Local test provider";
  readonly capabilities: ProviderCapabilities = { supportsPersistentSession: true, supportsReasoningEffort: true, supportsInterrupt: true, supportsQuota: false, supportedSandboxes: ["read-only", "workspace-write"] };
  requests: TurnRequest[] = [];
  constructor(readonly id: string) {}
  async healthCheck() { return { healthy: true }; }
  async listModels(): Promise<ModelListResult> { return { provider: this.id, models: [{ id: "mock", display_name: "Mock", reasoning_efforts: ["low"] }], default_model: "mock", source: "live" }; }
  async executeTurn(req: TurnRequest, emit?: (event: UnifiedEvent) => void): Promise<TurnResult> {
    this.requests.push(req);
    emit?.({ type: "session", thread_id: "test-thread", turn_id: "test-turn", model: "mock" });
    emit?.({ type: "step", kind: "analysis", label: "Reading", ts: Date.now() });
    if (req.prompt === "wait") await new Promise<void>((resolve) => {
      if (req.signal?.aborted) return resolve();
      req.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    return { provider: this.id, thread_id: "test-thread", turn_id: "test-turn", status: req.signal?.aborted ? "cancelled" : "completed", model: "mock", text: "回答你好", elapsed_ms: 1 };
  }
  async interrupt() {}
  async manageThreads(action: "list" | "close" | "reset", thread_id?: string): Promise<ThreadActionResult> { return { provider: this.id, action, thread_id, threads: action === "list" ? [{ id: "test-thread" }] : undefined }; }
  async dispose() {}
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup() {
  const codex = new LocalProvider("codex");
  const gemini = new LocalProvider("gemini-cli");
  const registry = new ProviderRegistry("codex").register(codex).register(gemini);
  const jobs = new JobManager(registry);
  const server = createMcpServer(registry, jobs);
  const client = new Client({ name: "mcp-integration-tests", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  cleanups.push(async () => { await jobs.dispose(); await registry.dispose(); await client.close(); await server.close(); });
  return { client, codex, gemini, jobs };
}

test("all tools are discoverable and independent provider routing works over MCP", async () => {
  const { client, codex, gemini } = await setup();
  const { tools } = await client.listTools();
  expect(tools).toHaveLength(16);
  const coreNames = ["agent_list_providers", "agent_list_models", "agent_ask", "agent_run_task", "agent_start_task", "agent_task_status", "agent_cancel_task", "agent_manage_threads"];
  expect(coreNames.every((name) => tools.some((tool) => tool.name === name && "provider" in (tool.inputSchema.properties ?? {})))).toBe(true);
  const models = await call(client, "agent_list_models", { provider: "gemini-cli" });
  expect(models.structuredContent?.provider).toBe("gemini-cli");
  const providers = await call(client, "agent_list_providers", { provider: "gemini-cli" });
  expect(providers.structuredContent?.providers).toHaveLength(1);
  const ask = await call(client, "agent_ask", { provider: "gemini-cli", prompt: "review" });
  expect(ask.isError).toBeUndefined();
  expect(ask.structuredContent?.provider).toBe("gemini-cli");
  expect(codex.requests).toHaveLength(0);
  expect(gemini.requests[0]?.sandbox).toBe("read-only");
  expect(existsSync(gemini.requests[0]!.cwd)).toBe(false);
  const invalid = await call(client, "agent_list_models", { provider: "absent" });
  expect(invalid.isError).toBe(true);
});

test("background task status keeps full steps, text omits steps, provider mismatch rejects cancellation", async () => {
  const { client } = await setup();
  const started = await call(client, "agent_start_task", { provider: "gemini-cli", prompt: "wait", cwd: process.cwd(), sandbox: "read-only" });
  const jobId = started.structuredContent?.job_id;
  expect(typeof jobId).toBe("string");
  let status = await call(client, "agent_task_status", { job_id: jobId });
  for (let i = 0; i < 100 && (status.structuredContent?.steps as unknown[]).length === 0; i++) {
    await Bun.sleep(1);
    status = await call(client, "agent_task_status", { job_id: jobId });
  }
  expect(status.structuredContent?.steps).toHaveLength(1);
  const content = status.content as { type: string; text: string }[];
  expect(JSON.parse(content[0]!.text.split("\n").slice(1).join("\n"))).not.toHaveProperty("steps");
  const mismatch = await call(client, "agent_cancel_task", { job_id: jobId, provider: "codex" });
  expect(mismatch.isError).toBe(true);
  const cancelled = await call(client, "agent_cancel_task", { job_id: jobId, provider: "gemini-cli" });
  expect(cancelled.structuredContent?.status).toBe("cancelled");
  const threads = await call(client, "agent_manage_threads", { provider: "gemini-cli", action: "list" });
  expect(threads.structuredContent?.threads).toEqual([{ id: "test-thread" }]);
});

test("cancelling a start request during workspace validation does not launch a hidden job", async () => {
  const { client, codex, jobs } = await setup();
  const start = spyOn(jobs, "start");
  const control = new AbortController();
  const request = client.callTool({ name: "agent_start_task", arguments: { prompt: "wait", cwd: process.cwd(), sandbox: "read-only" } }, undefined, { signal: control.signal });
  const outcome = request.then(() => "completed", () => "cancelled");
  // Let SDK dispatch the tool while its asynchronous realpath/stat work is pending.
  for (let i = 0; i < 10; i++) await Promise.resolve();
  control.abort();
  try {
    expect(await outcome).toBe("cancelled");
    await Bun.sleep(20);
    expect(start).not.toHaveBeenCalled();
    expect(codex.requests).toHaveLength(0);
  } finally { start.mockRestore(); }
});

test("compact text respects UTF-8 budget, preserves valid JSON and full structured result", () => {
  const value = { provider: "codex", text: '你好🌌"\n'.repeat(5000), steps: [{ label: "verbose step" }] };
  const result = formatToolResult(value, { provider: "codex", model: "test\nmodel", thread_id: "123" }, 1024);
  const first = result.content[0];
  if (first?.type !== "text") throw new Error("Missing text");
  expect(new TextEncoder().encode(first.text).byteLength).toBeLessThanOrEqual(1024);
  expect(first.text.split("\n")[0]).toStartWith("[Provider: codex | Model: test model");
  expect(JSON.parse(first.text.slice(first.text.indexOf("\n") + 1)).truncated).toBe(true);
  expect(result.structuredContent?.text).toBe(value.text);
  expect(result.structuredContent?.steps).toEqual(value.steps);
});

test("MCP coding tool executes the real Codex adapter against a local stdio fixture and attaches audit", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "mcp-codex-flow-"));
  const rpc = new CodexAppServerClient({ command: [process.execPath, join(import.meta.dir, "fixtures/mock-codex.ts"), "app-server", "--stdio"] });
  const registry = new ProviderRegistry("codex").register(new CodexProvider({ client: rpc }));
  const jobs = new JobManager(registry);
  const server = createMcpServer(registry, jobs);
  const client = new Client({ name: "codex-mcp-flow", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  cleanups.push(async () => { await client.close(); await server.close(); await jobs.dispose(); await registry.dispose(); await rm(cwd, { recursive: true, force: true }); });
  const response = await call(client, "agent_run_task", { prompt: "integration", cwd, model: "mock-model", reasoning_effort: "high" });
  expect(response.isError).toBeUndefined();
  expect(response.structuredContent).toMatchObject({ provider: "codex", status: "completed", model: "mock-model", reasoning_effort: "high", text: "Answer: integration 中文", git_audit: { is_git_repo: false, changed_files: [], diff_stat: "" } });
  const first = response.content[0];
  if (first?.type !== "text") throw new Error("Missing text");
  expect(first.text).toStartWith("[Provider: codex | Model: mock-model | Reasoning: high | Thread: thread-1]");
});

test("real stdio entrypoint migrates model configuration at the configured path and exits on host disconnect", async () => {
  const errors: string[] = [];
  const directory = await mkdtemp(join(tmpdir(), "agy-stdio-config-"));
  const configPath = join(directory, "models.json");
  await Bun.write(configPath, JSON.stringify({ tiers: { high: "custom-high", medium: "custom-medium", low: "custom-low" } }));
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(import.meta.dir, "../src/index.ts")], cwd: join(import.meta.dir, ".."),
    env: { DEFAULT_AGENT_PROVIDER: "codex", CODEX_BIN: "/missing/never-run-real-codex", AGY_LEADER_MODEL_CONFIG_FILE: configPath },
    stderr: "pipe",
  });
  // A read listener prevents subprocess stderr backpressure while keeping stdout protocol-only.
  transport.stderr?.on("data", () => {});
  const client = new Client({ name: "stdio-smoke", version: "1" });
  client.onerror = (error) => errors.push(error.message);
  try {
    await client.connect(transport);
    expect(client.getServerVersion()).toMatchObject({ name: "agy-leader", version: "0.3.0" });
    const tools = await client.listTools();
    expect(tools.tools).toHaveLength(16);
    const codex = {
      high: { model: "custom-high", reasoning_effort: "" },
      medium: { model: "custom-medium", reasoning_effort: "" },
      low: { model: "custom-low", reasoning_effort: "" },
    };
    const current = await call(client, "agent_app_get_model_config", { provider: "codex" });
    expect(current.structuredContent).toMatchObject({ providers: { codex }, file_path: configPath });
    const tiers = {
      high: { model: "opus", reasoning_effort: "max" },
      medium: { model: "sonnet", reasoning_effort: "high" },
      low: { model: "haiku", reasoning_effort: "" },
    };
    expect((await call(client, "agent_app_set_model_config", { provider: "claude-code", tiers })).isError).not.toBe(true);
    expect(await Bun.file(configPath).json()).toEqual({ providers: { codex, "claude-code": tiers } });
    expect(errors).toEqual([]);
  } finally {
    await client.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 10_000);
