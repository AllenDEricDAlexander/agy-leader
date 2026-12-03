import { constants, type Stats } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { hashBytes } from "./accelerator.ts";
import type { GitAuditResult } from "./types.ts";

const maxFingerprintBytes = 2 * 1024 * 1024;
const gitTimeoutMs = 15_000;
const maxGitOutputBytes = 16 * 1024 * 1024;
const pathDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface FileStatus {
  code: string;
  tracked: boolean;
}

interface Fingerprint {
  mode: number;
  size: number;
  mtimeMs: number;
  hash?: string;
}

interface FileSnapshot extends FileStatus {
  fingerprint?: Fingerprint;
  index?: string;
}

export interface GitSnapshot {
  readonly root?: string;
  readonly head?: string;
  readonly entries: ReadonlyMap<string, FileSnapshot>;
  readonly warnings: readonly string[];
  readonly complete: boolean;
}

interface GitOutput {
  code: number;
  stdout: Buffer;
  stderr: string;
}

async function runGit(cwd: string, args: string[]): Promise<GitOutput> {
  const env: Record<string, string | undefined> = { ...process.env, LC_ALL: "C" };
  // Audit the requested worktree even if the bridge was launched by a Git hook.
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG_PARAMETERS"]) {
    delete env[key];
  }
  const child = Bun.spawn([
    "git", "--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", ...args,
  ], {
    cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    timeout: gitTimeoutMs, maxBuffer: maxGitOutputBytes, killSignal: "SIGKILL",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(),
  ]);
  return { code, stdout: Buffer.from(stdout), stderr };
}

function gitFailure(operation: string, result: GitOutput): Error {
  return new Error(`git ${operation} failed (${result.code}): ${result.stderr.trim().slice(0, 500) || "no diagnostic"}`);
}

async function resolveRoot(cwd: string): Promise<string | undefined> {
  const result = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (result.code !== 0) {
    if (/not a git repository|must be run in a work tree/i.test(result.stderr)) return;
    throw gitFailure("rev-parse", result);
  }
  // Remove only the delimiter so a repository name ending in a newline stays intact.
  return realpath(pathDecoder.decode(result.stdout).replace(/\n$/, ""));
}

export async function findGitWorktreeRoot(cwd: string): Promise<string | undefined> {
  try {
    return await resolveRoot(cwd);
  } catch {
    // captureGitSnapshot reports diagnostics. Scheduling can fall back to cwd.
    return undefined;
  }
}

function* nulEntries(bytes: Buffer): IterableIterator<Buffer> {
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(0, start);
    if (end < 0) throw new Error("Git returned an incomplete NUL-delimited record");
    yield bytes.subarray(start, end);
    start = end + 1;
  }
}

function decodePath(bytes: Uint8Array, warnings: string[]): string | undefined {
  try {
    return pathDecoder.decode(bytes);
  } catch {
    if (!warnings.includes("Git reported paths that are not valid UTF-8; those paths were skipped")) {
      warnings.push("Git reported paths that are not valid UTF-8; those paths were skipped");
    }
  }
}

function parseStatus(stdout: Buffer, warnings: string[]): Map<string, FileStatus> {
  const result = new Map<string, FileStatus>();
  const sources = new Map<string, string>();
  const entries = nulEntries(stdout);
  for (const entry of entries) {
    if (entry.length < 4 || entry[2] !== 32) throw new Error("Git returned an invalid status record");
    const code = entry.subarray(0, 2).toString("ascii");
    if (code.includes("R") || code.includes("C")) {
      const sourceEntry = entries.next();
      if (sourceEntry.done) throw new Error("Git returned an incomplete rename/copy record");
      if (code.includes("R")) {
        const source = decodePath(sourceEntry.value, warnings);
        if (source !== undefined) sources.set(source, code);
      }
    }
    const path = decodePath(entry.subarray(3), warnings);
    if (path !== undefined) result.set(path, { code, tracked: code !== "??" });
  }
  for (const [path, code] of sources) {
    result.set(path, { code: `rename source: ${code} ${result.get(path)?.code ?? ""}`, tracked: true });
  }
  return result;
}

async function stageSignatures(root: string, entries: [string, FileStatus][]): Promise<Map<string, string>> {
  const signatures = new Map<string, string>();
  const paths = entries.filter(([, { code }]) => code[0] !== " " && code !== "??").map(([path]) => path);
  for (const batch of pathBatches(paths)) {
    const output = await runGit(root, ["ls-files", "--stage", "-z", "--", ...batch]);
    if (output.code !== 0) throw gitFailure("ls-files", output);
    for (const record of nulEntries(output.stdout)) {
      const tab = record.indexOf(9);
      if (tab < 0) throw new Error("Git returned an invalid index record");
      const path = pathDecoder.decode(record.subarray(tab + 1));
      signatures.set(path, `${signatures.get(path) ?? ""}${record.subarray(0, tab).toString("ascii")}\n`);
    }
  }
  // An absent index entry is meaningful for staged deletions. Keep it distinct
  // from a missing signature caused by a closed or unreadable index.
  for (const path of paths) if (!signatures.has(path)) signatures.set(path, "");
  return signatures;
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function metadata(stat: Stats): Fingerprint {
  return { mode: stat.mode, size: stat.size, mtimeMs: stat.mtimeMs };
}

async function fingerprint(
  root: string, path: string, parents: Map<string, Promise<string>>,
): Promise<Fingerprint | undefined> {
  const filename = resolve(root, path);
  if (!within(root, filename) || filename === root) throw new Error("Path is outside the worktree");

  try {
    const parent = dirname(filename);
    let canonicalParent = parents.get(parent);
    if (!canonicalParent) {
      canonicalParent = realpath(parent);
      parents.set(parent, canonicalParent);
    }
    if (!within(root, await canonicalParent)) throw new Error("Parent directory is outside the worktree");

    const stat = await lstat(filename);
    if (stat.isSymbolicLink()) {
      const target = await readlink(filename, { encoding: "buffer" });
      return { ...metadata(stat), hash: hashBytes(target) };
    }
    if (!stat.isFile() || stat.size > maxFingerprintBytes) return metadata(stat);

    // Use an open descriptor so a regular file replaced by a symlink or FIFO
    // during the snapshot cannot redirect or block the content read.
    const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.size > maxFingerprintBytes) return metadata(opened);
      const bytes = Buffer.allocUnsafe(opened.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const final = await file.stat();
      if (final.size !== opened.size || final.mtimeMs !== opened.mtimeMs || offset !== final.size) {
        throw new Error("File changed while its fingerprint was being read");
      }
      return { ...metadata(final), hash: hashBytes(bytes.subarray(0, offset)) };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return undefined;
    throw error;
  }
}

async function readHead(root: string): Promise<string | undefined> {
  const result = await runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (result.code === 1 && !result.stderr) return undefined; // An unborn branch has no HEAD commit.
  if (result.code !== 0) throw gitFailure("rev-parse HEAD", result);
  return result.stdout.toString("ascii").trim();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function captureGitSnapshot(cwd: string): Promise<GitSnapshot> {
  const warnings: string[] = [];
  const entries = new Map<string, FileSnapshot>();
  let root: string | undefined;
  try {
    root = await resolveRoot(cwd);
    if (!root) return { entries, warnings, complete: true };
    const worktree = root;
    const [status, head] = await Promise.all([
      runGit(root, ["status", "--porcelain=v1", "-uall", "-z", "--ignore-submodules=none"]),
      readHead(root).catch((error: unknown) => {
        warnings.push(errorMessage(error));
        return undefined;
      }),
    ]);
    if (status.code !== 0) throw gitFailure("status", status);
    const files = [...parseStatus(status.stdout, warnings)];
    const index = await stageSignatures(root, files).catch((error: unknown) => {
      warnings.push(errorMessage(error));
      return undefined;
    });
    const parents = new Map<string, Promise<string>>();
    // Keep simultaneous descriptor reads and memory bounded on large worktrees.
    for (let start = 0; start < files.length; start += 8) {
      await Promise.all(files.slice(start, start + 8).map(async ([path, status]) => {
        const stamp = await fingerprint(worktree, path, parents).catch((error: unknown) => {
          warnings.push(`Could not fingerprint ${JSON.stringify(path)}: ${errorMessage(error)}`);
          return undefined;
        });
        entries.set(path, { ...status, fingerprint: stamp, index: index?.get(path) });
      }));
    }
    return { root, head, entries, warnings, complete: true };
  } catch (error) {
    warnings.push(errorMessage(error));
    return { root, entries, warnings, complete: false };
  }
}

function differs(before: FileSnapshot | undefined, after: FileSnapshot | undefined): boolean {
  if (!before || !after) return before !== after;
  if (before.code !== after.code) return true;
  if (before.index !== undefined && after.index !== undefined && before.index !== after.index) return true;
  const a = before.fingerprint;
  const b = after.fingerprint;
  if (!a || !b) return false;
  if (a.mode !== b.mode || a.size !== b.size) return true;
  return a.hash !== undefined && b.hash !== undefined ? a.hash !== b.hash : a.mtimeMs !== b.mtimeMs;
}

async function diffBase(root: string, head: string | undefined): Promise<string> {
  if (head !== undefined) return head;
  const empty = await runGit(root, ["hash-object", "-t", "tree", "--stdin"]);
  if (empty.code !== 0) throw gitFailure("hash-object", empty);
  return empty.stdout.toString("ascii").trim();
}

function* pathBatches(paths: string[]): IterableIterator<string[]> {
  let batch: string[] = [];
  let size = 0;
  for (const path of paths) {
    const entrySize = Buffer.byteLength(path) + 1;
    if (batch.length && size + entrySize > 12_000) {
      yield batch;
      batch = [];
      size = 0;
    }
    batch.push(path);
    size += entrySize;
  }
  if (batch.length) yield batch;
}

export async function compareGitSnapshots(before: GitSnapshot, after: GitSnapshot): Promise<GitAuditResult> {
  const root = after.root;
  const warnings = [...new Set([...before.warnings, ...after.warnings])];
  const changed = new Set<string>();
  const tracked = new Set<string>();
  const stats: string[] = [];

  if (root && root === before.root && before.complete && after.complete) {
    for (const path of new Set([...before.entries.keys(), ...after.entries.keys()])) {
      const previous = before.entries.get(path);
      const current = after.entries.get(path);
      if (differs(previous, current)) {
        changed.add(path);
        if (previous?.tracked || current?.tracked) tracked.add(path);
      }
    }

    try {
      const base = await diffBase(root, before.head);
      if (before.head !== after.head) {
        const end = await diffBase(root, after.head);
        const committed = await runGit(root, ["diff", "--name-only", "--no-renames", "-z", base, end, "--"]);
        if (committed.code !== 0) throw gitFailure("diff --name-only", committed);
        for (const raw of nulEntries(committed.stdout)) {
          const path = decodePath(raw, warnings);
          if (path !== undefined) {
            changed.add(path);
            tracked.add(path);
          }
        }
      }

      for (const paths of pathBatches([...tracked].sort())) {
        const stat = await runGit(root, ["diff", "--stat", "--no-ext-diff", "--no-textconv", "--color=never", base, "--", ...paths]);
        if (stat.code !== 0) throw gitFailure("diff --stat", stat);
        const body = stat.stdout.toString("utf8").trimEnd();
        if (body) stats.push(body);
      }
    } catch (error) {
      warnings.push(errorMessage(error));
    }
  } else if (before.root !== root) {
    warnings.push("Git worktree changed between snapshots; change attribution is unavailable");
  }

  return {
    is_git_repo: before.root !== undefined || root !== undefined,
    changed_files: [...changed].sort(),
    diff_stat: stats.join("\n"),
    ...(warnings.length ? { warnings } : {}),
  };
}
