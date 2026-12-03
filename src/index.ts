#!/usr/bin/env bun
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { initializeAccelerator, isWasmActive } from "./core/accelerator.ts";
import { JobManager } from "./core/job-manager.ts";
import { ModelConfigStore } from "./core/model-config.ts";
import { ProviderRegistry } from "./core/registry.ts";
import { CodexProvider } from "./providers/codex/index.ts";
import { ClaudeCodeProvider } from "./providers/claude-code/index.ts";
import { TraceStore } from "./core/trace-store.ts";
import { createMcpServer } from "./mcp/server.ts";
import { getUiBuildStatus } from "./mcp/ui-resources.ts";

/** Composition root: new backends require only a strategy implementation and registration here. */
export function createDefaultRegistry(): ProviderRegistry {
  return new ProviderRegistry().register(new CodexProvider()).register(new ClaudeCodeProvider());
}

export async function doctor(registry: ProviderRegistry): Promise<object> {
  await initializeAccelerator();
  const [providers, ui] = await Promise.all([registry.list(), getUiBuildStatus()]);
  let defaultProviderError: string | undefined;
  try { registry.get(); } catch (error) { defaultProviderError = String(error); }
  return {
    bun_version: Bun.version,
    platform: process.platform,
    architecture: process.arch,
    wasm_active: isWasmActive(),
    ui,
    default_provider: registry.defaultProviderId,
    ...(defaultProviderError ? { default_provider_error: defaultProviderError } : {}),
    healthy: !defaultProviderError && providers.length > 0 && providers.every((provider) => provider.health.healthy) && ui.sidebar.built && ui.dashboard.built,
    providers,
  };
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  if (args.some((arg) => arg !== "--doctor")) throw new Error("Usage: bun run src/index.ts [--doctor]");
  const registry = createDefaultRegistry();
  if (args.includes("--doctor")) {
    try { console.log(JSON.stringify(await doctor(registry), null, 2)); }
    finally { await registry.dispose(); }
    return;
  }
  await initializeAccelerator();
  // Fail immediately for invalid default routing, but discover/start Codex only on demand.
  registry.get();
  const jobs = new JobManager(registry);
  const traces = new TraceStore();
  const server = createMcpServer(registry, jobs, { traceStore: traces, modelConfigStore: new ModelConfigStore() });
  const transport = new StdioServerTransport();
  let closing: Promise<void> | undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
  const shutdown = (): Promise<void> => {
    closing ??= Promise.resolve().then(async () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      process.stdin.off("end", onSignal);
      await server.close();
      await jobs.dispose();
      await registry.dispose();
      await traces.flush();
      resolveClosed();
    });
    return closing;
  };
  const onSignal = () => { void shutdown().catch((error: unknown) => { console.error("[mcp] shutdown failed:", String(error)); process.exitCode = 1; resolveClosed(); }); };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  process.stdin.once("end", onSignal);
  server.server.onclose = onSignal;
  try {
    await server.connect(transport);
    await closed;
  } finally { await shutdown(); }
}

if (import.meta.main) {
  main().catch((error: unknown) => { console.error("[mcp] fatal:", error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
