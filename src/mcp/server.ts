import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { isWasmActive, truncateUtf8Bytes } from "../core/accelerator.ts";
import { AuditedTurnError, executeAuditedTurn, JobManager, WorktreeTurnError, withWorktree } from "../core/job-manager.ts";
import type { ProviderRegistry } from "../core/registry.ts";
import { DEFAULT_MODEL_CONFIG, ModelConfigStore, modelTiersSchema, taskIntensitySchema } from "../core/model-config.ts";
import type { ModelConfig } from "../core/model-config.ts";
import type { TurnRequest } from "../core/types.ts";
import type { WorktreeManager } from "../core/worktree.ts";
import { TraceStore } from "../core/trace-store.ts";
import { getUiBuildStatus, registerUiResources, UI_RESOURCES } from "./ui-resources.ts";

const providerArg = z.string().min(1).max(128).optional().describe("Registered provider id; defaults to DEFAULT_AGENT_PROVIDER or codex");
const cwdArg = z.string().min(1).max(4096).refine(isAbsolute, "cwd must be an absolute path");
const turnArgs = {
  provider: providerArg,
  prompt: z.string().max(2_000_000).refine((s) => s.trim().length > 0, "prompt must not be empty"),
  thread_id: z.string().min(1).max(1024).optional(),
  model: z.string().min(1).max(256).optional().describe("Explicit model ID. Overrides task_intensity for any provider."),
  task_intensity: taskIntensitySchema.optional().describe("Codex model tier: high for complex architecture or risky changes, medium for routine implementation and reviews, low for simple questions or mechanical edits. Other providers keep their own model defaults."),
  reasoning_effort: z.string().min(1).max(64).optional(),
  idle_timeout_ms: z.number().int().min(1).max(3_600_000).optional().describe("Maximum silence between provider events"),
  hard_timeout_ms: z.number().int().min(1).max(86_400_000).optional().describe("Absolute turn time limit"),
};

const worktreeArgs = {
  isolate_worktree: z.boolean().optional().describe("Run in an isolated detached Git worktree based on committed HEAD"),
  worktree_id: z.string().min(1).max(128).optional().describe("Reuse an existing managed worktree; implies isolation"),
  worktree_cleanup: z.enum(["keep_on_changes", "always", "keep"]).optional().describe("Default keep_on_changes retains pending work for review"),
};

interface ResultContext { provider?: string; model?: string; reasoning_effort?: string; thread_id?: string }
const encoder = new TextEncoder();
function headerValue(value: string | undefined): string {
  return truncateUtf8Bytes((value ?? "-").replace(/[\r\n\[\]|]/g, " "), 100);
}

/** Keep the model-facing text bounded and valid JSON; retain full data for UI clients. */
export function formatToolResult(data: object, context: ResultContext = {}, maxBytes = 16_384, isError = false): CallToolResult {
  const budget = Math.max(1024, Math.min(1_048_576, maxBytes));
  const header = `[Provider: ${headerValue(context.provider)} | Model: ${headerValue(context.model)} | Reasoning: ${headerValue(context.reasoning_effort)} | Thread: ${headerValue(context.thread_id)}]`;
  const json = JSON.stringify(data, (key, value: unknown) => key === "steps" ? undefined : value);
  const bodyBudget = budget - encoder.encode(header + "\n").byteLength;
  let body = json;
  if (encoder.encode(body).byteLength > bodyBudget) {
    let lo = 0;
    let hi = bodyBudget;
    body = JSON.stringify({ truncated: true, preview: "" });
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const candidate = JSON.stringify({ truncated: true, preview: truncateUtf8Bytes(json, mid) });
      if (encoder.encode(candidate).byteLength <= bodyBudget) {
        body = candidate;
        lo = mid + 1;
      } else hi = mid - 1;
    }
  }
  return {
    content: [{ type: "text", text: `${header}\n${body}` }],
    structuredContent: { ...data },
    ...(isError ? { isError: true } : {}),
  };
}

async function workspace(cwd: string): Promise<string> {
  const canonical = await realpath(cwd);
  if (!(await stat(canonical)).isDirectory()) throw new Error("cwd must be an existing directory");
  return canonical;
}

export interface McpServerOptions {
  maxTextBytes?: number;
  traceStore?: TraceStore;
  worktreeManager?: WorktreeManager;
  modelConfigStore?: ModelConfigStore;
}

export function createMcpServer(registry: ProviderRegistry, jobManager: JobManager | undefined = undefined, options: McpServerOptions = {}): McpServer {
  const jobs = jobManager ?? new JobManager(registry, { worktreeManager: options.worktreeManager });
  if (options.worktreeManager && jobs.worktreeManager !== options.worktreeManager) {
    throw new Error("MCP server and JobManager must share the same WorktreeManager.");
  }
  const worktrees = jobs.worktreeManager;
  const server = new McpServer({ name: "agy-leader", version: "0.3.0" });
  // Libraries/tests default to memory-only storage. The executable injects the durable store.
  const traces = options.traceStore ?? new TraceStore({ filePath: null });
  const modelConfig = options.modelConfigStore ?? new ModelConfigStore({ filePath: null });
  // Keep observing through transport shutdown: interrupted turns still need their final audit.
  jobs.eventBus.addSink?.(traces);
  registerUiResources(server);
  const format = (data: object, context: ResultContext, isError = false) => formatToolResult(data, context, options.maxTextBytes, isError);
  const contextFor = (provider?: string): ResultContext => ({ provider: provider ?? registry.defaultProviderId });
  async function guarded(provider: string | undefined, action: () => Promise<CallToolResult>): Promise<CallToolResult> {
    try { return await action(); }
    catch (error) {
      return format({ error: error instanceof Error ? error.message : String(error), ...(error instanceof AuditedTurnError || error instanceof WorktreeTurnError ? { git_audit: error.gitAudit } : {}), ...(error instanceof WorktreeTurnError ? { worktree: error.worktree } : {}) }, contextFor(provider), true);
    }
  }

  type DispatchArgs = Omit<TurnRequest, "cwd" | "sandbox" | "signal"> & { cwd: string; provider?: string };
  async function dispatch(tool: "agent_ask" | "agent_run_task" | "agent_start_task", args: DispatchArgs, sandbox: TurnRequest["sandbox"], signal: AbortSignal): Promise<CallToolResult> {
    const provider = args.provider ?? registry.defaultProviderId;
    let model = args.model;
    if (model === undefined && provider === "codex" && args.task_intensity) {
      model = (await modelConfig.read()).tiers[args.task_intensity];
    }
    const traceId = await traces.begin({ tool, provider, cwd: args.cwd, prompt: args.prompt, sandbox, thread_id: args.thread_id, model, reasoning_effort: args.reasoning_effort, isolated_worktree: Boolean(args.isolate_worktree || args.worktree_id), worktree_id: args.worktree_id });
    try {
      const req: TurnRequest = { ...args, model, cwd: await workspace(args.cwd), sandbox, trace_id: traceId, ...(tool === "agent_start_task" ? {} : { signal }) };
      signal.throwIfAborted();
      if (tool === "agent_start_task") {
        const job = jobs.start(req, provider);
        traces.bindJob(traceId, job.job_id);
        return format({ ...job, trace_id: traceId }, job);
      }
      const result = await executeAuditedTurn(registry.get(provider), req, undefined, jobs.eventBus, undefined, worktrees);
      const response = format({ ...result, trace_id: traceId }, result);
      await traces.finish(traceId, { status: result.status, result });
      return response;
    } catch (error) {
      await traces.finish(traceId, {
        status: signal.aborted ? "cancelled" : "failed",
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof AuditedTurnError || error instanceof WorktreeTurnError ? { git_audit: error.gitAudit } : {}), ...(error instanceof WorktreeTurnError ? { worktree: error.worktree } : {}),
      });
      throw error;
    }
  }

  server.registerTool("agent_list_providers", {
    description: "List registered CLI agent strategies, capabilities and connection health.",
    inputSchema: { provider: providerArg },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ provider }) => guarded(provider, async () => format({ default_provider: registry.defaultProviderId, providers: await registry.list(provider) }, contextFor(provider))));

  server.registerTool("agent_list_models", {
    description: "List models, supported reasoning efforts and provider defaults. Codex also returns its current task_intensity_models mapping.",
    inputSchema: { provider: providerArg },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, ({ provider }) => guarded(provider, async () => {
    const result = await registry.get(provider).listModels();
    const data = result.provider === "codex" ? { ...result, task_intensity_models: (await modelConfig.read()).tiers } : result;
    return format(data, { provider: result.provider, model: result.default_model, reasoning_effort: result.default_reasoning_effort });
  }));

  server.registerTool("agent_ask", {
    description: "Ask or review in a read-only sandbox. With no cwd, use a managed temporary directory. Supply thread_id to continue a session.",
    inputSchema: { ...turnArgs, cwd: cwdArg.optional() },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, (args, extra) => guarded(args.provider, async () => {
    const temp = args.cwd ? undefined : await mkdtemp(join(tmpdir(), "agent-mcp-ask-"));
    try {
      return await dispatch("agent_ask", { ...args, cwd: args.cwd ?? temp! }, "read-only", extra.signal);
    } finally {
      if (temp) await rm(temp, { recursive: true, force: true }).catch((error: unknown) => console.error("[mcp] temporary directory cleanup failed:", String(error)));
    }
  }));

  server.registerTool("agent_run_task", {
    description: "Run a coding task synchronously and audit workspace changes before/after. Default sandbox: workspace-write.",
    inputSchema: { ...turnArgs, ...worktreeArgs, cwd: cwdArg, sandbox: z.enum(["read-only", "workspace-write"]).default("workspace-write") },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, (args, extra) => guarded(args.provider, async () => {
    return await dispatch("agent_run_task", args, args.sandbox, extra.signal);
  }));

  server.registerTool("agent_start_task", {
    description: "Start a background task, immediately return job_id, and poll agent_task_status for progress and results.",
    inputSchema: { ...turnArgs, ...worktreeArgs, cwd: cwdArg, sandbox: z.enum(["read-only", "workspace-write"]).default("workspace-write") },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, (args, extra) => guarded(args.provider, async () => {
    return await dispatch("agent_start_task", args, args.sandbox, extra.signal);
  }));

  server.registerTool("agent_task_status", {
    description: "Read a background job's state, elapsed time, last 12 steps, progress and final audited result.",
    inputSchema: { provider: providerArg, job_id: z.string().min(1) },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ provider, job_id }) => guarded(provider, async () => {
    const job = jobs.status(job_id, provider);
    return format(job, job);
  }));

  server.registerTool("agent_cancel_task", {
    description: "Cancel a background job and interrupt its active provider turn.",
    inputSchema: { provider: providerArg, job_id: z.string().min(1) },
    annotations: { readOnlyHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ["model", "app"] } },
  }, ({ provider, job_id }) => guarded(provider, async () => {
    const job = await jobs.cancel(job_id, provider);
    return format(job, job);
  }));

  server.registerTool("agent_manage_threads", {
    description: "List sessions, close (unload) one thread, or reset the provider's local connection. Reset interrupts active turns.",
    inputSchema: { provider: providerArg, action: z.enum(["list", "close", "reset"]), thread_id: z.string().min(1).max(1024).optional() },
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, ({ provider, action, thread_id }) => guarded(provider, async () => {
    if (action === "close" && !thread_id) throw new Error("thread_id is required for close");
    const result = await registry.get(provider).manageThreads(action, thread_id);
    return format(result, { provider: result.provider, thread_id: result.thread_id });
  }));

  server.registerTool("agent_manage_worktrees", {
    description: "List managed Git worktrees, review their complete base-commit diff, apply after conflict checks, or clean up inactive worktrees. Apply never commits the main repository.",
    inputSchema: {
      provider: providerArg,
      action: z.enum(["list", "diff", "apply", "cleanup"]),
      worktree_id: z.string().min(1).max(128).optional(),
      all: z.boolean().optional(),
      cleanup_after_apply: z.boolean().default(true),
      max_diff_bytes: z.number().int().min(1024).max(1_048_576).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, (args, extra) => guarded(args.provider, async () => {
    if (args.action === "list") return format({ worktrees: await worktrees.list() }, contextFor(args.provider));
    extra.signal.throwIfAborted();
    if (args.action === "cleanup" && args.all) {
      if (args.worktree_id) throw new Error("Choose worktree_id or all:true, not both.");
      return format(await worktrees.cleanupAll(), contextFor(args.provider));
    }
    if (!args.worktree_id) throw new Error("worktree_id is required for this action.");
    if (args.action === "diff") return format(await worktrees.diff(args.worktree_id, args.max_diff_bytes), contextFor(args.provider));
    if (args.action === "cleanup") return format(await worktrees.cleanup(args.worktree_id), contextFor(args.provider));
    const owned = (await worktrees.list()).find((item) => item.worktree_id === args.worktree_id);
    if (!owned) throw new Error("Unknown managed worktree.");
    return format(await withWorktree(owned.repo_root, extra.signal, () => {
      extra.signal.throwIfAborted();
      return worktrees.apply(args.worktree_id!, { cleanup_after_apply: args.cleanup_after_apply, signal: extra.signal });
    }), contextFor(args.provider));
  }));

  for (const [name, view, type, title] of [
    ["agent_open_status", "sidebar", "aux_pane", "AGY Leader · Trace"],
    ["agent_open_monitor", "dashboard", "global", "AGY Leader · Monitor"],
  ] as const) {
    registerAppTool(server, name, {
      description: view === "sidebar" ? "Open the live agent call-chain sidebar." : "Open the local Project and Session agent monitor.",
      inputSchema: { provider: providerArg },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_RESOURCES[view] }, "com.google.antigravity/ui": { entrypoints: [{ type, title }] } },
    }, ({ provider }) => guarded(provider, async () => format({ view, resource_uri: UI_RESOURCES[view] }, contextFor(provider))));
  }

  registerAppTool(server, "agent_app_traces", {
    description: "Read local MCP-originated trace snapshots directly from the monitoring app.",
    inputSchema: {
      project_path: cwdArg.optional(), provider: providerArg,
      status: z.enum(["running", "completed", "failed", "cancelled"]).optional(),
      session_key: z.string().min(1).max(2048).optional(),
      offset: z.number().int().min(0).max(2000).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ["app"] } },
  }, (args) => guarded(args.provider, async () => format(await traces.getTraceSnapshot(args), contextFor(args.provider))));

  registerAppTool(server, "agent_app_clear_traces", {
    description: "Clear completed local trace history, preserving active turns.",
    inputSchema: {},
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ["app"] } },
  }, () => guarded(undefined, async () => { await traces.clearHistory(); return format({ cleared: true }, contextFor()); }));

  const configResult = (config: ModelConfig) => format({ tiers: config.tiers, defaults: DEFAULT_MODEL_CONFIG.tiers }, contextFor("codex"));

  registerAppTool(server, "agent_app_get_model_config", {
    description: "Read the current and factory default Codex task intensity models.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ["app"] } },
  }, () => guarded("codex", async () => configResult(await modelConfig.read())));

  registerAppTool(server, "agent_app_set_model_config", {
    description: "Save all three Codex task intensity models or restore their factory defaults.",
    inputSchema: z.strictObject({
      tiers: modelTiersSchema.optional(),
      reset: z.literal(true).optional(),
    }).refine(({ tiers, reset }) => Boolean(tiers) !== Boolean(reset), "Provide either tiers or reset: true."),
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ["app"] } },
  }, ({ tiers }) => guarded("codex", async () => configResult(await modelConfig.save(tiers ? { tiers } : DEFAULT_MODEL_CONFIG))));

  registerAppTool(server, "agent_app_health", {
    description: "Check registered CLI strategies, accelerator and built local app assets.",
    inputSchema: { provider: providerArg },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ["app"] } },
  }, ({ provider }) => guarded(provider, async () => {
    const [providers, ui] = await Promise.all([registry.list(provider), getUiBuildStatus()]);
    return format({ providers: providers.map(({ id, display_name, health }) => ({ id, display_name, health })), wasm_active: isWasmActive(), ui }, contextFor(provider));
  }));

  return server;
}
