import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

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
