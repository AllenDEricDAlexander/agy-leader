import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobManager } from "../src/core/job-manager.ts";
import { DEFAULT_MODEL_CONFIG, ModelConfigStore, reasoningEffortOptions } from "../src/core/model-config.ts";
import type { ModelConfig } from "../src/core/model-config.ts";
import { ProviderRegistry } from "../src/core/registry.ts";
import { TraceStore } from "../src/core/trace-store.ts";
import { createMcpServer } from "../src/mcp/server.ts";
import { MockProvider, turnResult } from "./helpers/mock-provider.ts";

const turnTools = ["agent_ask", "agent_run_task", "agent_start_task"] as const;
const providers: ModelConfig["providers"] = {
  codex: {
    high: { model: "gpt-6.2-astra", reasoning_effort: "ultra" },
    medium: { model: "gpt-6.2-sol", reasoning_effort: "xhigh" },
    low: { model: "gpt-6-luna", reasoning_effort: "" },
  },
  "claude-code": {
    high: { model: "claude-opus-custom", reasoning_effort: "max" },
    medium: { model: "claude-sonnet-custom", reasoning_effort: "medium" },
    low: { model: "claude-haiku-custom", reasoning_effort: "low" },
  },
};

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
    const result = { ...turnResult(provider, req), thread_id: req.thread_id ?? req.prompt, model, reasoning_effort: req.reasoning_effort };
    emit?.({ type: "session", thread_id: result.thread_id, turn_id: result.turn_id, model, reasoning_effort: result.reasoning_effort });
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
  test(`${tool} resolves and traces each provider's model and effort, with per-field overrides`, async () => {
    const modelConfigStore = new ModelConfigStore({ filePath: null });
    await modelConfigStore.save({ providers });
    await withServer(async ({ client, cwd, codex, claude, traces }) => {
      async function run(args: Record<string, unknown>, model: string, effort: string, target: MockProvider) {
        const response = await call(client, tool, { cwd, prompt: `${tool}-${JSON.stringify(args)}`, ...args });
        expect(response.isError).not.toBe(true);
        const finished = tool === "agent_start_task" ? await waitForJob(client, response.structuredContent?.job_id) : response;
        expect(finished.structuredContent?.model).toBe(model);
        expect(finished.structuredContent?.reasoning_effort).toBe(effort || undefined);
        expect(target.calls.at(-1)?.model).toBe(model);
        expect(target.calls.at(-1)?.reasoning_effort).toBe(effort || undefined);
        const snapshot = await traces.getTraceSnapshot();
        const trace = snapshot.sessions.flatMap((session) => session.turns).find((turn) => turn.trace_id === response.structuredContent?.trace_id);
        expect(trace).toMatchObject({ status: "completed", model, provider: target.id, tool });
        expect(trace?.reasoning_effort).toBe(effort || undefined);
      }
      for (const provider of ["codex", "claude-code"] as const) {
        const target = provider === "codex" ? codex : claude;
        const tiers = providers[provider];
        for (const intensity of ["high", "medium", "low"] as const) {
          const expected = tiers[intensity];
          await run({ provider, task_intensity: intensity }, expected.model, expected.reasoning_effort, target);
        }
        const task = { provider, task_intensity: "high" };
        await run({ ...task, model: "user-selected-model" }, "user-selected-model", tiers.high.reasoning_effort, target);
        await run({ ...task, reasoning_effort: "low" }, tiers.high.model, "low", target);
        await run({ ...task, model: "user-selected-model", reasoning_effort: "" }, "user-selected-model", "", target);
      }
      const claudeHigh = providers["claude-code"].high;
      await run({ task_intensity: "high" }, claudeHigh.model, claudeHigh.reasoning_effort, claude);
    }, { defaultProvider: "claude-code", modelConfigStore });
  });
}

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
    expect(codex.calls[0]?.model).toBe(DEFAULT_MODEL_CONFIG.providers.codex.medium.model);
    expect(response.structuredContent?.model).toBe("actual-serving-model");
    expect((await traces.getTraceSnapshot()).latest_trace?.model).toBe("actual-serving-model");

    const started = await call(client, "agent_start_task", { cwd, prompt: "background-provider-reported-alias", task_intensity: "low" });
    expect(started.isError).not.toBe(true);
    expect(started.structuredContent?.model).toBe(DEFAULT_MODEL_CONFIG.providers.codex.low.model);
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
    expect(initial.structuredContent).toEqual({
      providers: DEFAULT_MODEL_CONFIG.providers,
      defaults: DEFAULT_MODEL_CONFIG.providers,
      reasoning_effort_options: reasoningEffortOptions,
      file_path: null,
    });
    const codexOnly = await call(client, "agent_app_set_model_config", { provider: "codex", tiers: providers.codex });
    expect(codexOnly.structuredContent?.providers).toEqual({ ...DEFAULT_MODEL_CONFIG.providers, codex: providers.codex });
    expect((await call(client, "agent_app_set_model_config", { providers })).structuredContent?.providers).toEqual(providers);
    const scoped = await call(client, "agent_app_get_model_config", { provider: "claude-code" });
    expect(scoped.structuredContent).toEqual({
      providers: { "claude-code": providers["claude-code"] },
      defaults: { "claude-code": DEFAULT_MODEL_CONFIG.providers["claude-code"] },
      reasoning_effort_options: { "claude-code": reasoningEffortOptions["claude-code"] },
      file_path: null,
    });
    for (const provider of ["codex", "claude-code"] as const) {
      const models = await call(client, "agent_list_models", { provider });
      expect(models.structuredContent?.task_intensity_models).toEqual(providers[provider]);
    }

    await call(client, "agent_ask", { cwd, prompt: "use-saved-high", task_intensity: "high" });
    expect(codex.calls.at(-1)).toMatchObject(providers.codex.high);
    const reset = await call(client, "agent_app_set_model_config", { provider: "codex", reset_to_defaults: true });
    expect(reset.isError).not.toBe(true);
    expect(reset.structuredContent?.providers).toEqual({ ...providers, codex: DEFAULT_MODEL_CONFIG.providers.codex });
    expect((await call(client, "agent_list_models")).structuredContent?.task_intensity_models).toEqual(DEFAULT_MODEL_CONFIG.providers.codex);
    await call(client, "agent_ask", { cwd, prompt: "use-restored-low", task_intensity: "low" });
    expect(codex.calls.at(-1)).toMatchObject(DEFAULT_MODEL_CONFIG.providers.codex.low);
    const resetAll = await call(client, "agent_app_set_model_config", { reset_to_defaults: true });
    expect(resetAll.structuredContent?.providers).toEqual(DEFAULT_MODEL_CONFIG.providers);
  });
});

test("MCP config and intensity validation reject invalid values without changing saved config or launching turns", async () => {
  await withServer(async ({ client, cwd, codex, claude, traces }) => {
    await call(client, "agent_app_set_model_config", { providers });
    const tiers = providers.codex;
    const claudeTiers = providers["claude-code"];
    for (const args of [
      {},
      { tiers },
      { provider: "codex", tiers: { high: tiers.high, medium: tiers.medium } },
      { provider: "codex", tiers: { ...tiers, high: { ...tiers.high, model: "   " } } },
      { provider: "claude-code", tiers: { ...claudeTiers, low: { ...claudeTiers.low, reasoning_effort: "ultra" } } },
      { provider: "codex", tiers: claudeTiers },
      { provider: "claude-code", tiers },
      { reset_to_defaults: "true" },
      { reset_to_defaults: true, providers },
      { provider: "codex", tiers, unexpected: true },
    ]) {
      expect((await call(client, "agent_app_set_model_config", args)).isError).toBe(true);
    }
    expect((await call(client, "agent_app_get_model_config")).structuredContent?.providers).toEqual(providers);
    for (const tool of turnTools) {
      expect((await call(client, tool, { cwd, prompt: "invalid-intensity", task_intensity: "maximum" })).isError).toBe(true);
      expect((await call(client, tool, { cwd, prompt: "wrong provider", provider: "codex", model: "claude-opus-4-7" })).isError).toBe(true);
      expect((await call(client, tool, { cwd, prompt: "wrong provider", provider: "claude-code", model: "GPT-6.2-astra" })).isError).toBe(true);
      expect((await call(client, tool, { cwd, prompt: "invalid effort", provider: "claude-code", reasoning_effort: "ultra" })).isError).toBe(true);
    }
    expect(codex.calls).toHaveLength(0);
    expect(claude.calls).toHaveLength(0);
    expect((await traces.getTraceSnapshot()).summary.turn_count).toBe(0);
  });
});

test("saved configuration survives a new server and failed disk saves return an App error", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agy-model-config-mcp-"));
  try {
    const filePath = join(directory, "models.json");
    await withServer(async ({ client }) => {
      expect((await call(client, "agent_app_set_model_config", { providers })).isError).not.toBe(true);
    }, { modelConfigStore: new ModelConfigStore({ filePath }) });
    await withServer(async ({ client, cwd, codex }) => {
      expect((await call(client, "agent_app_get_model_config")).structuredContent?.providers).toEqual(providers);
      await call(client, "agent_run_task", { provider: "codex", cwd, prompt: "after-server-restart", task_intensity: "medium" });
      expect(codex.calls[0]).toMatchObject(providers.codex.medium);
      const updated = { ...providers.codex, medium: { ...providers.codex.medium, model: "updated-by-another-monitor" } };
      await new ModelConfigStore({ filePath }).saveProvider("codex", updated);
      await call(client, "agent_ask", { cwd, prompt: "after-external-save", task_intensity: "medium" });
      expect(codex.calls.at(-1)).toMatchObject(updated.medium);
      expect((await call(client, "agent_app_get_model_config")).structuredContent?.providers).toEqual({ ...providers, codex: updated });
    }, { modelConfigStore: new ModelConfigStore({ filePath }) });

    const blocked = join(directory, "file-in-place-of-directory");
    await writeFile(blocked, "regular file");
    await withServer(async ({ client, cwd, codex, claude }) => {
      const failed = await call(client, "agent_app_set_model_config", { providers });
      expect(failed.isError).toBe(true);
      expect((await call(client, "agent_app_get_model_config")).isError).toBe(true);
      const automatic = await call(client, "agent_ask", { cwd, prompt: "unreadable-config", task_intensity: "high" });
      expect(automatic.isError).toBe(true);
      expect(codex.calls).toHaveLength(0);
      const explicit = await call(client, "agent_ask", { cwd, prompt: "explicit-bypasses-unreadable-config", task_intensity: "high", model: "user-requested", reasoning_effort: "" });
      expect(explicit.isError).not.toBe(true);
      expect(codex.calls[0]?.model).toBe("user-requested");
      const independent = await call(client, "agent_ask", { provider: "claude-code", cwd, prompt: "no-intensity-bypasses-unreadable-config" });
      expect(independent.isError).not.toBe(true);
      expect(claude.calls[0]?.model).toBeUndefined();
    }, { modelConfigStore: new ModelConfigStore({ filePath: join(blocked, "models.json") }) });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
