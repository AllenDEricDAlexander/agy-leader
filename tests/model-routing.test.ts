import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobManager } from "../src/core/job-manager.ts";
import { DEFAULT_MODEL_CONFIG, ModelConfigStore } from "../src/core/model-config.ts";
import { ProviderRegistry } from "../src/core/registry.ts";
import { TraceStore } from "../src/core/trace-store.ts";
import { createMcpServer } from "../src/mcp/server.ts";
import { MockProvider, turnResult } from "./helpers/mock-provider.ts";

const turnTools = ["agent_ask", "agent_run_task", "agent_start_task"] as const;
const tiers = { high: "custom-architect", medium: "custom-developer", low: "custom-helper" };

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  return CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
}

async function waitForJob(client: Client, jobId: unknown) {
  expect(typeof jobId).toBe("string");
  const deadline = performance.now() + 2_000;
  while (true) {
    const response = await call(client, "agent_task_status", { job_id: jobId });
    expect(response.isError).not.toBe(true);
    if (response.structuredContent?.status === "completed") return response;
    if (response.structuredContent?.status === "failed" || performance.now() > deadline) {
      throw new Error(`Task did not complete: ${JSON.stringify(response.structuredContent)}`);
    }
    await Bun.sleep(5);
  }
}

interface FixtureOptions {
  defaultProvider?: string;
  modelConfigStore?: ModelConfigStore;
  reportedModel?: string;
}

async function withServer(run: (fixture: {
  client: Client;
  cwd: string;
  codex: MockProvider;
  claude: MockProvider;
  traces: TraceStore;
}) => Promise<void>, options: FixtureOptions = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "agy-model-routing-"));
  const providers = ["codex", "claude-code"].map((provider) => new MockProvider(provider, async (req, emit) => {
    const model = options.reportedModel ?? req.model ?? `${provider}-default`;
    const result = { ...turnResult(provider, req), thread_id: req.thread_id ?? req.prompt, model };
    emit?.({ type: "session", thread_id: result.thread_id, turn_id: result.turn_id, model });
    return result;
  }));
  const [codex, claude] = providers;
  if (!codex || !claude) throw new Error("Missing fixture providers");
  const registry = new ProviderRegistry(options.defaultProvider ?? "codex").register(codex).register(claude);
  const jobs = new JobManager(registry);
  const traces = new TraceStore({ filePath: null });
  const server = createMcpServer(registry, jobs, { traceStore: traces, modelConfigStore: options.modelConfigStore });
  const client = new Client({ name: "model-routing-tests", version: "1" });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await run({ client, cwd, codex, claude, traces });
  } finally {
    await client.close();
    await server.close();
    await jobs.dispose();
    await registry.dispose();
    await traces.flush();
    await rm(cwd, { recursive: true, force: true });
  }
}

for (const tool of turnTools) {
  test(`${tool} resolves each intensity before dispatch and traces the chosen model`, async () => {
    await withServer(async ({ client, cwd, codex, traces }) => {
      for (const intensity of ["high", "medium", "low"] as const) {
        const expected = DEFAULT_MODEL_CONFIG.tiers[intensity];
        const response = await call(client, tool, { cwd, prompt: `${tool}-${intensity}`, task_intensity: intensity });
        expect(response.isError).not.toBe(true);
        expect(response.structuredContent?.model).toBe(expected);
        const finished = tool === "agent_start_task" ? await waitForJob(client, response.structuredContent?.job_id) : response;
        expect(finished.structuredContent?.model).toBe(expected);
        expect(codex.calls.at(-1)?.model).toBe(expected);
        const snapshot = await traces.getTraceSnapshot();
        const trace = snapshot.sessions.flatMap((session) => session.turns).find((turn) => turn.trace_id === response.structuredContent?.trace_id);
        expect(trace).toMatchObject({ status: "completed", model: expected, provider: "codex", tool });
      }
      const explicit = await call(client, tool, { provider: "codex", cwd, prompt: `${tool}-override`, task_intensity: "high", model: "user-selected-model" });
      expect(explicit.isError).not.toBe(true);
      if (tool === "agent_start_task") await waitForJob(client, explicit.structuredContent?.job_id);
      expect(codex.calls.at(-1)?.model).toBe("user-selected-model");
      expect(explicit.structuredContent?.model).toBe("user-selected-model");
    });
  });
}

test("intensity preserves Claude defaults and explicit models work for a non-Codex provider", async () => {
  await withServer(async ({ client, cwd, codex, claude }) => {
    for (const tool of turnTools) {
      const automatic = await call(client, tool, { cwd, prompt: `${tool}-claude-default`, task_intensity: "high" });
      expect(automatic.isError).not.toBe(true);
      const finished = tool === "agent_start_task" ? await waitForJob(client, automatic.structuredContent?.job_id) : automatic;
      expect(finished.structuredContent?.model).toBe("claude-code-default");
      expect(claude.calls.at(-1)?.model).toBeUndefined();

      const explicit = await call(client, tool, { provider: "claude-code", cwd, prompt: `${tool}-claude-explicit`, task_intensity: "low", model: "claude-custom" });
      expect(explicit.isError).not.toBe(true);
      if (tool === "agent_start_task") await waitForJob(client, explicit.structuredContent?.job_id);
      expect(claude.calls.at(-1)?.model).toBe("claude-custom");
      expect(explicit.structuredContent?.model).toBe("claude-custom");
    }
    expect(codex.calls).toHaveLength(0);
    const codexOverride = await call(client, "agent_ask", { provider: "codex", cwd, prompt: "explicit-codex-routing", task_intensity: "high" });
    expect(codexOverride.isError).not.toBe(true);
    expect(codex.calls[0]?.model).toBe(DEFAULT_MODEL_CONFIG.tiers.high);
    expect(codexOverride.structuredContent?.model).toBe(DEFAULT_MODEL_CONFIG.tiers.high);
  }, { defaultProvider: "claude-code" });
});

test("omitting intensity preserves provider model selection and traces the reported model", async () => {
  await withServer(async ({ client, cwd, codex, traces }) => {
    const response = await call(client, "agent_ask", { cwd, prompt: "provider-default" });
    expect(response.isError).not.toBe(true);
    expect(codex.calls[0]?.model).toBeUndefined();
    expect(response.structuredContent?.model).toBe("codex-default");
    expect((await traces.getTraceSnapshot()).latest_trace?.model).toBe("codex-default");
  });
  await withServer(async ({ client, cwd, codex, traces }) => {
    const response = await call(client, "agent_run_task", { cwd, prompt: "provider-reported-alias", task_intensity: "medium" });
    expect(response.isError).not.toBe(true);
    expect(codex.calls[0]?.model).toBe(DEFAULT_MODEL_CONFIG.tiers.medium);
    expect(response.structuredContent?.model).toBe("actual-serving-model");
    expect((await traces.getTraceSnapshot()).latest_trace?.model).toBe("actual-serving-model");

    const started = await call(client, "agent_start_task", { cwd, prompt: "background-provider-reported-alias", task_intensity: "low" });
    expect(started.isError).not.toBe(true);
    expect(started.structuredContent?.model).toBe(DEFAULT_MODEL_CONFIG.tiers.low);
    const finished = await waitForJob(client, started.structuredContent?.job_id);
    expect(finished.structuredContent?.model).toBe("actual-serving-model");
    expect(finished.structuredContent?.result).toMatchObject({ model: "actual-serving-model" });
    expect((await traces.getTraceSnapshot()).latest_trace?.model).toBe("actual-serving-model");
  }, { reportedModel: "actual-serving-model" });
});

test("App model configuration tools expose defaults, save immediately, and reset the model-visible mapping", async () => {
  await withServer(async ({ client, cwd, codex }) => {
    const tools = (await client.listTools()).tools;
    for (const name of ["agent_app_get_model_config", "agent_app_set_model_config"]) {
      expect(tools.find((tool) => tool.name === name)?._meta?.ui).toMatchObject({ visibility: ["app"] });
    }
    const initial = await call(client, "agent_app_get_model_config");
    expect(initial.isError).not.toBe(true);
    expect(initial.structuredContent).toMatchObject({ tiers: DEFAULT_MODEL_CONFIG.tiers, defaults: DEFAULT_MODEL_CONFIG.tiers });
    const saved = await call(client, "agent_app_set_model_config", { tiers });
    expect(saved.isError).not.toBe(true);
    expect(saved.structuredContent).toMatchObject({ tiers, defaults: DEFAULT_MODEL_CONFIG.tiers });
    expect((await call(client, "agent_app_get_model_config")).structuredContent?.tiers).toEqual(tiers);
    const models = await call(client, "agent_list_models");
    expect(models.structuredContent?.task_intensity_models).toEqual(tiers);
    const claudeModels = await call(client, "agent_list_models", { provider: "claude-code" });
    expect(claudeModels.structuredContent).not.toHaveProperty("task_intensity_models");

    await call(client, "agent_ask", { cwd, prompt: "use-saved-high", task_intensity: "high" });
    expect(codex.calls.at(-1)?.model).toBe(tiers.high);
    const reset = await call(client, "agent_app_set_model_config", { reset: true });
    expect(reset.isError).not.toBe(true);
    expect(reset.structuredContent).toMatchObject({ tiers: DEFAULT_MODEL_CONFIG.tiers, defaults: DEFAULT_MODEL_CONFIG.tiers });
    expect((await call(client, "agent_list_models")).structuredContent?.task_intensity_models).toEqual(DEFAULT_MODEL_CONFIG.tiers);
    await call(client, "agent_ask", { cwd, prompt: "use-restored-low", task_intensity: "low" });
    expect(codex.calls.at(-1)?.model).toBe(DEFAULT_MODEL_CONFIG.tiers.low);
  });
});

test("MCP config and intensity validation reject invalid values without changing saved config or launching turns", async () => {
  await withServer(async ({ client, cwd, codex, traces }) => {
    await call(client, "agent_app_set_model_config", { tiers });
    for (const args of [
      {},
      { tiers: { high: "valid", medium: "valid" } },
      { tiers: { ...tiers, high: "" } },
      { tiers: { ...tiers, medium: "   " } },
      { tiers: { ...tiers, low: 123 } },
      { tiers: { ...tiers, low: "x".repeat(257) } },
      { tiers: { ...tiers, high: "invalid\nmodel" } },
      { reset: "true" },
      { reset: true, tiers },
      { tiers, unexpected: true },
    ]) {
      expect((await call(client, "agent_app_set_model_config", args)).isError).toBe(true);
    }
    expect((await call(client, "agent_app_get_model_config")).structuredContent?.tiers).toEqual(tiers);
    for (const tool of turnTools) {
      expect((await call(client, tool, { cwd, prompt: "invalid-intensity", task_intensity: "maximum" })).isError).toBe(true);
    }
    expect(codex.calls).toHaveLength(0);
    expect((await traces.getTraceSnapshot()).summary.turn_count).toBe(0);
  });
});

test("saved configuration survives a new server and failed disk saves return an App error", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agy-model-config-mcp-"));
  try {
    const filePath = join(directory, "models.json");
    await withServer(async ({ client }) => {
      expect((await call(client, "agent_app_set_model_config", { tiers })).isError).not.toBe(true);
    }, { modelConfigStore: new ModelConfigStore({ filePath }) });
    await withServer(async ({ client, cwd, codex }) => {
      expect((await call(client, "agent_app_get_model_config")).structuredContent?.tiers).toEqual(tiers);
      await call(client, "agent_run_task", { provider: "codex", cwd, prompt: "after-server-restart", task_intensity: "medium" });
      expect(codex.calls[0]?.model).toBe(tiers.medium);
      const updated = { ...tiers, medium: "updated-by-another-monitor" };
      await new ModelConfigStore({ filePath }).save({ tiers: updated });
      await call(client, "agent_ask", { cwd, prompt: "after-external-save", task_intensity: "medium" });
      expect(codex.calls.at(-1)?.model).toBe(updated.medium);
      expect((await call(client, "agent_app_get_model_config")).structuredContent?.tiers).toEqual(updated);
    }, { modelConfigStore: new ModelConfigStore({ filePath }) });

    const blocked = join(directory, "file-in-place-of-directory");
    await writeFile(blocked, "regular file");
    await withServer(async ({ client, cwd, codex, claude }) => {
      const failed = await call(client, "agent_app_set_model_config", { tiers });
      expect(failed.isError).toBe(true);
      expect((await call(client, "agent_app_get_model_config")).isError).toBe(true);
      const automatic = await call(client, "agent_ask", { cwd, prompt: "unreadable-config", task_intensity: "high" });
      expect(automatic.isError).toBe(true);
      expect(codex.calls).toHaveLength(0);
      const explicit = await call(client, "agent_ask", { cwd, prompt: "explicit-bypasses-unreadable-config", task_intensity: "high", model: "user-requested" });
      expect(explicit.isError).not.toBe(true);
      expect(codex.calls[0]?.model).toBe("user-requested");
      const independent = await call(client, "agent_ask", { provider: "claude-code", cwd, prompt: "claude-bypasses-unreadable-config", task_intensity: "high" });
      expect(independent.isError).not.toBe(true);
      expect(claude.calls[0]?.model).toBeUndefined();
    }, { modelConfigStore: new ModelConfigStore({ filePath: join(blocked, "models.json") }) });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
