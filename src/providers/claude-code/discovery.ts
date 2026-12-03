import { constants } from "node:fs";
import { access, open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const MAX_SETTINGS_BYTES = 2 * 1024 * 1024;
const SETTINGS_ENV = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_FOUNDRY_BASE_URL", "ANTHROPIC_FOUNDRY_RESOURCE",
  "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_EFFORT_LEVEL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
  "ANTHROPIC_VERTEX_PROJECT_ID", "CLOUD_ML_REGION", "AWS_REGION", "AWS_PROFILE", "AWS_BEARER_TOKEN_BEDROCK",
] as const;

export interface ClaudeUserSettings {
  env: NodeJS.ProcessEnv;
  apiKeyHelper?: string;
  model?: string;
  effortLevel?: string;
}

export function configured(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function userSettingsDirectory(env: NodeJS.ProcessEnv): string {
  return configured(env.CLAUDE_CONFIG_DIR) ?? join(configured(env.HOME) ?? configured(env.USERPROFILE) ?? homedir(), ".claude");
}

/** Only read the trusted user settings file; never search the task's working directory. */
export async function readClaudeUserSettings(env: NodeJS.ProcessEnv): Promise<ClaudeUserSettings> {
  const empty = (): ClaudeUserSettings => ({ env: {} });
  const directory = userSettingsDirectory(env);
  // Relative paths would change meaning when the CLI starts in the task's cwd.
  if (!isAbsolute(directory)) return empty();
  try {
    const file = await open(join(directory, "settings.json"), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > MAX_SETTINGS_BYTES) return empty();
      // Bound the actual read as well, in case the file grows after stat().
      const buffer = Buffer.alloc(MAX_SETTINGS_BYTES + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size > MAX_SETTINGS_BYTES) return empty();
      const settings: unknown = JSON.parse(buffer.toString("utf8", 0, size));
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) return empty();
      const record = settings as Record<string, unknown>;
      const source = record.env && typeof record.env === "object" && !Array.isArray(record.env)
        ? record.env as Record<string, unknown> : {};
      const selected: NodeJS.ProcessEnv = {};
      for (const key of SETTINGS_ENV) {
        const value = configured(source[key]);
        if (value !== undefined) selected[key] = value;
      }
      return { env: selected, apiKeyHelper: configured(record.apiKeyHelper),
        model: configured(record.model), effortLevel: configured(record.effortLevel) };
    } finally { await file.close(); }
  } catch {
    // Missing, oversized, inaccessible or invalid settings must not expose private file contents.
    return empty();
  }
}

export async function claudeRuntimeConfig(base: NodeJS.ProcessEnv): Promise<ClaudeUserSettings> {
  const directory = userSettingsDirectory(base);
  if (!isAbsolute(directory)) throw new Error("Claude Code user configuration directory must be an absolute path.");
  const settings = await readClaudeUserSettings(base);
  const env: NodeJS.ProcessEnv = { ...base, CLAUDE_CONFIG_DIR: directory };
  for (const [key, value] of Object.entries(settings.env)) {
    if (!configured(env[key])) env[key] = value;
  }
  const model = configured(base.ANTHROPIC_MODEL) ?? configured(base.ANTHROPIC_DEFAULT_MODEL) ??
    settings.env.ANTHROPIC_MODEL ?? settings.env.ANTHROPIC_DEFAULT_MODEL ?? settings.model;
  const effortLevel = configured(base.CLAUDE_CODE_EFFORT_LEVEL) ?? settings.env.CLAUDE_CODE_EFFORT_LEVEL ?? settings.effortLevel;
  if (model) env.ANTHROPIC_MODEL = model;
  if (effortLevel) env.CLAUDE_CODE_EFFORT_LEVEL = effortLevel;
  const apiKeyHelper = configured(env.ANTHROPIC_API_KEY) || configured(env.ANTHROPIC_AUTH_TOKEN)
    ? undefined : settings.apiKeyHelper;
  return { env, model, effortLevel, apiKeyHelper };
}

async function executable(path: string): Promise<string | undefined> {
  try {
    const absolute = resolve(path);
    if (!(await stat(absolute)).isFile()) return undefined;
    await access(absolute, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return absolute;
  } catch {
    return undefined;
  }
}

/** Find the local official CLI without launching a shell, reading auth files or downloading it. */
export async function discoverClaude(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  // Bun cannot execute Windows .cmd or .bat shims without cmd.exe. Prefer the native binary.
  const which = (name: string) => Bun.which(name, { PATH: env.PATH });
  const supported = (path: string | null | undefined): string | undefined => path &&
    (process.platform !== "win32" || !/\.(?:bat|cmd|ps1)$/i.test(path)) ? path : undefined;
  const override = env.CLAUDE_BIN?.trim();
  if (override) {
    const located = supported(await executable(override)) ?? supported(which(override));
    if (!located) throw new Error("CLAUDE_BIN does not point to an executable Claude Code binary.");
    return located;
  }

  const fromPath = process.platform === "win32" ? supported(which("claude.exe")) : supported(which("claude"));
  if (fromPath) return fromPath;
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  const candidates = process.platform === "win32" ? [
    join(home, ".local", "bin", "claude.exe"),
    join(home, ".claude", "local", "claude.exe"),
    join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Microsoft", "WinGet", "Links", "claude.exe"),
    join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Programs", "Claude", "claude.exe"),
  ] : [
    join(home, ".claude", "local", "claude"),
    join(home, ".local", "bin", "claude"),
    ...(process.platform === "darwin" ? ["/opt/homebrew/bin/claude"] : []),
    "/usr/local/bin/claude",
  ];
  for (const path of candidates) {
    const located = await executable(path);
    if (located) return located;
  }
  return undefined;
}
