import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { withFileWriteLock } from "./file-write-lock.ts";

export const taskIntensitySchema = z.enum(["high", "medium", "low"]);
export type TaskIntensity = z.infer<typeof taskIntensitySchema>;

export const modelConfigProviderSchema = z.enum(["codex", "claude-code"]);
export type ModelConfigProvider = z.infer<typeof modelConfigProviderSchema>;

const claudeEfforts = Object.freeze(["", "low", "medium", "high", "xhigh", "max"] as const);
export const reasoningEffortOptions = Object.freeze({
  codex: Object.freeze([...claudeEfforts, "ultra"] as const),
  "claude-code": claudeEfforts,
});

const providerReasoningEffortSchemas = {
  codex: z.enum(reasoningEffortOptions.codex),
  "claude-code": z.enum(reasoningEffortOptions["claude-code"]),
};
type ReasoningEffort = z.infer<typeof providerReasoningEffortSchemas.codex>;

const modelIdSchema = z.string().trim().min(1).max(256)
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "Model ID must not contain control characters");

const claudeModelPattern = /^(?:(?:(?:[a-z0-9-]+\.)?anthropic[/.])?claude-|(?:best|fable|mythos|opus|opusplan|sonnet|haiku)(?:\[1m\])?$)/i;
const codexModelPattern = /^(?:openai[/.])?(?:(?:chat)?gpt|codex|o\d+)(?:-|$)/i;

export const providerModelIdSchemas = {
  codex: modelIdSchema.refine((model) => !claudeModelPattern.test(model), "Choose a Codex model for Codex."),
  "claude-code": modelIdSchema.refine((model) => !codexModelPattern.test(model), "Choose a Claude Code model for Claude Code."),
};

function tiersSchema<T extends z.ZodType>(tier: T) {
  return z.object({ high: tier, medium: tier, low: tier }).strict();
}

export const providerModelTiersSchemas = {
  codex: tiersSchema(z.object({
    model: providerModelIdSchemas.codex,
    reasoning_effort: providerReasoningEffortSchemas.codex,
  }).strict()),
  "claude-code": tiersSchema(z.object({
    model: providerModelIdSchemas["claude-code"],
    reasoning_effort: providerReasoningEffortSchemas["claude-code"],
  }).strict()),
};

export const modelConfigSchema = z.object({ providers: z.object(providerModelTiersSchemas).strict() }).strict();
export type ModelConfig = z.infer<typeof modelConfigSchema>;
export type ProviderModelTiers = ModelConfig["providers"][ModelConfigProvider];

function defaultTier<E extends ReasoningEffort>(model: string, reasoning_effort: E) {
  return Object.freeze({ model, reasoning_effort });
}

export const DEFAULT_MODEL_CONFIG: ModelConfig = Object.freeze({
  providers: Object.freeze({
    codex: Object.freeze({
      high: defaultTier("gpt-6.2-astra", "high"),
      medium: defaultTier("gpt-6.2-sol", "medium"),
      low: defaultTier("gpt-6-luna", "low"),
    }),
    "claude-code": Object.freeze({
      high: defaultTier("opus", "high"),
      medium: defaultTier("sonnet", "medium"),
      low: defaultTier("haiku", "low"),
    }),
  }),
});

const storedModelConfigSchema = z.object({
  providers: z.object({
    codex: providerModelTiersSchemas.codex.catch(() =>
      providerModelTiersSchemas.codex.parse(DEFAULT_MODEL_CONFIG.providers.codex)),
    "claude-code": providerModelTiersSchemas["claude-code"].catch(() =>
      providerModelTiersSchemas["claude-code"].parse(DEFAULT_MODEL_CONFIG.providers["claude-code"])),
  }).strict(),
}).strict();
const legacyModelConfigSchema = z.object({ tiers: tiersSchema(modelIdSchema) }).strict();

export interface ModelConfigStoreOptions {
  /** null keeps settings in memory without opening a file. */
  filePath?: string | null;
}

function defaultFilePath(): string {
  return process.env.AGY_LEADER_MODEL_CONFIG_FILE?.trim() ||
    join(homedir(), ".gemini", "config", "agy-leader-model-config.json");
}

function parseStoredConfig(input: unknown): ModelConfig {
  const stored = storedModelConfigSchema.safeParse(input);
  if (stored.success) return stored.data;

  const defaults = modelConfigSchema.parse(DEFAULT_MODEL_CONFIG);
  const legacy = legacyModelConfigSchema.safeParse(input);
  if (legacy.success) {
    for (const intensity of taskIntensitySchema.options) {
      const model = providerModelIdSchemas.codex.safeParse(legacy.data.tiers[intensity]);
      // Legacy settings had no effort override. Keep the provider's runtime behavior.
      defaults.providers.codex[intensity] = {
        model: model.success ? model.data : defaults.providers.codex[intensity].model,
        reasoning_effort: "",
      };
    }
  }
  return defaults;
}

/** Serializes provider updates across processes and publishes each document atomically. */
export class ModelConfigStore {
  readonly filePath: string | null;
  #memory = modelConfigSchema.parse(DEFAULT_MODEL_CONFIG);
  #pending: Promise<void> = Promise.resolve();

  constructor(options: ModelConfigStoreOptions = {}) {
    const location = options.filePath === undefined ? defaultFilePath() : options.filePath;
    this.filePath = location === null ? null : resolve(location);
  }

  async read(): Promise<ModelConfig> {
    await this.#pending;
    return this.#readCurrent();
  }

  async save(config: ModelConfig): Promise<ModelConfig> {
    const validated = modelConfigSchema.parse(config);
    return this.#save(() => validated);
  }

  async saveProvider(provider: ModelConfigProvider, tiers: ProviderModelTiers): Promise<ModelConfig> {
    const key = modelConfigProviderSchema.parse(provider);
    const validated = providerModelTiersSchemas[key].parse(tiers);
    return this.#save(async () => {
      const current = await this.#readCurrent();
      return modelConfigSchema.parse({ providers: { ...current.providers, [key]: validated } });
    });
  }

  async reset(provider?: ModelConfigProvider): Promise<ModelConfig> {
    return provider === undefined ? this.save(DEFAULT_MODEL_CONFIG) :
      this.saveProvider(provider, DEFAULT_MODEL_CONFIG.providers[provider]);
  }

  async #readCurrent(): Promise<ModelConfig> {
    if (this.filePath === null) return modelConfigSchema.parse(this.#memory);
    try {
      // Re-read so every server process observes the latest saved mapping.
      return parseStoredConfig(JSON.parse(await readFile(this.filePath, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) {
        return modelConfigSchema.parse(DEFAULT_MODEL_CONFIG);
      }
      throw error;
    }
  }

  #save(build: () => ModelConfig | Promise<ModelConfig>): Promise<ModelConfig> {
    const operation = this.#pending.then(async () => {
      const path = this.filePath;
      if (path === null) {
        this.#memory = await build();
        return modelConfigSchema.parse(this.#memory);
      }

      await mkdir(dirname(path), { recursive: true });
      return withFileWriteLock(path, "Model settings file is locked by another MCP process.", async () => {
        const config = await build();
        const temporary = `${path}.${crypto.randomUUID()}.tmp`;
        try {
          await writeFile(temporary, JSON.stringify(config, null, 2) + "\n", { flag: "wx", mode: 0o600 });
          await rename(temporary, path);
        } finally {
          await rm(temporary, { force: true }).catch(() => undefined);
        }
        return config;
      });
    });
    // A failed write must not prevent later retries.
    this.#pending = operation.then(() => undefined, () => undefined);
    return operation;
  }
}
