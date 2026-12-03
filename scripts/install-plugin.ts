import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_ID = "agy-leader";
const LEGACY_PLUGIN_ID = "multi-cli-agent";
const LEGACY_SERVER_IDS = ["multi-agent", LEGACY_PLUGIN_ID];
const PACKAGE_ENTRIES = [
  ".gitignore", "assets", "bun.lock", "crates", "docs", "LICENSE", "package.json",
  "plugin.json", "README.md", "rules", "scripts", "skills", "src", "tests", "tsconfig.json", "ui",
];
const DEV_LINK_MARKER = ".agy-leader-dev-link.json";
const REQUIRED_UI = ["sidebar.html", "dashboard.html"];
const USAGE = "Usage: bun run install:plugin [--symlink] [--config-dir <directory>]";

interface InstallOptions {
  symlink: boolean;
  configDir: string;
}

function parseOptions(args: string[]): InstallOptions {
  const options: InstallOptions = { symlink: false, configDir: join(homedir(), ".gemini", "config") };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--symlink") {
      options.symlink = true;
    } else if (arg === "--config-dir") {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new Error("--config-dir requires a directory");
      options.configDir = resolve(value);
    } else {
      throw new Error(`Unknown option ${arg}. ${USAGE}`);
    }
  }
  return options;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function existing(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return !path || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

async function runBun(command: string, cwd: string, args: string[]): Promise<void> {
  const child = Bun.spawn([command, ...args], { cwd, stdio: ["ignore", "inherit", "inherit"] });
  const exit = await child.exited;
  if (exit !== 0) throw new Error(`bun ${args.join(" ")} failed (exit ${exit})`);
}

async function checkUi(root: string): Promise<void> {
  for (const filename of REQUIRED_UI) {
    const path = join(root, "ui", "dist", filename);
    const info = await stat(path).catch((error: unknown) => {
      if (isMissing(error)) throw new Error(`MCP App build did not create ${path}`);
      throw error;
    });
    if (!info.isFile() || info.size === 0) throw new Error(`Invalid MCP App artifact: ${path}`);
  }
}

async function warnAboutLegacyInstall(configDir: string): Promise<void> {
  const legacyPluginPath = join(configDir, "plugins", LEGACY_PLUGIN_ID);
  try {
    if (await existing(legacyPluginPath)) {
      console.error(`Found the legacy plugin at ${legacyPluginPath}. Disable or remove it in Antigravity to avoid duplicate tools.`);
    }
  } catch {
    console.error(`Could not inspect ${legacyPluginPath} for the legacy plugin.`);
  }

  const path = join(configDir, "mcp_config.json");
  try {
    const config: unknown = JSON.parse(await readFile(path, "utf8"));
    if (typeof config !== "object" || config === null || !("mcpServers" in config)) return;
    const servers = config.mcpServers;
    if (typeof servers !== "object" || servers === null) return;
    for (const id of LEGACY_SERVER_IDS) {
      if (Object.hasOwn(servers, id)) {
        console.error(`Found the legacy "${id}" entry in ${path}. Disable or remove it in Antigravity to avoid duplicate tools.`);
      }
    }
  } catch (error) {
    if (!isMissing(error)) console.error(`Could not inspect ${path} for legacy MCP entries.`);
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

async function installedEnv(root: string): Promise<Record<string, unknown> | undefined> {
  try {
    const config = object(JSON.parse(await readFile(join(root, "mcp_config.json"), "utf8")));
    return object(object(object(config?.mcpServers)?.[PLUGIN_ID])?.env);
  } catch (error) {
    if (isMissing(error)) return undefined;
    // Never echo JSON parse errors: they can include credentials from the config file.
    throw new Error("Could not read the installed MCP configuration. Review it before refreshing the development install.");
  }
}

async function writeMcpConfig(root: string, runtimeRoot: string, command: string, env?: Record<string, unknown>): Promise<void> {
  const config = {
    mcpServers: { [PLUGIN_ID]: { command, args: ["run", join(runtimeRoot, "src", "index.ts")], ...(env ? { env } : {}) } },
  };
  const target = join(root, "mcp_config.json");
  const temporary = join(root, `.mcp_config.${crypto.randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function copyBundle(root: string, staging: string): Promise<void> {
  for (const entry of PACKAGE_ENTRIES) {
    await cp(join(root, entry), join(staging, entry), {
      recursive: true,
      filter(path) {
        const name = basename(path);
        return !["target", "node_modules", ".git", ".DS_Store", ".cache", "coverage"].includes(name) &&
          !/^\.env(?:\.|$)|\.(?:tmp|log)$/.test(name);
      },
    });
  }
}

function devLinkMarker(root: string): string {
  return `${JSON.stringify({ source: root })}\n`;
}

async function linkBundle(root: string, staging: string): Promise<void> {
  for (const entry of PACKAGE_ENTRIES) {
    const source = join(root, entry);
    const directory = (await stat(source)).isDirectory();
    const type = directory ? (process.platform === "win32" ? "junction" : "dir") : "file";
    await symlink(source, join(staging, entry), type);
  }
  await writeFile(join(staging, DEV_LINK_MARKER), devLinkMarker(root), { flag: "wx" });
}

async function isOwnedDevInstall(destination: string, root: string): Promise<boolean> {
  if (!(await existing(destination))?.isDirectory()) return false;
  const marker = join(destination, DEV_LINK_MARKER);
  if (!(await existing(marker))?.isFile() || await readFile(marker, "utf8") !== devLinkMarker(root)) return false;
  // A marker is not sufficient if the installed components have been replaced.
  for (const entry of PACKAGE_ENTRIES) {
    const installed = join(destination, entry);
    if (!(await existing(installed))?.isSymbolicLink()) return false;
    if (await realpath(installed).catch(() => undefined) !== await realpath(join(root, entry))) return false;
  }
  return true;
}

async function installPlugin(options: InstallOptions): Promise<string> {
  const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
  // Look up a stable PATH entry when available so upgrading Bun does not invalidate a Cellar path.
  const command = Bun.which("bun") ?? process.execPath;
  await warnAboutLegacyInstall(options.configDir);

  const plugins = join(options.configDir, "plugins");
  await mkdir(plugins, { recursive: true });
  const pluginDir = await realpath(plugins);
  const destination = join(pluginDir, PLUGIN_ID);
  if (inside(root, destination) || inside(destination, root)) {
    throw new Error("The plugin install directory and project directory must be separate.");
  }
  const refreshDev = options.symlink && await isOwnedDevInstall(destination, root);
  if (!refreshDev && await existing(destination)) {
    throw new Error(`Plugin path already exists: ${destination}. Move the existing installation before installing another copy.`);
  }

  await runBun(command, root, ["install", "--frozen-lockfile"]);
  await runBun(command, root, ["run", "build:ui"]);
  await checkUi(root);

  if (refreshDev) {
    // Recheck ownership after building before touching the installed configuration.
    if (!await isOwnedDevInstall(destination, root)) throw new Error(`Plugin path changed during installation: ${destination}`);
    await writeMcpConfig(destination, destination, command, await installedEnv(destination));
    return destination;
  }

  const staging = await mkdtemp(join(pluginDir, `.${PLUGIN_ID}-install-`));
  try {
    if (options.symlink) {
      await linkBundle(root, staging);
    } else {
      await copyBundle(root, staging);
      await runBun(command, staging, ["install", "--frozen-lockfile"]);
    }
    await writeMcpConfig(staging, destination, command);
    await checkUi(staging);
    if (await existing(destination)) throw new Error(`Plugin path appeared during installation: ${destination}`);
    await rename(staging, destination);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return destination;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && ["--help", "-h"].includes(args[0]!)) {
    console.log(USAGE);
  } else {
    try {
      const path = await installPlugin(parseOptions(args));
      console.log(`Installed ${PLUGIN_ID} at ${path}\nOpen or reload Antigravity and check Customizations > Installed.`);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
