import { expect, test } from "bun:test";
import { ProviderRegistry } from "../src/core/registry.ts";
import { MockProvider } from "./helpers/mock-provider.ts";

test("routes default and explicit strategies and rejects duplicate or unknown ids", async () => {
  const a = new MockProvider("codex");
  const b = new MockProvider("gemini-cli");
  const registry = new ProviderRegistry(b.id).register(a).register(b);
  try {
    expect(registry.get()).toBe(b);
    expect(registry.get(a.id)).toBe(a);
    expect(await registry.get(b.id).listModels()).toMatchObject({ provider: "gemini-cli" });
    expect(() => registry.get("other")).toThrow("Registered providers: codex, gemini-cli");
    expect(() => registry.register(new MockProvider(b.id))).toThrow("already registered");
  } finally {
    await registry.dispose();
  }
  await registry.dispose();
  expect(a.disposed).toBe(1);
  expect(b.disposed).toBe(1);
  expect(() => registry.get()).toThrow("closed");
});

test("reads the environment default with Codex as the fallback", async () => {
  const previous = process.env.DEFAULT_AGENT_PROVIDER;
  const a = new MockProvider("codex");
  const b = new MockProvider("claude-code");
  try {
    process.env.DEFAULT_AGENT_PROVIDER = b.id;
    const configured = new ProviderRegistry().register(a).register(b);
    expect(configured.get()).toBe(b);
    await configured.dispose();
    delete process.env.DEFAULT_AGENT_PROVIDER;
    const fallback = new ProviderRegistry().register(a).register(b);
    expect(fallback.get()).toBe(a);
    await fallback.dispose();
  } finally {
    if (previous === undefined) delete process.env.DEFAULT_AGENT_PROVIDER;
    else process.env.DEFAULT_AGENT_PROVIDER = previous;
  }
});

test("isolates unhealthy strategies and only checks the requested one when filtered", async () => {
  const a = new MockProvider("codex");
  const b = new MockProvider("claude-code");
  a.healthError = new Error("not installed");
  const registry = new ProviderRegistry(a.id).register(a).register(b);
  try {
    expect(await registry.list(b.id)).toMatchObject([
      { id: b.id, health: { healthy: true }, capabilities: { supportsInterrupt: true } },
    ]);
    expect(a.healthChecks).toBe(0);
    const providers = await registry.list();
    expect(providers).toMatchObject([
      { id: a.id, health: { healthy: false, message: "not installed" } },
      { id: b.id, health: { healthy: true } },
    ]);
    providers[0]?.capabilities.supportedSandboxes.pop();
    expect(a.capabilities.supportedSandboxes).toEqual(["read-only", "workspace-write"]);
  } finally {
    await registry.dispose();
  }
});
