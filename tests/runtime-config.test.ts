import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { JsonlTraceSink } from "../src/core/trace-store.ts";
import { WorktreeManager } from "../src/core/worktree.ts";

function withEnvironment(overrides: Record<string, string | undefined>, run: () => void): void {
  const set = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  const previous = Object.entries(overrides).map(([name, value]) => {
    const entry = [name, process.env[name]] as const;
    set(name, value);
    return entry;
  });
  try {
    run();
  } finally {
    for (const [name, value] of previous) set(name, value);
  }
}

test("trace paths honor explicit options, branded and legacy environment variables, then the branded default", () => {
  withEnvironment({ AGY_LEADER_TRACE_FILE: "  branded.jsonl ", AGENT_MCP_TRACE_FILE: " legacy.jsonl " }, () => {
    expect(new JsonlTraceSink().filePath).toBe(resolve("branded.jsonl"));
    expect(new JsonlTraceSink({ filePath: "explicit.jsonl" }).filePath).toBe(resolve("explicit.jsonl"));
    expect(new JsonlTraceSink({ filePath: null }).filePath).toBeNull();
  });
  withEnvironment({ AGY_LEADER_TRACE_FILE: " ", AGENT_MCP_TRACE_FILE: " legacy.jsonl " }, () => {
    expect(new JsonlTraceSink().filePath).toBe(resolve("legacy.jsonl"));
  });
  withEnvironment({ AGY_LEADER_TRACE_FILE: undefined, AGENT_MCP_TRACE_FILE: " " }, () => {
    expect(new JsonlTraceSink().filePath).toBe(join(homedir(), ".gemini", "config", "agy-leader-traces.jsonl"));
  });
});

test("worktree paths honor explicit options, branded and legacy environment variables, then the branded default", () => {
  withEnvironment({ AGY_LEADER_WORKTREE_DIR: " branded-worktrees ", AGENT_MCP_WORKTREE_DIR: " legacy-worktrees " }, () => {
    expect(new WorktreeManager().baseDir).toBe(resolve("branded-worktrees"));
    expect(new WorktreeManager({ baseDir: "explicit-worktrees" }).baseDir).toBe(resolve("explicit-worktrees"));
  });
  withEnvironment({ AGY_LEADER_WORKTREE_DIR: " ", AGENT_MCP_WORKTREE_DIR: " legacy-worktrees " }, () => {
    expect(new WorktreeManager().baseDir).toBe(resolve("legacy-worktrees"));
  });
  withEnvironment({ AGY_LEADER_WORKTREE_DIR: undefined, AGENT_MCP_WORKTREE_DIR: " " }, () => {
    expect(new WorktreeManager().baseDir).toBe(join(homedir(), ".gemini", "cache", "agy-leader-worktrees"));
  });
});
