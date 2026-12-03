import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorktreeManager } from "../src/core/worktree.ts";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(["git", "-C", cwd, "-c", "user.name=Worktree Test", "-c", "user.email=worktree@example.invalid",
    "-c", "commit.gpgSign=false", ...args], { stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(stderr.trim() || 'Git returned ' + code);
  return stdout;
}

type Fixture = { root: string; repo: string; cache: string; manager: WorktreeManager };

async function fixture(run: (value: Fixture) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agent-worktree-core-")));
  const repo = join(root, "source with space");
  const cache = join(root, "cache");
  await mkdir(join(repo, "module"), { recursive: true });
  const manager = new WorktreeManager({ baseDir: cache });
  try {
    await git(repo, "init", "-q");
    await writeFile(join(repo, "module", "source.txt"), "one\nbase line\nthree\nfour\n");
    await writeFile(join(repo, "other.txt"), "other baseline\n");
    await writeFile(join(repo, "removed.txt"), "to delete\n");
    await writeFile(join(repo, ".gitignore"), "ignored-*.txt\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "baseline");
    await run({ root, repo, cache, manager });
  } finally {
    await manager.cleanupAll().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}

test("creates a detached linked checkout with the committed subdirectory and reloadable metadata", () => fixture(async ({ repo, cache, manager }) => {
  const head = (await git(repo, "rev-parse", "HEAD")).trim();
  await writeFile(join(repo, "module", "source.txt"), "this belongs to the original checkout\n");
  const row = await manager.create(join(repo, "module"), "module task", { provider: "codex", job_id: "job-demo" });
  expect(row).toMatchObject({ repo_root: repo, subpath: "module", base_commit: head, provider: "codex", job_id: "job-demo" });
  expect(row.effective_cwd).toBe(join(row.worktree_path, "module"));
  expect(await readFile(join(row.effective_cwd, "source.txt"), "utf8")).toBe("one\nbase line\nthree\nfour\n");
  expect((await git(row.worktree_path, "rev-parse", "HEAD")).trim()).toBe(head);
  expect((await git(row.worktree_path, "status", "--short", "--branch")).split("\n")[0]).toBe("## HEAD (no branch)");
  expect(await new WorktreeManager({ baseDir: cache }).list()).toEqual([expect.objectContaining({
    worktree_id: row.worktree_id, active: false, applied: false, exists: true, dirty_files: 0,
  })]);
  const removed = await new WorktreeManager({ baseDir: cache }).cleanup(row.worktree_id);
  expect(removed).toEqual({ removed: [row.worktree_id], skipped: [] });
  await expect(stat(row.worktree_path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(repo, "module", "source.txt"), "utf8")).toBe("this belongs to the original checkout\n");
}));

test("rejects non-repositories, unborn HEAD and a subdirectory missing from the detached commit", () => fixture(async ({ root, repo, manager }) => {
  const empty = join(root, "empty repo");
  await mkdir(empty);
  await expect(manager.create(empty)).rejects.toThrow("requires an accessible Git worktree");
  await git(empty, "init", "-q");
  await expect(manager.create(empty)).rejects.toThrow("has no valid HEAD commit");
  const unpublished = join(repo, "unpublished");
  await mkdir(unpublished);
  await expect(manager.create(unpublished)).rejects.toThrow("not present inside the isolated checkout");
  expect(await manager.list()).toEqual([]);
  expect((await git(repo, "worktree", "list", "--porcelain")).match(/^worktree /gm)).toHaveLength(1);
}));

test("reviews and applies the complete binary patch without staging or modifying the worktree index", () => fixture(async ({ repo, manager }) => {
  const row = await manager.create(repo, "binary and staged");
  const isolated = row.worktree_path;
  const newPath = "new 文档\nfile.txt";
  const binary = Uint8Array.from([0, 0xff, 0, 0x81, 0x20, 0x01]);
  await writeFile(join(isolated, "module", "source.txt"), "one\ncommitted change\nthree\nfour\n");
  await git(isolated, "add", "module/source.txt");
  await git(isolated, "commit", "-qm", "isolated local commit");
  await writeFile(join(isolated, "ignored-staged.txt"), "explicitly staged ignored file\n");
  await git(isolated, "add", "-f", "ignored-staged.txt");
  await writeFile(join(isolated, "ignored-untracked.txt"), "do not include\n");
  await writeFile(join(isolated, newPath), "新增内容🐈\n");
  await writeFile(join(isolated, "image.bin"), binary);
  await rm(join(isolated, "removed.txt"));
  const isolatedIndex = await git(isolated, "diff", "--cached", "--binary");
  const isolatedHead = await git(isolated, "rev-parse", "HEAD");

  await writeFile(join(repo, "other.txt"), "already staged in original\n");
  await git(repo, "add", "other.txt");
  await writeFile(join(repo, "outside-review.txt"), "independent untracked file\n");
  const mainIndex = await git(repo, "diff", "--cached", "--binary");
  const mainHead = await git(repo, "rev-parse", "HEAD");

  const preview = await manager.diff(row.worktree_id);
  expect(preview.changed_files.sort()).toEqual(["ignored-staged.txt", "image.bin", "module/source.txt", newPath, "removed.txt"].sort());
  expect(preview.diff).toContain("+新增内容🐈");
  expect(preview.diff).toContain("GIT binary patch");
  expect(preview.diff).not.toContain("ignored-untracked.txt");
  expect(preview.truncated).toBe(false);
  const short = await manager.diff(row.worktree_id, 7);
  expect(short.truncated).toBe(true);
  expect(Buffer.byteLength(short.diff)).toBeLessThanOrEqual(7);

  const applied = await manager.apply(row.worktree_id, { cleanup_after_apply: false });
  expect(applied).toMatchObject({ applied: true, kept: true });
  expect(await readFile(join(repo, "module", "source.txt"), "utf8")).toContain("committed change");
  expect(await readFile(join(repo, newPath), "utf8")).toBe("新增内容🐈\n");
  expect(await readFile(join(repo, "image.bin"))).toEqual(Buffer.from(binary));
  expect(await readFile(join(repo, "ignored-staged.txt"), "utf8")).toBe("explicitly staged ignored file\n");
  await expect(stat(join(repo, "removed.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(repo, "outside-review.txt"), "utf8")).toBe("independent untracked file\n");
  expect(await git(repo, "diff", "--cached", "--binary")).toBe(mainIndex);
  expect(await git(repo, "rev-parse", "HEAD")).toBe(mainHead);
  expect(await git(isolated, "diff", "--cached", "--binary")).toBe(isolatedIndex);
  expect(await git(isolated, "rev-parse", "HEAD")).toBe(isolatedHead);
  await expect(manager.apply(row.worktree_id)).rejects.toThrow("already applied");
}));

test("rejects a conflicted patch without applying even its independent added file", () => fixture(async ({ repo, manager }) => {
  const row = await manager.create(repo);
  const target = join(repo, "module", "source.txt");
  await writeFile(join(row.worktree_path, "module", "source.txt"), "one\nfrom agent\nthree\nfour\n");
  await writeFile(join(row.worktree_path, "agent-added.txt"), "agent addition\n");
  await writeFile(target, "one\nfrom user\nthree\nfour\n");
  await expect(manager.apply(row.worktree_id)).rejects.toThrow("conflicts with existing changes");
  expect(await readFile(target, "utf8")).toContain("from user");
  await expect(stat(join(repo, "agent-added.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  await git(repo, "add", "module/source.txt");
  await git(repo, "commit", "-qm", "main changed since snapshot");
  const main = await git(repo, "rev-parse", "HEAD");
  await expect(manager.apply(row.worktree_id)).rejects.toThrow("git apply --check");
  expect(await git(repo, "rev-parse", "HEAD")).toBe(main);
  expect(await git(repo, "status", "--short")).toBe("");
  expect(await readFile(target, "utf8")).toContain("from user");
  expect((await manager.list())[0]).toMatchObject({ exists: true, applied: false, dirty_files: 2 });
}));

test("reserves a checkout across manager instances and retains prior changes on a resumed turn", () => fixture(async ({ repo, cache, manager }) => {
  const peer = new WorktreeManager({ baseDir: cache });
  const lease = await manager.prepare(repo, { provider: "codex" });
  await lease.setJobId("running-job");
  const row = lease.worktree;
  expect(row.job_id).toBe("running-job");
  expect((await peer.list())[0]).toMatchObject({ active: true, job_id: "running-job" });
  await expect(peer.diff(row.worktree_id)).rejects.toThrow("has an active task");
  await expect(peer.apply(row.worktree_id)).rejects.toThrow("has an active task");
  await expect(peer.cleanup(row.worktree_id)).rejects.toThrow("has an active task");
  expect(await peer.cleanupAll()).toMatchObject({ removed: [], skipped: [{ worktree_id: row.worktree_id }] });
  await writeFile(join(row.worktree_path, "old-work.txt"), "from first turn\n");
  expect(await lease.complete("keep_on_changes")).toMatchObject({ kept: true });

  const resumed = await peer.prepare(join(repo, "module"), { worktree_id: row.worktree_id, provider: "codex", job_id: "second-job" });
  expect(resumed.worktree.effective_cwd).toBe(join(row.worktree_path, "module"));
  expect(await resumed.complete("keep_on_changes")).toMatchObject({ kept: true });
  expect((await manager.list())[0]).toMatchObject({ active: false, dirty_files: 1, job_id: "second-job" });
  const applied = await manager.apply(row.worktree_id);
  expect(applied).toMatchObject({ kept: false, applied: true, changed_files: ["old-work.txt"] });
  expect(await readFile(join(repo, "old-work.txt"), "utf8")).toBe("from first turn\n");
  expect(await peer.list()).toEqual([]);
}));

test("cleans unchanged and explicitly disposable tasks while refusing a replaced managed directory", () => fixture(async ({ root, repo, manager }) => {
  const unchanged = await manager.prepare(repo);
  expect(await unchanged.complete("keep_on_changes")).toMatchObject({ kept: false });
  const disposable = await manager.prepare(repo);
  await writeFile(join(disposable.worktree.worktree_path, "discard.txt"), "intentional discard\n");
  expect(await disposable.complete("always")).toMatchObject({ kept: false });

  const row = await manager.create(repo);
  await git(repo, "worktree", "remove", "--force", row.worktree_path);
  const harmless = join(root, "unmanaged data");
  await mkdir(harmless);
  await writeFile(join(harmless, "do-not-remove.txt"), "keep me");
  await symlink(harmless, row.worktree_path, "dir");
  await expect(manager.cleanup(row.worktree_id)).rejects.toThrow("not the managed directory");
  expect(await readFile(join(harmless, "do-not-remove.txt"), "utf8")).toBe("keep me");
  await rm(row.worktree_path);
  expect((await manager.list())[0]).toMatchObject({ exists: false });
  expect(await manager.cleanup(row.worktree_id)).toMatchObject({ removed: [row.worktree_id] });
}));



test("keeps staged changes when the same working file is restored to base and refuses an ambiguous apply", () => fixture(async ({ repo, manager }) => {
  const lease = await manager.prepare(repo);
  const row = lease.worktree;
  const path = join(row.effective_cwd, "module", "source.txt");
  await writeFile(path, "one\nstaged only\nthree\nfour\n");
  await git(row.worktree_path, "add", "module/source.txt");
  await writeFile(path, "one\nbase line\nthree\nfour\n");
  expect(await lease.complete("keep_on_changes")).toMatchObject({ kept: true });
  const patch = await manager.diff(row.worktree_id);
  expect(patch.diff).toBe("");
  expect(patch.changed_files).toEqual(["module/source.txt"]);
  expect(patch.staged_divergence).toEqual(["module/source.txt"]);
  expect(patch.staged_diff).toContain("+staged only");
  await expect(manager.apply(row.worktree_id)).rejects.toThrow("divergent staged and working changes");
  expect(await readFile(join(repo, "module", "source.txt"), "utf8")).toContain("base line");
  expect(await git(row.worktree_path, "diff", "--cached")).toContain("+staged only");
}));
