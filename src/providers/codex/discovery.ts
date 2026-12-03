import { constants } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ModelInfo } from "../../core/types.ts";

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

async function executable(path: string): Promise<string | undefined> {
  try {
    const absolutePath = resolve(path);
    const info = await stat(absolutePath);
    if (!info.isFile()) return undefined;
    await access(absolutePath, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return absolutePath;
  } catch {
    return undefined;
  }
}

async function windowsCandidates(env: NodeJS.ProcessEnv): Promise<string[]> {
  const localAppData = env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  const programFiles = env.ProgramFiles ?? "C:\\Program Files";
  const localWindowsApps = join(localAppData, "Microsoft", "WindowsApps");
  const windowsApps = [localWindowsApps, join(programFiles, "WindowsApps")];
  const paths = [join(localWindowsApps, "codex.exe"), join(programFiles, "OpenAI", "Codex", "resources", "codex.exe")];
  for (const directory of windowsApps) {
    const packages = await readdir(directory).catch(() => []);
    for (const name of packages.filter((entry) => /^OpenAI\.Codex_/i.test(entry))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
      const base = join(directory, name);
      paths.push(join(base, "codex.exe"), join(base, "app", "resources", "codex.exe"), join(base, "resources", "codex.exe"));
    }
  }
  return paths;
}

/** Discover an executable for the official CLI. CODEX_BIN accepts a path or a PATH command. */
export async function discoverCodex(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const lookup = (command: string): string | null => Bun.which(command, { PATH: env.PATH });
  const override = env.CODEX_BIN?.trim();
  if (override) {
    const provided = await executable(override);
    const located = provided ?? lookup(override);
    if (!located) throw new Error("CODEX_BIN does not point to an executable Codex CLI.");
    return located;
  }
  const fromPath = lookup("codex");
  if (fromPath) return fromPath;
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  const candidates = process.platform === "darwin" ? [
    "/Applications/Codex.app/Contents/Resources/codex",
    join(home, "Applications", "Codex.app", "Contents", "Resources", "codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
  ] : process.platform === "win32" ? await windowsCandidates(env) : [
    join(home, ".local", "bin", "codex"),
    "/usr/local/bin/codex",
  ];
  for (const path of candidates) {
    const located = await executable(path);
    if (located) return located;
  }
  return undefined;
}

export interface CodexSettings {
  model?: string;
  reasoningEffort?: string;
  cachedModels: ModelInfo[];
}

export function parseModel(value: unknown): ModelInfo | undefined {
  const model = record(value);
  const id = nonempty(model?.model) ?? nonempty(model?.slug) ?? nonempty(model?.id);
  if (!model || !id || model.hidden === true || model.visibility === "hide") return undefined;
  const efforts = model.supportedReasoningEfforts ?? model.supported_reasoning_levels ?? model.supported_reasoning_efforts;
  const defaultEffort = nonempty(model.defaultReasoningEffort) ?? nonempty(model.default_reasoning_level) ??
    nonempty(model.default_reasoning_effort);
  const isDefault = model.isDefault ?? model.is_default;
  const reasoningEfforts = Array.isArray(efforts) ? efforts.flatMap((value) => {
    const effort = record(value);
    const name = nonempty(value) ?? nonempty(effort?.reasoningEffort) ?? nonempty(effort?.effort);
    return name ? [name] : [];
  }) : [];
  return {
    id,
    display_name: nonempty(model.displayName) ?? nonempty(model.display_name) ?? id,
    description: nonempty(model.description),
    reasoning_efforts: [...new Set(reasoningEfforts)],
    default_reasoning_effort: defaultEffort,
    is_default: typeof isDefault === "boolean" ? isDefault : undefined,
  };
}

async function readConfig(path: string, parse: (text: string) => unknown, maxBytes: number): Promise<unknown> {
  try {
    const file = Bun.file(path);
    if (file.size === 0 || file.size > maxBytes) return undefined;
    return parse(await file.text());
  } catch {
    // The official CLI remains authoritative; cached configuration is advisory.
    return undefined;
  }
}

/** Read only model configuration and model metadata. Authentication is owned by the CLI. */
export async function readCodexSettings(env: NodeJS.ProcessEnv = process.env): Promise<CodexSettings> {
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  const codexHome = env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(home, ".codex");
  const [config, cache] = await Promise.all([
    readConfig(join(codexHome, "config.toml"), (value) => Bun.TOML.parse(value), 2 * 1024 * 1024),
    readConfig(join(codexHome, "models_cache.json"), (value): unknown => JSON.parse(value), 16 * 1024 * 1024),
  ]);
  const settings = record(config);
  const models = record(cache)?.models;
  const cachedModels = Array.isArray(models) ? models.flatMap((entry) => {
    const model = parseModel(entry);
    return model ? [model] : [];
  }) : [];
  return {
    model: nonempty(settings?.model),
    reasoningEffort: nonempty(settings?.model_reasoning_effort),
    cachedModels,
  };
}
