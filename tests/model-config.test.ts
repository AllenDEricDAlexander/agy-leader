import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MODEL_CONFIG, ModelConfigStore, modelConfigSchema, taskIntensitySchema } from "../src/core/model-config.ts";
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
  return { tiers: { high: `${model}-high`, medium: `${model}-medium`, low: `${model}-low` } };
}

test("model configuration defaults and intensity validation are stable and memory reads are isolated", async () => {
  const store = new ModelConfigStore({ filePath: null });
  expect(store.filePath).toBeNull();
  expect(await store.read()).toEqual({ tiers: { high: "GPT-6.2-astra", medium: "gpt-6.2-sol", low: "gpt-6-luna" } });
  expect(taskIntensitySchema.parse("high")).toBe("high");
  expect(taskIntensitySchema.safeParse("very-high").success).toBe(false);
  const first = await store.read();
  first.tiers.high = "local edit";
  expect(await store.read()).toEqual(DEFAULT_MODEL_CONFIG);
  const saved = await store.save(config("custom"));
  saved.tiers.low = "modified return value";
  expect(await store.read()).toEqual(config("custom"));
  await store.save(DEFAULT_MODEL_CONFIG);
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

test("saves validate model IDs and reject invalid updates without changing durable settings", () => withFixture(async (root) => {
  const path = join(root, "config.json");
  const store = new ModelConfigStore({ filePath: path });
  await store.save(config("current"));
  const invalid = [
    { tiers: { high: " ", medium: "valid", low: "valid" } },
    { tiers: { high: "valid\ninvalid", medium: "valid", low: "valid" } },
    { tiers: { high: "x".repeat(257), medium: "valid", low: "valid" } },
    { tiers: { high: 42, medium: "valid", low: "valid" } },
    { tiers: { high: "valid", medium: "valid", low: "valid", extra: "unknown" } },
    { tiers: { high: "valid", medium: "valid", low: "valid" }, unexpected: true },
  ];
  for (const value of invalid) {
    await expect(store.save(value as ModelConfig)).rejects.toThrow();
    expect(await store.read()).toEqual(config("current"));
  }
  await store.save({ tiers: { high: " custom-high ", medium: "custom medium", low: "custom-low" } });
  expect((await store.read()).tiers).toEqual({ high: "custom-high", medium: "custom medium", low: "custom-low" });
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
    const prefix = current.tiers.high.slice(0, -"-high".length);
    expect(current).toEqual(config(prefix));
  }
  await Promise.all(writes);
  expect(candidates).toContainEqual(await first.read());
  expect(await first.read()).toEqual(await second.read());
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
