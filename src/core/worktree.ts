import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { devNull, homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { truncateUtf8Bytes } from "./accelerator.ts";
import type { WorktreeCleanupPolicy, WorktreeResult } from "./types.ts";

const idPattern = /^wt_[a-f0-9]{32}$/;
const hashPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const gitTimeoutMs = 30_000;
const maxGitBytes = 64 * 1024 * 1024;
const maxPreviewBytes = 1024 * 1024;
const defaultPreviewBytes = 64 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const identitySchema = z.object({ pid: z.number().int().positive(), token: z.uuid() });
const recordSchema = z.object({
  worktree_id: z.string().regex(idPattern),
  repo_root: z.string().refine(isAbsolute),
  worktree_path: z.string().refine(isAbsolute),
  effective_cwd: z.string().refine(isAbsolute),
  subpath: z.string(),
  base_commit: z.string().regex(hashPattern),
  created_at: z.number().int().nonnegative(),
  label: z.string().optional(),
  provider: z.string().optional(),
  job_id: z.string().optional(),
});
const storedSchema = recordSchema.extend({
  git_common_dir: z.string().refine(isAbsolute),
  git_dir: z.string().refine(isAbsolute),
  lease: identitySchema.optional(),
  applied: z.boolean().optional(),
});
const indexSchema = z.object({ version: z.literal(1), worktrees: z.array(storedSchema) });
type Identity = z.infer<typeof identitySchema>;
type StoredWorktree = z.infer<typeof storedSchema>;
type WorktreeIndex = z.infer<typeof indexSchema>;

export type WorktreeRecord = z.infer<typeof recordSchema>;
export type { WorktreeCleanupPolicy, WorktreeResult } from "./types.ts";

export interface WorktreeManagerOptions { baseDir?: string }
export interface WorktreeContext { provider?: string; job_id?: string }
export interface WorktreePrepareOptions extends WorktreeContext { worktree_id?: string; label?: string }
export interface WorktreeListEntry extends WorktreeRecord {
  exists: boolean;
  active: boolean;
  applied: boolean;
  dirty_files: number;
  warning?: string;
}
export interface WorktreeDiff {
  worktree_id: string;
  changed_files: string[];
  diff: string;
  truncated: boolean;
  staged_divergence?: string[];
  staged_diff?: string;
}
export interface WorktreeApply {
  worktree_id: string;
  changed_files: string[];
  applied: true;
  kept: boolean;
  cleanup_error?: string;
}
export interface WorktreeCleanup {
  removed: string[];
  skipped: { worktree_id: string; reason: string }[];
}
export interface WorktreeLease {
  worktree: WorktreeRecord;
  setJobId(jobId: string): Promise<void>;
  release(): Promise<void>;
  complete(policy: WorktreeCleanupPolicy): Promise<WorktreeResult>;
}

interface GitOutput { code: number; stdout: Buffer; stderr: string }
interface GitOptions { env?: NodeJS.ProcessEnv; input?: Buffer }
interface GitIdentity { root: string; common: string; gitDir: string }
interface Patch {
  bytes: Buffer;
  changedFiles: string[];
  stagedBytes: Buffer;
  stagedDivergence: string[];
}

interface RawChange { path: string; beforeMode: string; mode: string; object: string; operation: string }

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}

function publicRecord(stored: StoredWorktree): WorktreeRecord {
  const { git_common_dir: _common, git_dir: _dir, lease: _lease, applied: _applied, ...visible } = stored;
  return visible;
}

function outcome(row: WorktreeRecord, kept: boolean): WorktreeResult {
  const { worktree_id, repo_root, worktree_path, base_commit } = row;
  return { worktree_id, repo_root, worktree_path, base_commit, kept };
}

function gitEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" };
  const owned = new Set([
    "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_QUARANTINE_PATH", "GIT_SHALLOW_FILE",
  ]);
  for (const key of Object.keys(env)) if (owned.has(key) || /^GIT_(CONFIG|TRACE)/.test(key)) delete env[key];
  return { ...env, ...overrides };
}

async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<GitOutput> {
  const child = Bun.spawn([
    "git", "--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false",
    "-c", "core.untrackedCache=false", "-c", 'core.hooksPath=' + devNull, "-C", cwd, ...args,
  ], {
    env: gitEnv(options.env),
    stdin: options.input === undefined ? "ignore" : new Blob([new Uint8Array(options.input)]),
    stdout: "pipe", stderr: "pipe", timeout: gitTimeoutMs, maxBuffer: maxGitBytes, killSignal: "SIGKILL",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(),
  ]);
  return { code, stdout: Buffer.from(stdout), stderr };
}

function check(output: GitOutput, operation: string): Buffer {
  if (output.code !== 0) {
    const message = truncateUtf8Bytes(output.stderr.trim(), 1500);
    throw new Error('Git ' + operation + ' failed (' + output.code + ')' + (message ? ': ' + message : '.'));
  }
  return output.stdout;
}

function line(data: Buffer): string {
  return decoder.decode(data).replace(/\n$/, "");
}

function nulFields(data: Buffer): string[] {
  if (data.length === 0) return [];
  if (data.at(-1) !== 0) throw new Error("Git returned an incomplete path list.");
  return decoder.decode(data.subarray(0, -1)).split("\0");
}

async function identity(cwd: string): Promise<GitIdentity> {
  const paths = async (flag: string) => realpath(line(check(
    await git(cwd, ["rev-parse", "--path-format=absolute", flag]), "rev-parse",
  )));
  const [root, common, gitDir] = await Promise.all([
    paths("--show-toplevel"), paths("--git-common-dir"), paths("--git-dir"),
  ]);
  return { root, common, gitDir };
}

async function rootIdentity(cwd: string): Promise<GitIdentity> {
  try {
    return await identity(cwd);
  } catch (error) {
    throw new Error('Worktree isolation requires an accessible Git worktree at ' + cwd + '.', { cause: error });
  }
}

function processAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function active(row: StoredWorktree): boolean {
  return row.lease !== undefined && processAlive(row.lease.pid);
}

function newIdentity(): Identity {
  return { pid: process.pid, token: crypto.randomUUID() };
}

async function dropLock(path: string, token: string): Promise<boolean> {
  try {
    await unlink(join(path, token));
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
  try {
    await rmdir(path);
  } catch (error) {
    if (!missing(error) && !(error instanceof Error && "code" in error && error.code === "ENOTEMPTY")) throw error;
  }
  return true;
}

async function withIndexLock<T>(base: string, action: () => Promise<T>): Promise<T> {
  const lock = join(base, ".index.lock");
  const owner = newIdentity();
  const candidate = join(base, ".index-candidate-" + owner.token);
  await mkdir(candidate, { mode: 0o700 });
  let acquired = false;
  try {
    await writeFile(join(candidate, owner.token), String(owner.pid), { mode: 0o600, flag: "wx" });
    const deadline = performance.now() + 35_000;
    while (!acquired) {
      try {
        // Rename a nonempty directory. That cannot replace another owner's nonempty lock.
        await rename(candidate, lock);
        acquired = true;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && ["EEXIST", "ENOTEMPTY", "EPERM"].includes(String(error.code)))) throw error;
        const directory = await lstat(lock).catch((reason: unknown) => {
          if (missing(reason)) return undefined;
          throw reason;
        });
        if (!directory) continue;
        if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error("Invalid worktree index lock.");
        const owners = await readdir(lock).catch((reason: unknown) => {
          if (missing(reason)) return [];
          throw reason;
        });
        const [token] = owners;
        if (owners.length === 1 && token && z.uuid().safeParse(token).success) {
          const pid = Number(await readFile(join(lock, token), "utf8").catch((reason: unknown) => {
            if (missing(reason)) return "";
            throw reason;
          }));
          if (Number.isSafeInteger(pid) && pid > 0 && !processAlive(pid) && await dropLock(lock, token)) continue;
        }
        if (performance.now() >= deadline) throw new Error("Worktree index is busy. Retry after the running Git command finishes.");
        await Bun.sleep(35);
      }
    }
    return await action();
  } finally {
    if (acquired) await dropLock(lock, owner.token);
    else await rm(candidate, { recursive: true, force: true });
  }
}

async function checkoutCwd(root: string, subpath: string): Promise<string> {
  const target = await realpath(join(root, subpath)).catch(() => undefined);
  if (!target || !isWithin(root, target) || !(await stat(target)).isDirectory()) {
    throw new Error('The requested directory ' + JSON.stringify(subpath || ".") + ' is not present inside the isolated checkout.');
  }
  return target;
}

async function dirtyPaths(root: string): Promise<string[]> {
  const options = ["status", "--porcelain=v1", "-z", "-uall", "--no-renames", "--ignore-submodules=none"];
  return nulFields(check(await git(root, options), "status")).map((field) => field.slice(3));
}

function patchPathBytes(dir: string): string {
  // Git's alternate-object environment understands C-style quoting for paths that
  // contain the list separator. Quote control characters without JSON's \\u escapes.
  return '"' + dir.replace(/["\\\u0000-\u001f\u007f]/g, (char) => "\\" + char.charCodeAt(0).toString(8).padStart(3, "0")) + '"';
}

const patchOptions = [
  "diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--ignore-submodules=none",
];
const rawOptions = ["--raw", "--no-abbrev", "-z"];
const binaryOptions = ["--binary", "--full-index", "--src-prefix=a/", "--dst-prefix=b/"];

function rawChanges(output: Buffer): RawChange[] {
  const fields = nulFields(output);
  const rows: RawChange[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const meta = fields[i];
    const path = fields[i + 1];
    const match = meta?.match(/^:(\d+) (\d+) [a-f0-9]+ ([a-f0-9]+) ([A-Z])$/);
    if (!match?.[1] || !match[2] || !match[3] || !match[4] || !path) throw new Error("Git returned an invalid worktree diff.");
    rows.push({ path, beforeMode: match[1], mode: match[2], object: match[3], operation: match[4] });
  }
  return rows;
}

function snapshotEntries(output: Buffer): Map<string, string> {
  const entries = new Map<string, string>();
  for (const value of nulFields(output)) {
    const separator = value.indexOf("\t");
    if (separator < 0) throw new Error("Git returned an invalid index entry.");
    entries.set(value.slice(separator + 1), value.slice(0, separator));
  }
  return entries;
}

async function makePatch(row: StoredWorktree, base: string, includeBytes = true): Promise<Patch> {
  const temp = await mkdtemp(join(base, ".patch-"));
  try {
    const worktree = row.worktree_path;
    const objectPath = await realpath(line(check(
      await git(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]), "rev-parse objects",
    )));
    const objects = join(temp, "objects");
    await mkdir(objects, { mode: 0o700 });
    const options = {
      env: { GIT_INDEX_FILE: join(temp, "index"), GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: patchPathBytes(objectPath) },
    };
    const simpleIndex = ["-c", "core.sparseCheckout=false", "-c", "core.splitIndex=false"];
    // Seed from current HEAD to retain committed additions that are now ignored.
    check(await git(worktree, [...simpleIndex, "read-tree", "HEAD"], options), "read-tree");
    check(await git(worktree, [...simpleIndex, "add", "-A", "--", "."], options), "snapshot checkout");
    const staged = rawChanges(check(await git(worktree, [...patchOptions, ...rawOptions, "HEAD", "--"]), "read staged changes"));
    let snapshot = new Map<string, string>();
    if (staged.length) {
      const readSnapshotIndex = async () => snapshotEntries(check(
        await git(worktree, ["ls-files", "--stage", "-z"], options), "list snapshot paths",
      ));
      snapshot = await readSnapshotIndex();
      // A newly staged file can be deliberately ignored by the checkout. Keep it
      // in the review if it still exists, without including other ignored files.
      const forced: string[] = [];
      for (const change of staged) {
        if (change.operation !== "A" || snapshot.has(change.path)) continue;
        const item = await lstat(join(worktree, change.path)).catch((error: unknown) => {
          if (missing(error)) return undefined;
          throw error;
        });
        if (item && (item.isFile() || item.isSymbolicLink())) forced.push(change.path);
      }
      if (forced.length) {
        check(await git(worktree, [...simpleIndex, "add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"],
          { ...options, input: Buffer.from(forced.join("\0") + "\0") }), "snapshot staged additions");
        snapshot = await readSnapshotIndex();
      }
    }
    const stagedDivergence = staged.filter((change) => {
      const actual = snapshot.get(change.path);
      return change.operation === "D" ? actual !== undefined : actual !== [change.mode, change.object, "0"].join(" ");
    }).map((change) => change.path);
    const rows = rawChanges(check(
      await git(worktree, [...patchOptions, ...rawOptions, row.base_commit, "--"], options), "list worktree changes",
    ));
    const submodule = rows.find((change) => change.beforeMode === "160000" || change.mode === "160000");
    if (includeBytes && submodule) {
      throw new Error('Review and apply submodule changes manually: ' + JSON.stringify(submodule.path) + '.');
    }
    const changedFiles = [...new Set([...rows.map((change) => change.path), ...stagedDivergence])].sort();
    const bytes = includeBytes && rows.length
      ? check(await git(worktree, [...patchOptions, ...binaryOptions, row.base_commit, "--"], options), "generate worktree patch")
      : Buffer.alloc(0);
    const stagedBytes = includeBytes && stagedDivergence.length
      ? check(await git(worktree, [...patchOptions, ...binaryOptions, "HEAD", "--"]), "generate staged patch")
      : Buffer.alloc(0);
    return { bytes, changedFiles, stagedBytes, stagedDivergence };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function preview(bytes: Buffer, limit: number): string {
  return truncateUtf8Bytes(bytes.subarray(0, limit + 4).toString("utf8"), limit);
}

function overlaps(patch: string[], existing: string[]): string[] {
  const dirty = new Set(existing);
  const parents = new Set<string>();
  for (const path of existing) {
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) parents.add(path.slice(0, i));
  }
  return patch.filter((path) => {
    if (dirty.has(path) || parents.has(path)) return true;
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      if (dirty.has(path.slice(0, i))) return true;
    }
    return false;
  });
}

export class WorktreeManager {
  readonly baseDir: string;

  constructor(options: WorktreeManagerOptions = {}) {
    this.baseDir = resolve(options.baseDir ?? (
      process.env.AGY_LEADER_WORKTREE_DIR?.trim() ||
      process.env.AGENT_MCP_WORKTREE_DIR?.trim() ||
      join(homedir(), ".gemini", "cache", "agy-leader-worktrees")
    ));
  }

  async create(repoCwd: string, label?: string, context: WorktreeContext = {}): Promise<WorktreeRecord> {
    return this.#locked(async (base, index) => publicRecord(await this.#create(base, index, repoCwd, label, context)));
  }

  async prepare(repoCwd: string, options: WorktreePrepareOptions = {}): Promise<WorktreeLease> {
    const lease = newIdentity();
    const worktree = await this.#locked(async (base, index) => {
      if (!options.worktree_id) {
        return publicRecord(await this.#create(base, index, repoCwd, options.label, options, lease));
      }
      const row = this.#get(index, options.worktree_id);
      this.#assertIdle(row);
      if (row.applied) throw new Error('Worktree ' + row.worktree_id + ' was already applied. Create a new worktree for further edits.');
      await this.#verifyTree(base, row);
      const requested = await realpath(repoCwd);
      if (!isWithin(row.repo_root, requested)) throw new Error('Worktree ' + row.worktree_id + ' belongs to ' + row.repo_root + '.');
      const origin = await rootIdentity(requested);
      if (origin.root !== row.repo_root || origin.common !== row.git_common_dir) {
        throw new Error('Worktree ' + row.worktree_id + ' does not belong to the requested checkout.');
      }
      const subpath = relative(row.repo_root, requested);
      const effectiveCwd = await checkoutCwd(row.worktree_path, subpath);
      row.lease = lease;
      row.effective_cwd = effectiveCwd;
      row.subpath = subpath;
      row.provider = options.provider ?? row.provider;
      row.job_id = options.job_id;
      await this.#save(base, index);
      return publicRecord(row);
    });
    const worktreeId = worktree.worktree_id;
    let finalizing: Promise<WorktreeResult> | undefined;
    const complete = (policy: WorktreeCleanupPolicy) => finalizing ??=
      this.#complete(worktreeId, lease.token, worktree, policy);
    return {
      worktree,
      setJobId: async (jobId) => {
        await this.#locked(async (base, index) => {
          const row = this.#owned(index, worktreeId, lease.token);
          row.job_id = jobId;
          await this.#save(base, index);
          worktree.job_id = jobId;
        });
      },
      release: async () => {
        const result = await complete("keep");
        if (!result.cleanup_error) return;
        await this.#locked(async (base, index) => {
          const row = index.worktrees.find((entry) => entry.worktree_id === worktreeId);
          if (row?.lease?.token !== lease.token || row.lease.pid !== process.pid) return;
          delete row.lease;
          await this.#save(base, index);
        });
      },
      complete,
    };
  }

  async list(): Promise<WorktreeListEntry[]> {
    let base: string;
    try { base = await realpath(this.baseDir); }
    catch (error) { if (missing(error)) return []; throw error; }
    const rows = (await this.#read(base)).worktrees;
    const listed: WorktreeListEntry[] = [];
    for (const row of rows) {
      const item: WorktreeListEntry = {
        ...publicRecord(row), exists: false, active: active(row), applied: row.applied ?? false, dirty_files: 0,
      };
      try {
        item.exists = await this.#verifyTree(base, row, true);
        if (item.exists) item.dirty_files = (await dirtyPaths(row.worktree_path)).length;
      } catch (error) {
        item.warning = errorText(error);
      }
      listed.push(item);
    }
    return listed.sort((a, b) => b.created_at - a.created_at || a.worktree_id.localeCompare(b.worktree_id));
  }

  async diff(id: string, maxBytes = defaultPreviewBytes): Promise<WorktreeDiff> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > maxPreviewBytes) {
      throw new RangeError('Diff preview must use a byte limit from 0 to ' + maxPreviewBytes + '.');
    }
    return this.#locked(async (base, index) => {
      const row = this.#get(index, id);
      this.#assertIdle(row);
      await this.#verifyTree(base, row);
      const patch = await makePatch(row, base);
      const workingLimit = patch.stagedBytes.length && patch.bytes.length
        ? Math.min(patch.bytes.length, Math.max(Math.floor(maxBytes / 2), maxBytes - patch.stagedBytes.length))
        : patch.stagedBytes.length ? 0 : maxBytes;
      const stagedLimit = maxBytes - workingLimit;
      return {
        worktree_id: id, changed_files: patch.changedFiles, diff: preview(patch.bytes, workingLimit),
        truncated: patch.bytes.length > workingLimit || patch.stagedBytes.length > stagedLimit,
        ...(patch.stagedDivergence.length ? {
          staged_divergence: patch.stagedDivergence, staged_diff: preview(patch.stagedBytes, stagedLimit),
        } : {}),
      };
    });
  }

  async apply(id: string, options: { cleanup_after_apply?: boolean; signal?: AbortSignal } = {}): Promise<WorktreeApply> {
    options.signal?.throwIfAborted();
    return this.#locked(async (base, index) => {
      options.signal?.throwIfAborted();
      const row = this.#get(index, id);
      this.#assertIdle(row);
      if (row.applied) throw new Error('Worktree ' + id + ' was already applied.');
      await this.#verifyTree(base, row);
      const patch = await makePatch(row, base);
      if (patch.stagedDivergence.length) {
        const paths = patch.stagedDivergence.slice(0, 6).map((path) => JSON.stringify(path)).join(", ");
        throw new Error('Worktree contains divergent staged and working changes. Reconcile these paths before applying: ' + paths + '.');
      }
      const root = row.repo_root;
      const result: WorktreeApply = { worktree_id: id, changed_files: patch.changedFiles, applied: true, kept: true };
      if (patch.bytes.length) {
        const conflicting = overlaps(patch.changedFiles, await dirtyPaths(root));
        if (conflicting.length) {
          const paths = conflicting.slice(0, 6).map((path) => JSON.stringify(path)).join(", ");
          throw new Error('Worktree patch conflicts with existing changes in the target worktree: ' + paths + '.');
        }
        const apply = ["-c", "apply.ignoreWhitespace=no", "apply", "--whitespace=nowarn"];
        const input = { input: patch.bytes };
        const preflight = await git(root, [...apply, "--check", "-"], input);
        if (preflight.code !== 0) {
          throw new Error('Worktree patch failed git apply --check: ' + truncateUtf8Bytes(preflight.stderr.trim(), 1500));
        }
        options.signal?.throwIfAborted();
        // From this point the Git mutation runs to completion; cancellation cannot leave half an apply.
        // git apply without --reject performs its own checks and does not stage.
        check(await git(root, [...apply, "-"], input), "apply worktree patch");
      }
      if (!patch.bytes.length) options.signal?.throwIfAborted();
      row.applied = true;
      try {
        await this.#save(base, index);
        if (options.cleanup_after_apply ?? true) {
          await this.#remove(base, index, row);
          result.kept = false;
        }
      } catch (error) {
        // The patch already landed. Preserve the outcome and report cleanup trouble separately.
        result.cleanup_error = errorText(error);
      }
      return result;
    });
  }

  async cleanup(id: string): Promise<WorktreeCleanup> {
    return this.#locked(async (base, index) => {
      const row = this.#get(index, id);
      this.#assertIdle(row);
      await this.#remove(base, index, row);
      return { removed: [id], skipped: [] };
    });
  }

  async cleanupAll(): Promise<WorktreeCleanup> {
    return this.#locked(async (base, index) => {
      const result: WorktreeCleanup = { removed: [], skipped: [] };
      for (const row of index.worktrees.slice()) {
        try {
          this.#assertIdle(row);
          await this.#remove(base, index, row);
          result.removed.push(row.worktree_id);
        } catch (error) {
          result.skipped.push({ worktree_id: row.worktree_id, reason: errorText(error) });
        }
      }
      return result;
    });
  }

  async #locked<T>(action: (base: string, index: WorktreeIndex) => Promise<T>): Promise<T> {
    await mkdir(this.baseDir, { recursive: true, mode: 0o700 });
    const base = await realpath(this.baseDir);
    return withIndexLock(base, async () => action(base, await this.#read(base)));
  }

  async #read(base: string): Promise<WorktreeIndex> {
    try {
      const path = join(base, "index.json");
      const info = await lstat(path);
      if (!info.isFile() || info.size > 16 * 1024 * 1024) throw new Error("Invalid worktree index file.");
      const index = indexSchema.parse(JSON.parse(await readFile(path, "utf8")));
      if (new Set(index.worktrees.map((row) => row.worktree_id)).size !== index.worktrees.length) {
        throw new Error("Duplicate managed worktree identifiers.");
      }
      return index;
    } catch (error) {
      if (missing(error)) return { version: 1, worktrees: [] };
      throw new Error('Could not read the worktree index: ' + errorText(error), { cause: error });
    }
  }

  async #save(base: string, index: WorktreeIndex): Promise<void> {
    const temporary = join(base, ".index-" + crypto.randomUUID() + ".tmp");
    try {
      await writeFile(temporary, JSON.stringify(index) + "\n", { mode: 0o600, flag: "wx" });
      await rename(temporary, join(base, "index.json"));
    } finally {
      await rm(temporary, { force: true });
    }
  }

  #get(index: WorktreeIndex, id: string): StoredWorktree {
    const row = idPattern.test(id) && index.worktrees.find((candidate) => candidate.worktree_id === id);
    if (!row) throw new Error('Unknown managed worktree: ' + JSON.stringify(id) + '.');
    return row;
  }

  #owned(index: WorktreeIndex, id: string, token: string): StoredWorktree {
    const row = this.#get(index, id);
    if (row.lease?.token !== token || row.lease.pid !== process.pid) throw new Error('Worktree ' + id + ' is no longer reserved by this task.');
    return row;
  }

  #assertIdle(row: StoredWorktree): void {
    if (active(row)) throw new Error('Worktree ' + row.worktree_id + ' has an active task.');
  }

  async #create(base: string, index: WorktreeIndex, repoCwd: string, label?: string, context: WorktreeContext = {}, lease?: Identity): Promise<StoredWorktree> {
    const cwd = await realpath(repoCwd);
    const origin = await rootIdentity(cwd);
    if (isWithin(origin.root, base) || isWithin(base, origin.root)) {
      throw new Error("The worktree cache and source checkout must be in separate directory trees.");
    }
    const resolution = await git(origin.root, ["rev-parse", "--verify", "HEAD^{commit}"]);
    const baseCommit = line(resolution.stdout);
    if (resolution.code !== 0 || !hashPattern.test(baseCommit)) {
      throw new Error('Git checkout at ' + origin.root + ' has no valid HEAD commit.');
    }
    const id = "wt_" + crypto.randomUUID().replaceAll("-", "");
    const path = join(base, id);
    try {
      check(await git(origin.root, ["worktree", "add", "--detach", path, baseCommit]), "worktree add");
      const tree = await identity(path);
      if (tree.root !== path || tree.common !== origin.common || dirname(tree.gitDir) !== join(origin.common, "worktrees")) {
        throw new Error("Git created an unexpected linked worktree.");
      }
      const subpath = relative(origin.root, cwd);
      const row: StoredWorktree = {
        worktree_id: id, repo_root: origin.root, worktree_path: path, effective_cwd: await checkoutCwd(path, subpath),
        subpath, base_commit: baseCommit, created_at: Date.now(), provider: context.provider, job_id: context.job_id,
        label: label === undefined ? undefined : truncateUtf8Bytes(label, 160),
        git_common_dir: origin.common, git_dir: tree.gitDir, lease,
      };
      index.worktrees.push(row);
      await this.#save(base, index);
      return row;
    } catch (error) {
      try {
        const listed = nulFields(check(await git(origin.root, ["worktree", "list", "--porcelain", "-z"]), "worktree list"));
        if (listed.includes("worktree " + path)) {
          check(await git(origin.root, ["worktree", "remove", "--force", "--", path]), "worktree remove");
        }
      } catch {
        throw new Error(errorText(error) + ' Cleanup also failed for ' + path + '.', { cause: error });
      }
      throw error;
    }
  }

  async #verifyTree(base: string, row: StoredWorktree, allowMissing = false): Promise<boolean> {
    const path = join(base, row.worktree_id);
    if (row.worktree_path !== path || dirname(row.git_dir) !== join(row.git_common_dir, "worktrees") ||
      basename(row.git_dir) !== row.worktree_id) {
      throw new Error('Worktree ' + row.worktree_id + ' has inconsistent index metadata.');
    }
    const origin = await rootIdentity(row.repo_root);
    if (origin.root !== row.repo_root || origin.common !== row.git_common_dir) {
      throw new Error('The original checkout for ' + row.worktree_id + ' no longer matches its index.');
    }
    const info = await lstat(path).catch((error: unknown) => {
      if (missing(error)) return undefined;
      throw error;
    });
    if (!info) {
      if (allowMissing) return false;
      throw new Error('Worktree ' + row.worktree_id + ' is missing from disk.');
    }
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) {
      throw new Error('Worktree ' + row.worktree_id + ' is not the managed directory.');
    }
    const tree = await identity(path);
    if (tree.root !== path || tree.common !== row.git_common_dir || tree.gitDir !== row.git_dir) {
      throw new Error('Worktree ' + row.worktree_id + ' no longer belongs to its original checkout.');
    }
    return true;
  }

  async #remove(base: string, index: WorktreeIndex, row: StoredWorktree): Promise<void> {
    const exists = await this.#verifyTree(base, row, true);
    const root = row.repo_root;
    const paths = nulFields(check(await git(root, ["worktree", "list", "--porcelain", "-z"]), "worktree list"));
    const registered = paths.includes("worktree " + row.worktree_path);
    if (exists && !registered) throw new Error('Worktree ' + row.worktree_id + ' is not registered to the original checkout.');
    if (registered) {
      check(await git(root, ["worktree", "remove", "--force", "--", row.worktree_path]), "worktree remove");
      const prune = await git(root, ["worktree", "prune"]);
      if (prune.code !== 0) console.error('[worktree] Git prune failed after removal of ' + row.worktree_id + '.');
    }
    index.worktrees = index.worktrees.filter((worktree) => worktree.worktree_id !== row.worktree_id);
    await this.#save(base, index);
  }

  async #complete(id: string, token: string, fallback: WorktreeRecord, policy: WorktreeCleanupPolicy): Promise<WorktreeResult> {
    try {
      return await this.#locked(async (base, index) => {
        const row = this.#owned(index, id, token);
        const result = outcome(row, true);
        try {
          if (policy === "keep") return result;
          const exists = await this.#verifyTree(base, row, true);
          if (policy === "keep_on_changes" && exists) {
            if ((await dirtyPaths(row.worktree_path)).length > 0) return result;
            const head = line(check(await git(row.worktree_path, ["rev-parse", "--verify", "HEAD^{commit}"]), "rev-parse HEAD"));
            if (head !== row.base_commit && (await makePatch(row, base, false)).changedFiles.length > 0) return result;
          }
          await this.#remove(base, index, row);
          result.kept = false;
        } catch (error) {
          result.cleanup_error = errorText(error);
        } finally {
          if (result.kept) {
            delete row.lease;
            await this.#save(base, index);
          }
        }
        return result;
      });
    } catch (error) {
      return { ...outcome(fallback, true), cleanup_error: errorText(error) };
    }
  }
}
