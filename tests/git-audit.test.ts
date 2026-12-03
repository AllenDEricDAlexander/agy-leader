import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureGitSnapshot, compareGitSnapshots, findGitWorktreeRoot } from "../src/core/git-audit.ts";

function git(root: string, ...args: string[]): void {
  const child = Bun.spawnSync([
    "git", "--literal-pathspecs",
    "-c", "user.name=Bridge Test", "-c", "user.email=bridge-test@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", "core.fsmonitor=false",
    "-c", `core.hooksPath=${join(root, ".disabled-hooks")}`, ...args,
  ], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (child.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${child.stderr.toString()}`);
}

async function withRepo(run: (root: string) => Promise<void>, initialCommit = true): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-git-"));
  try {
    git(root, "init", "--quiet");
    if (initialCommit) {
      await writeFile(join(root, "tracked.txt"), "clean\n");
      await writeFile(join(root, "other.txt"), "other baseline\n");
      git(root, "add", "--", "tracked.txt", "other.txt");
      git(root, "commit", "--quiet", "-m", "Baseline");
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("identifies a re-edit of an already dirty file when size and mtime are identical", async () => {
  await withRepo(async (root) => {
    const target = join(root, "tracked.txt");
    const nested = join(root, "child");
    await mkdir(nested);
    await writeFile(target, "dirty A\n");
    await writeFile(join(root, "other.txt"), "pre-existing edit\n");
    const fixedTime = new Date("2025-01-01T00:00:00Z");
    await utimes(target, fixedTime, fixedTime);
    expect(await findGitWorktreeRoot(nested)).toBe(await realpath(root));
    const before = await captureGitSnapshot(nested);

    await writeFile(target, "dirty B\n");
    await utimes(target, fixedTime, fixedTime);
    const audit = await compareGitSnapshots(before, await captureGitSnapshot(nested));

    expect(audit.is_git_repo).toBe(true);
    expect(audit.changed_files).toEqual(["tracked.txt"]);
    expect(audit.diff_stat).toContain("tracked.txt");
    expect(audit.diff_stat).not.toContain("other.txt");
    expect(audit.warnings).toBeUndefined();
  });
});

test("reports a formerly dirty file that the turn restores to HEAD", async () => {
  await withRepo(async (root) => {
    const path = join(root, "tracked.txt");
    await writeFile(path, "dirty\n");
    const before = await captureGitSnapshot(root);
    await writeFile(path, "clean\n");
    const audit = await compareGitSnapshots(before, await captureGitSnapshot(root));
    expect(audit.changed_files).toEqual(["tracked.txt"]);
    expect(audit.diff_stat).toBe("");
  });
});

test("distinguishes staged re-edits from unchanged unstaged files", async () => {
  await withRepo(async (root) => {
    const tracked = join(root, "tracked.txt");
    await writeFile(join(root, "other.txt"), "pre-existing unstaged edit\n");
    const initial = await captureGitSnapshot(root);
    await writeFile(tracked, "index A\n");
    git(root, "add", "--", "tracked.txt");
    await writeFile(tracked, "worktree content\n");
    const before = await captureGitSnapshot(root);
    expect((await compareGitSnapshots(initial, before)).changed_files).toEqual(["tracked.txt"]);

    await writeFile(tracked, "index B\n");
    git(root, "add", "--", "tracked.txt");
    await writeFile(tracked, "worktree content\n");
    const audit = await compareGitSnapshots(before, await captureGitSnapshot(root));
    expect(audit.changed_files).toEqual(["tracked.txt"]);
  });
});

test("reports rename endpoints, deletion and an untracked path with literal names", async () => {
  await withRepo(async (root) => {
    const renamed = process.platform === "win32" ? "renamed with space.txt" : "renamed with\nnewline.txt";
    const untracked = "[new file].txt";
    const before = await captureGitSnapshot(root);
    git(root, "mv", "--", "tracked.txt", renamed);
    await rm(join(root, "other.txt"));
    await writeFile(join(root, untracked), "new\n");

    const audit = await compareGitSnapshots(before, await captureGitSnapshot(root));
    expect(audit.changed_files).toEqual([untracked, "other.txt", renamed, "tracked.txt"].sort());
    expect(audit.diff_stat).toContain("other.txt");
    expect(audit.diff_stat).toContain("tracked.txt");
    expect(audit.diff_stat).not.toContain(untracked);
    expect(audit.warnings).toBeUndefined();
  });
});

test("recognizes changes committed during a turn starting on an unborn branch", async () => {
  await withRepo(async (root) => {
    const before = await captureGitSnapshot(root);
    await writeFile(join(root, "committed.txt"), "committed during a task\n");
    git(root, "add", "--", "committed.txt");
    git(root, "commit", "--quiet", "-m", "First commit");
    const after = await captureGitSnapshot(root);
    expect(after.entries.size).toBe(0);
    const audit = await compareGitSnapshots(before, after);
    expect(audit.changed_files).toEqual(["committed.txt"]);
    expect(audit.diff_stat).toContain("committed.txt");
    expect(audit.warnings).toBeUndefined();
  }, false);
});

test.skipIf(process.platform === "win32")("fingerprints a symlink itself without reading its target", async () => {
  await withRepo(async (root) => {
    const link = join(root, "linked.txt");
    const external = await mkdtemp(join(tmpdir(), "agent-bridge-target-"));
    try {
      const target = join(external, "outside.txt");
      await writeFile(target, "version one");
      await symlink(target, link);
      const before = await captureGitSnapshot(root);
      await writeFile(target, "version two");
      expect((await compareGitSnapshots(before, await captureGitSnapshot(root))).changed_files).toEqual([]);
      await rm(link);
      await symlink(join(external, "another.txt"), link);
      expect((await compareGitSnapshots(before, await captureGitSnapshot(root))).changed_files).toEqual(["linked.txt"]);
    } finally {
      await rm(external, { recursive: true, force: true });
    }
  });
});

test("degrades cleanly outside a worktree", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-not-git-"));
  try {
    const snapshot = await captureGitSnapshot(root);
    expect(await compareGitSnapshots(snapshot, snapshot)).toEqual({ is_git_repo: false, changed_files: [], diff_stat: "" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
