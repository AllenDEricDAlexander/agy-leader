import { expect, test } from "bun:test";

const root = new URL("../", import.meta.url);
const file = (relativePath: string) => Bun.file(new URL(relativePath, root));

test("plugin manifest contains only the requested fields and three distinct prompts", async () => {
  const manifest = await file("plugin.json").json();
  expect(Object.keys(manifest).sort()).toEqual([
    "description", "displayName", "logo", "name", "suggestedPrompts", "version",
  ]);
  expect(manifest).toMatchObject({
    name: "agy-leader",
    displayName: "AGY Leader",
    version: "0.3.0",
    logo: "assets/logo.svg",
  });
  expect(manifest.description.trim().length).toBeGreaterThan(0);
  expect(manifest.suggestedPrompts).toHaveLength(3);
  expect(new Set(manifest.suggestedPrompts).size).toBe(3);
  expect(manifest.suggestedPrompts.every((prompt: unknown) => typeof prompt === "string" && prompt.trim().length > 0)).toBe(true);
  const logo = await file(manifest.logo).text();
  expect(logo).toMatch(/<svg[^>]*width="128"[^>]*height="128"[^>]*viewBox="0 0 128 128"/);
});

test("always-on AGENTS rule is plain Markdown and defines the isolated task handoff", async () => {
  const rule = await file("rules/AGENTS.md").text();
  expect(rule.trimStart().startsWith("# ")).toBe(true);
  expect(rule).not.toMatch(/^\s*---\s*$/m);
  for (const required of ["codex", "claude-code", "agent_start_task", "isolate_worktree: true",
    "agent_manage_worktrees", '"diff"', '"apply"', '"cleanup"', "model", "thread_id", "changed_files"]) {
    expect(rule).toContain(required);
  }
});

test("bundle launches the prefixed MCP server and discovers the skill and references", async () => {
  const config = await file("mcp_config.json").json();
  expect(Object.keys(config.mcpServers)).toEqual(["agy-leader"]);
  const server = config.mcpServers["agy-leader"];
  expect(server).toEqual({
    command: "bun",
    args: ["run", "${PLUGIN_ROOT}/src/index.ts"],
  });
  expect(await file("src/index.ts").exists()).toBe(true);

  const skill = await file("skills/agy-leader/SKILL.md").text();
  expect(skill).toMatch(/^---\r?\nname: agy-leader\r?\ndescription: .+\r?\n---/);
  expect(skill).toContain("docs/architecture.md");
  for (const path of ["docs/architecture.md", "README.md", "LICENSE", "scripts/install-plugin.ts"]) {
    expect(await file(path).exists()).toBe(true);
  }
});
