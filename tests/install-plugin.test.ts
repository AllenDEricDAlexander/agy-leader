import { expect, test } from "bun:test";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

const repo = new URL("../", import.meta.url);

async function runBun(args: string[], cwd: string, cacheDir: string, executable = process.execPath) {
  const child = Bun.spawn([executable, ...args], {
    cwd,
    env: { ...process.env, BUN_INSTALL_CACHE_DIR: cacheDir },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exit, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  return { exit, stdout, stderr };
}

test("both install modes keep the source template portable and launch from another directory", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "agy-leader install "));
  try {
    const base = await realpath(fixture);
    const source = join(base, "source checkout");
    const cache = join(base, "bun-cache");
    for (const dir of ["assets", "crates", "docs", "rules", "scripts", "skills", "src", "tests", "ui", "tests/dependency"]) {
      await mkdir(join(source, dir), { recursive: true });
    }
    for (const file of [".gitignore", "LICENSE", "README.md", "mcp_config.json", "plugin.json", "tsconfig.json", "scripts/install-plugin.ts"]) {
      await copyFile(new URL(file, repo), join(source, file));
    }
    await Bun.write(join(source, "package.json"), JSON.stringify({
      name: "agy-leader-install-fixture",
      private: true,
      scripts: { "install:plugin": "bun run scripts/install-plugin.ts", "build:ui": "bun run scripts/build-ui.ts" },
      dependencies: { "local-fixture": "file:./tests/dependency" },
    }));
    await Bun.write(join(source, "tests/dependency/package.json"), JSON.stringify({ name: "local-fixture", version: "1.0.0" }));
    await Bun.write(join(source, "scripts/build-ui.ts"),
      'for (const view of ["sidebar", "dashboard"]) await Bun.write("ui/dist/" + view + ".html", view);\n');
    await Bun.write(join(source, "src/index.ts"), `console.log(Bun.file(new URL("../ui/dist/sidebar.html", import.meta.url)).size > 0 ? "ready" : "missing")`);
    const prepared = await runBun(["install", "--lockfile-only"], source, cache);
    expect(prepared.exit, prepared.stderr).toBe(0);
    const template = await readFile(join(source, "mcp_config.json"));

    for (const symlink of [false, true]) {
      const configDir = join(base, symlink ? "dev config" : "copy config");
      await mkdir(join(configDir, "plugins", "multi-cli-agent"), { recursive: true });
      const globalConfig = JSON.stringify({ plugins: { unrelated: { enabled: true } } });
      const globalMcpConfig = JSON.stringify({ mcpServers: { "multi-agent": { command: "previous" } } });
      await Bun.write(join(configDir, "config.json"), globalConfig);
      await Bun.write(join(configDir, "mcp_config.json"), globalMcpConfig);
      const args = ["run", "install:plugin", "--config-dir", configDir, ...(symlink ? ["--symlink"] : [])];
      const installed = await runBun(args, source, cache);
      expect(installed.exit, installed.stderr).toBe(0);
      expect(installed.stderr).toContain("Found the legacy plugin");
      expect(installed.stderr).toContain('legacy "multi-agent" entry');

      const plugin = join(configDir, "plugins", "agy-leader");
      const installedConfig = join(plugin, "mcp_config.json");
      expect((await lstat(plugin)).isDirectory()).toBe(true);
      expect((await lstat(join(plugin, "src"))).isSymbolicLink()).toBe(symlink);
      expect((await lstat(installedConfig)).isFile()).toBe(true);
      const { command, args: launchArgs } = (await Bun.file(installedConfig).json()).mcpServers["agy-leader"];
      expect(isAbsolute(command)).toBe(true);
      expect(launchArgs).toEqual(["run", join(plugin, "src", "index.ts")]);
      const launch = await runBun(launchArgs, base, cache, command);
      expect(launch).toMatchObject({ exit: 0, stdout: "ready\n" });

      const customEnv = { ANTHROPIC_API_KEY: "fixture-installed-api-key", ANTHROPIC_AUTH_TOKEN: "fixture-installed-token",
        ANTHROPIC_BASE_URL: "https://gateway.example.invalid", CUSTOM_SETTING: "keep me" };
      if (symlink) {
        const config = await Bun.file(installedConfig).json();
        config.mcpServers["agy-leader"].env = customEnv;
        await Bun.write(installedConfig, JSON.stringify(config));
      }
      const repeat = await runBun(args, source, cache);
      expect(repeat.exit, repeat.stderr).toBe(symlink ? 0 : 1);
      if (!symlink) expect(repeat.stderr).toContain("already exists");
      if (symlink) {
        expect((await Bun.file(installedConfig).json()).mcpServers["agy-leader"].env).toEqual(customEnv);
        if (process.platform !== "win32") expect((await lstat(installedConfig)).mode & 0o777).toBe(0o600);
        expect(JSON.stringify(repeat)).not.toContain("fixture-installed");
        const config = await Bun.file(installedConfig).json();
        config.mcpServers["agy-leader"].env = ["not an env object"];
        await Bun.write(installedConfig, JSON.stringify(config));
        const refresh = await runBun(args, source, cache);
        expect(refresh.exit, refresh.stderr).toBe(0);
        expect((await Bun.file(installedConfig).json()).mcpServers["agy-leader"].env).toBeUndefined();
        const broken = '{"private": "fixture-installed-api-key",';
        await Bun.write(installedConfig, broken);
        const rejected = await runBun(args, source, cache);
        expect(rejected.exit).toBe(1);
        expect(rejected.stderr).toContain("Could not read the installed MCP configuration");
        expect(JSON.stringify(rejected)).not.toContain("fixture-installed-api-key");
        expect(await Bun.file(installedConfig).text()).toBe(broken);
      }
      expect(await readFile(join(source, "mcp_config.json"))).toEqual(template);
      expect(await Bun.file(join(configDir, "config.json")).text()).toBe(globalConfig);
      expect(await Bun.file(join(configDir, "mcp_config.json")).text()).toBe(globalMcpConfig);
    }
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}, 20_000);
