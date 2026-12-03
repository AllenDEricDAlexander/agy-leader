import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

export const taskIntensitySchema = z.enum(["high", "medium", "low"]);
export type TaskIntensity = z.infer<typeof taskIntensitySchema>;

const modelIdSchema = z.string().trim().min(1).max(256)
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "Model ID must not contain control characters");

export const modelTiersSchema = z.object({
  high: modelIdSchema,
  medium: modelIdSchema,
  low: modelIdSchema,
}).strict();

export const modelConfigSchema = z.object({ tiers: modelTiersSchema }).strict();
export type ModelConfig = z.infer<typeof modelConfigSchema>;

export const DEFAULT_MODEL_CONFIG: ModelConfig = Object.freeze({
  tiers: Object.freeze({ high: "GPT-6.2-astra", medium: "gpt-6.2-sol", low: "gpt-6-luna" }),
});

export interface ModelConfigStoreOptions {
  /** null keeps settings in memory without opening a file. */
  filePath?: string | null;
}

function defaultFilePath(): string {
  return process.env.AGY_LEADER_MODEL_CONFIG_FILE?.trim() ||
    join(homedir(), ".gemini", "config", "agy-leader-model-config.json");
}

/** Whole-document saves are atomic. Across instances the last rename wins. */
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
    if (this.filePath === null) return modelConfigSchema.parse(this.#memory);
    try {
      // Re-read so every server process observes the latest saved mapping.
      return modelConfigSchema.parse(JSON.parse(await readFile(this.filePath, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError || error instanceof z.ZodError) {
        return modelConfigSchema.parse(DEFAULT_MODEL_CONFIG);
      }
      throw error;
    }
  }

  async save(config: ModelConfig): Promise<ModelConfig> {
    const validated = modelConfigSchema.parse(config);
    const operation = this.#pending.then(async () => {
      if (this.filePath === null) {
        this.#memory = validated;
      } else {
        await mkdir(dirname(this.filePath), { recursive: true });
        const temporary = `${this.filePath}.${crypto.randomUUID()}.tmp`;
        try {
          await writeFile(temporary, JSON.stringify(validated, null, 2) + "\n", { flag: "wx", mode: 0o600 });
          await rename(temporary, this.filePath);
        } finally {
          await rm(temporary, { force: true }).catch(() => undefined);
        }
      }
      return modelConfigSchema.parse(validated);
    });
    // A failed write must not prevent later retries.
    this.#pending = operation.then(() => undefined, () => undefined);
    return operation;
  }
}
