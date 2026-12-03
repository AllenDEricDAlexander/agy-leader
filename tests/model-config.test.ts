import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MODEL_CONFIG, ModelConfigStore, modelConfigSchema, reasoningEffortOptions, taskIntensitySchema } from "../src/core/model-config.ts";
import type { ModelConfig } from "../src/core/model-config.ts";

async function withFixture(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "agy-model-config-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function config(model: string): ModelConfig {
  return {
    providers: {
      codex: {
        high: { model: `${model}-high`, reasoning_effort: "ultra" },
        medium: { model: `${model}-medium`, reasoning_effort: "medium" },
        low: { model: `${model}-low`, reasoning_effort: "low" },
      },
      "claude-code": {
        high: { model: `${model}-claude-high`, reasoning_effort: "max" },
        medium: { model: `${model}-claude-medium`, reasoning_effort: "xhigh" },
        low: { model: `${model}-claude-low`, reasoning_effort: "" },
      },
    },
  };
}

test("model configuration defaults and intensity validation are stable and memory reads are isolated", async () => {
  const store = new ModelConfigStore({ filePath: null });
  expect(store.filePath).toBeNull();
  expect((await store.read()).providers).toEqual({
    codex: {
      high: { model: "gpt-6.2-astra", reasoning_effort: "high" },
      medium: { model: "gpt-6.2-sol", reasoning_effort: "medium" },
      low: { model: "gpt-6-luna", reasoning_effort: "low" },
    },
    "claude-code": {
      high: { model: "opus", reasoning_effort: "high" },
      medium: { model: "sonnet", reasoning_effort: "medium" },
      low: { model: "haiku", reasoning_effort: "low" },
    },
  });
  expect(reasoningEffortOptions).toEqual({
    codex: ["", "low", "medium", "high", "xhigh", "max", "ultra"],
    "claude-code": ["", "low", "medium", "high", "xhigh", "max"],
  });
  expect(taskIntensitySchema.parse("high")).toBe("high");
  expect(taskIntensitySchema.safeParse("very-high").success).toBe(false);
  const first = await store.read();
  first.providers.codex.high.model = "local edit";
  expect(await store.read()).toEqual(DEFAULT_MODEL_CONFIG);
  const saved = await store.save(config("custom"));
  saved.providers["claude-code"].low.model = "modified return value";
  expect(await store.read()).toEqual(config("custom"));
  await store.reset();
  expect(await store.read()).toEqual(DEFAULT_MODEL_CONFIG);
});

test("model config path uses the environment override and defaults to the Gemini config directory", () => {
  const previous = process.env.AGY_LEADER_MODEL_CONFIG_FILE;
  try {
    process.env.AGY_LEADER_MODEL_CONFIG_FILE = "";
    expect(new ModelConfigStore().filePath).toBe(join(homedir(), ".gemini", "config", "agy-leader-model-config.json"));
    const file = join(tmpdir(), "custom-model-config.json");
    process.env.AGY_LEADER_MODEL_CONFIG_FILE = ` ${file} `;
    expect(new ModelConfigStore().filePath).toBe(file);
    expect(new ModelConfigStore({ filePath: null }).filePath).toBeNull();
    expect(new ModelConfigStore({ filePath: join(tmpdir(), "injected.json") }).filePath).toBe(join(tmpdir(), "injected.json"));
  } finally {
    if (previous === undefined) delete process.env.AGY_LEADER_MODEL_CONFIG_FILE;
    else process.env.AGY_LEADER_MODEL_CONFIG_FILE = previous;
  }
});

test("missing and damaged files fall back to defaults without modifying the original data", () => withFixture(async (root) => {
  const path = join(root, "config.json");
  const store = new ModelConfigStore({ filePath: path });
  expect(await store.read()).toEqual(DEFAULT_MODEL_CONFIG);
  expect(await readdir(root)).toEqual([]);
  for (const contents of ["{broken", "null", JSON.stringify({ tiers: { high: "one", medium: "two" } }), JSON.stringify({ tiers: { high: "", medium: "two", low: "three" } })]) {
    await writeFile(path, contents);
    expect(await store.read()).toEqual(DEFAULT_MODEL_CONFIG);
    expect(await readFile(path, "utf8")).toBe(contents);
  }
  await store.save(config("recovered"));
  expect(await store.read()).toEqual(config("recovered"));
}));

test("valid legacy choices migrate on the next save and keep inheriting Codex reasoning effort", () => withFixture(async (root) => {
  const path = join(root, "config.json");
  const legacy = JSON.stringify({ tiers: { high: "GPT-6.2-astra", medium: "private-code-reviewer", low: "quick-model" } });
  await writeFile(path, legacy);
  const store = new ModelConfigStore({ filePath: path });
  const migrated = await store.read();
  expect(migrated.providers.codex).toEqual({
    high: { model: "GPT-6.2-astra", reasoning_effort: "" },
    medium: { model: "private-code-reviewer", reasoning_effort: "" },
    low: { model: "quick-model", reasoning_effort: "" },
  });
  expect(migrated.providers["claude-code"]).toEqual(DEFAULT_MODEL_CONFIG.providers["claude-code"]);
  expect(await readFile(path, "utf8")).toBe(legacy);

  const updated = await store.saveProvider("claude-code", config("custom").providers["claude-code"]);
  expect(updated.providers.codex).toEqual(migrated.providers.codex);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual(updated);
  expect(await store.read()).toEqual(updated);
}));

test("legacy migration replaces a mismatched model and preserves compatible tiers", () => withFixture(async (root) => {
  const path = join(root, "config.json");
  await writeFile(path, JSON.stringify({ tiers: { high: "opus", medium: "private-medium", low: "private-low" } }));
  const store = new ModelConfigStore({ filePath: path });
  expect((await store.read()).providers.codex).toEqual({
    high: { model: DEFAULT_MODEL_CONFIG.providers.codex.high.model, reasoning_effort: "" },
    medium: { model: "private-medium", reasoning_effort: "" },
    low: { model: "private-low", reasoning_effort: "" },
  });
}));

test("provider-specific resets and recovery preserve the sibling's saved mapping", () => withFixture(async (root) => {
  const path = join(root, "config.json");
  const store = new ModelConfigStore({ filePath: path });
  const custom = config("current");
  const malformed = JSON.stringify({ providers: { codex: custom.providers.codex, "claude-code": null } });
  await writeFile(path, malformed);
  expect((await store.read()).providers).toEqual({ ...DEFAULT_MODEL_CONFIG.providers, codex: custom.providers.codex });
  expect(await readFile(path, "utf8")).toBe(malformed);
  expect(await store.saveProvider("claude-code", custom.providers["claude-code"])).toEqual(custom);
  expect(await store.reset("codex")).toEqual({
    providers: { ...custom.providers, codex: DEFAULT_MODEL_CONFIG.providers.codex },
  });
  expect(await store.reset()).toEqual(DEFAULT_MODEL_CONFIG);
  expect(await store.read()).toEqual(DEFAULT_MODEL_CONFIG);
}));

test("saves validate provider-specific model IDs and effort without changing durable settings on failure", () => withFixture(async (root) => {
  const path = join(root, "config.json");
  const store = new ModelConfigStore({ filePath: path });
  const current = config("current");
  const { codex } = current.providers;
  const claude = current.providers["claude-code"];
  await store.save(current);
  const invalidCodex = [
    ...[" ", "valid\ninvalid", "x".repeat(257), 42, "Claude-Sonnet-5", "sonnet[1m]", "us.anthropic.claude-haiku-4-5"]
      .map((model) => ({ ...codex, high: { ...codex.high, model } })),
    { ...codex, high: { model: "custom-codex", reasoning_effort: "none" } },
    { ...codex, high: { model: "custom-codex" } },
    { ...codex, extra: "unknown" },
  ];
  for (const value of invalidCodex) {
    await expect(store.saveProvider("codex", value as typeof codex)).rejects.toThrow();
  }
  for (const value of [
    { ...claude, low: { model: "custom-haiku", reasoning_effort: "ultra" } },
    ...["GPT-6.2-astra", "openai/gpt-6-luna", "o3-mini"].map((model) => ({ ...claude, low: { ...claude.low, model } })),
  ]) {
    await expect(store.saveProvider("claude-code", value as typeof claude)).rejects.toThrow();
  }
  await expect(store.save({ ...current, unexpected: true } as ModelConfig)).rejects.toThrow();
  expect(await store.read()).toEqual(current);
  await store.saveProvider("codex", { ...codex, high: { model: " custom-high ", reasoning_effort: "" } });
  expect((await store.read()).providers.codex.high).toEqual({ model: "custom-high", reasoning_effort: "" });
}));

test("atomic saves replace the file and readers in other instances see complete latest settings", () => withFixture(async (root) => {
  const path = join(root, "nested", "config.json");
  const writer = new ModelConfigStore({ filePath: path });
  const reader = new ModelConfigStore({ filePath: path });
  await writer.save(config("first"));
  const original = await stat(path);
  expect(await reader.read()).toEqual(config("first"));
  await writer.save(config("second"));
  const replaced = await stat(path);
  expect(replaced.ino).not.toBe(original.ino);
  if (process.platform !== "win32") expect(replaced.mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual(config("second"));
  expect(await reader.read()).toEqual(config("second"));
  expect(await readdir(join(root, "nested"))).toEqual(["config.json"]);
}));

test("concurrent writers publish whole configs while reads never see truncated JSON", () => withFixture(async (root) => {
  const path = join(root, "config.json");
  const first = new ModelConfigStore({ filePath: path });
  const second = new ModelConfigStore({ filePath: path });
  await first.save(config("initial"));
  const candidates = Array.from({ length: 20 }, (_, index) => config(`version-${index}`));
  const writes = candidates.map((value, index) => (index % 2 ? second : first).save(value));
  for (let index = 0; index < 30; index++) {
    const current = modelConfigSchema.parse(JSON.parse(await readFile(path, "utf8")));
    const prefix = current.providers.codex.high.model.slice(0, -"-high".length);
    expect(current).toEqual(config(prefix));
  }
  await Promise.all(writes);
  expect(candidates).toContainEqual(await first.read());
  expect(await first.read()).toEqual(await second.read());
  expect(await readdir(root)).toEqual(["config.json"]);
}));

test("independent MCP processes save their provider without overwriting the other provider", () => withFixture(async (root) => {
  const path = join(root, "config.json");
  const moduleUrl = new URL("../src/core/model-config.ts", import.meta.url).href;
  const source = `
    import { ModelConfigStore } from ${JSON.stringify(moduleUrl)};
    const [filePath, provider, tiers] = process.argv.slice(1);
    const store = new ModelConfigStore({ filePath });
    for (let i = 0; i < 6; i++) await store.saveProvider(provider, JSON.parse(tiers));
  `;
  const { providers } = config("parallel");
  const results = await Promise.all(Object.entries(providers).map(async ([provider, tiers]) => {
    const child = Bun.spawn([process.execPath, "-e", source, path, provider, JSON.stringify(tiers)], {
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    return { code, stderr };
  }));
  expect(results).toEqual([{ code: 0, stderr: "" }, { code: 0, stderr: "" }]);
  expect(await new ModelConfigStore({ filePath: path }).read()).toEqual({ providers });
  expect(await readdir(root)).toEqual(["config.json"]);
}));

test("a failed atomic replacement cleans temporary files and a later save can succeed", () => withFixture(async (root) => {
  const path = join(root, "config.json");
  await mkdir(path);
  await writeFile(join(path, "preserved.txt"), "preserved");
  const store = new ModelConfigStore({ filePath: path });
  await expect(store.read()).rejects.toThrow();
  await expect(store.save(config("cannot-replace-directory"))).rejects.toThrow();
  expect(await readFile(join(path, "preserved.txt"), "utf8")).toBe("preserved");
  expect(await readdir(root)).toEqual(["config.json"]);
  await rm(path, { recursive: true });
  await store.save(config("retried"));
  expect(await store.read()).toEqual(config("retried"));
}));
