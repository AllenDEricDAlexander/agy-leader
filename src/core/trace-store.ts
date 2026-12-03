import { appendFile, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { parseNdjsonBatch, truncateUtf8Bytes } from "./accelerator.ts";
import { withFileWriteLock } from "./file-write-lock.ts";
import { findGitWorktreeRoot } from "./git-audit.ts";
import type { TelemetryRecord, TelemetrySink, TurnTelemetryOutcome } from "./telemetry-hook.ts";
import type { ProjectTrace, SessionTrace, TraceQuery, TraceSnapshot, TraceStageName, TraceStageStatus, TraceTool, TurnTrace } from "./trace-types.ts";
import type { Sandbox } from "./types.ts";

const MAX_RECORDS = 2_000;
const MAX_STEPS = 12;
const MAX_DIFF_BYTES = 4_096;
const MAX_FILES = 128;
const MAX_FILE_PATH_BYTES = 8_192;
const DEFAULT_PAGE_SIZE = 200;
const MAX_PAGE_SIZE = 500;
const MAX_PAGE_BYTES = 2_000_000;
const MAX_ACTIVE_TRACES = 24;
const MAX_PROJECT_BYTES = 1_500_000;
const MAX_SUMMARY_FILE_BYTES = 384_000;
const TRACE_WRITE_LOCK_ERROR = "Local trace file is locked by another MCP process.";
const STAGES: readonly TraceStageName[] = ["agy_dispatch", "mcp_prepare", "cli_execute", "audit_return"];

const stageSchema = z.object({
  status: z.enum(["pending", "active", "done", "failed", "cancelled"]),
  elapsed_ms: z.number().min(0),
  started_at: z.number().optional(),
  finished_at: z.number().optional(),
});

// Strip unrecognized fields, including old metadata the panel never needs.
const completedTraceSchema = z.object({
  trace_id: z.string().min(1),
  session_key: z.string().min(1),
  thread_id: z.string().optional(),
  turn_id: z.string().optional(),
  job_id: z.string().optional(),
  project_path: z.string().min(1),
  project_name: z.string().min(1),
  tool: z.enum(["agent_ask", "agent_run_task", "agent_start_task"]),
  provider: z.string().min(1),
  cwd: z.string().min(1),
  prompt_preview: z.string(),
  sandbox: z.enum(["read-only", "workspace-write"]),
  isolated_worktree: z.boolean().optional(),
  worktree_id: z.string().optional(),
  model: z.string().optional(),
  reasoning_effort: z.string().optional(),
  phase: z.enum(["connecting", "thinking", "coding", "executing", "completed", "failed"]).optional(),
  status: z.enum(["completed", "failed", "cancelled"]),
  stages: z.object({
    agy_dispatch: stageSchema,
    mcp_prepare: stageSchema,
    cli_execute: stageSchema,
    audit_return: stageSchema,
  }),
  steps: z.array(z.object({ kind: z.string().max(256), label: z.string().max(320), ts: z.number() })).max(MAX_STEPS),
  changed_files: z.array(z.string().max(MAX_FILE_PATH_BYTES)).max(MAX_FILES),
  changed_files_truncated: z.literal(true).optional(),
  diff_stat: z.string().max(MAX_DIFF_BYTES),
  diff_stat_truncated: z.literal(true).optional(),
  started_at: z.number(),
  finished_at: z.number(),
  elapsed_ms: z.number().min(0),
  error: z.string().optional(),
}) satisfies z.ZodType<TurnTrace>;

type CompletedTrace = z.infer<typeof completedTraceSchema>;

const archiveEntriesSchema = z.array(z.tuple([z.string().min(1), z.number().int().nonnegative()]));
const archiveSchema = z.object({ project: archiveEntriesSchema, session: archiveEntriesSchema });
type ArchiveScope = "project" | "session";
type TraceArchives = Record<ArchiveScope, Map<string, number>>;

function emptyArchives(): TraceArchives {
  return { project: new Map(), session: new Map() };
}

export interface TraceStoreOptions {
  /** null keeps history in memory without opening a file. */
  filePath?: string | null;
  maxRecords?: number;
}

export interface BeginTrace {
  tool: TraceTool;
  provider: string;
  cwd: string;
  prompt: string;
  sandbox: Sandbox;
  isolated_worktree?: boolean;
  worktree_id?: string;
  thread_id?: string;
  model?: string;
  reasoning_effort?: string;
}

interface FileCache {
  signature: string;
  rows: CompletedTrace[];
  repair: boolean;
}

function buildRecordLimit(maxRecords = MAX_RECORDS): number {
  if (!Number.isInteger(maxRecords) || maxRecords < 1 || maxRecords > MAX_RECORDS) {
    throw new RangeError(`Trace retention must be an integer from 1 to ${MAX_RECORDS}.`);
  }
  return maxRecords;
}

function defaultFilePath(): string {
  return process.env.AGY_LEADER_TRACE_FILE?.trim() ||
    process.env.AGENT_MCP_TRACE_FILE?.trim() ||
    join(homedir(), ".gemini", "config", "agy-leader-traces.jsonl");
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function isMissing(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

function parseRows(raw: string): { rows: CompletedTrace[]; repair: boolean } {
  let repair = raw.length > 0 && !raw.endsWith("\n");
  let values: unknown[];
  try {
    values = parseNdjsonBatch(raw);
  } catch {
    // A process crash can leave a partial row; one damaged line must not hide valid history.
    repair = true;
    values = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        values.push(...parseNdjsonBatch(line));
      } catch {
        // Ignore only the damaged line.
      }
    }
  }
  const rows = new Map<string, CompletedTrace>();
  for (const value of values) {
    const parsed = completedTraceSchema.safeParse(value);
    if (!parsed.success) {
      repair = true;
      continue;
    }
    if (rows.delete(parsed.data.trace_id)) repair = true;
    rows.set(parsed.data.trace_id, parsed.data);
  }
  return { rows: [...rows.values()], repair };
}

// A shared queue also serializes independently created stores in one MCP process.
const fileQueues = new Map<string, Promise<void>>();

export class JsonlTraceSink {
  readonly filePath: string | null;
  readonly #maxRecords: number;
  #cache?: FileCache;
  #memory: CompletedTrace[] = [];
  #archives = emptyArchives();
  #tail = Promise.resolve();

  constructor(options: TraceStoreOptions = {}) {
    const location = options.filePath === undefined ? defaultFilePath() : options.filePath;
    this.filePath = location === null ? null : resolve(location);
    this.#maxRecords = buildRecordLimit(options.maxRecords);
  }

  append(row: CompletedTrace): Promise<void> {
    return this.#enqueue(async () => {
      if (this.filePath === null) {
        this.#memory = [...this.#memory.filter((item) => item.trace_id !== row.trace_id), row].slice(-this.#maxRecords);
        return;
      }
      const path = this.filePath;
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await withFileWriteLock(path, TRACE_WRITE_LOCK_ERROR, async () => {
        const file = await this.#readFile(path);
        const rows = [...file.rows.filter((item) => item.trace_id !== row.trace_id), row];
        this.#cache = undefined;
        if (file.repair || rows.length > this.#maxRecords || rows.length === file.rows.length) {
          await this.#replace(path, rows.slice(-this.#maxRecords).map(jsonLine).join(""));
        } else {
          await appendFile(path, jsonLine(row), { mode: 0o600 });
        }
      });
    });
  }

  history(): Promise<CompletedTrace[]> {
    return this.#enqueue(async () => {
      if (this.filePath === null) return this.#memory.slice();
      return (await this.#readFile(this.filePath)).rows.slice(-this.#maxRecords);
    });
  }

  archives(): Promise<TraceArchives> {
    return this.#enqueue(() => this.#readArchives());
  }

  setArchived(scope: ArchiveScope, key: string, archived: boolean, localTraces: () => TurnTrace[]): Promise<void> {
    return this.#enqueue(() => this.#changeArchives(async (archives) => {
      const entries = archives[scope];
      let target = key;
      if (!entries.has(key)) {
        const matches = (trace: TurnTrace) => archiveKey(trace, scope) === key || (scope === "session" && trace.trace_id === key);
        const rows = this.filePath === null ? this.#memory : (await this.#readFile(this.filePath)).rows;
        const trace = localTraces().find(matches) ?? rows.find(matches);
        if (!trace) {
          if (archived) throw new Error(`Unknown trace ${scope}: ${key}`);
          return;
        }
        target = archiveKey(trace, scope);
      }
      if (entries.has(target) === archived) return;
      const changed = new Map(entries);
      if (archived) changed.set(target, Date.now());
      else changed.delete(target);
      return { ...archives, [scope]: changed };
    }));
  }

  moveSessionArchive(from: string, to: string): Promise<void> {
    return this.#enqueue(async () => {
      if (!(await this.#readArchives()).session.has(from)) return;
      await this.#changeArchives((archives) => {
        const timestamp = archives.session.get(from);
        if (timestamp === undefined) return;
        const session = new Map(archives.session);
        session.delete(from);
        if (!session.has(to)) session.set(to, timestamp);
        return { ...archives, session };
      });
    });
  }

  clear(): Promise<void> {
    return this.#enqueue(async () => {
      if (this.filePath === null) {
        this.#memory = [];
        return;
      }
      const path = this.filePath;
      if ((await this.#readFile(path)).signature === "missing") return;
      await withFileWriteLock(path, TRACE_WRITE_LOCK_ERROR, async () => {
        this.#cache = undefined;
        await this.#replace(path, "");
      });
    });
  }

  flush(): Promise<void> {
    return this.#tail;
  }

  #enqueue<T>(action: () => Promise<T>): Promise<T> {
    const path = this.filePath;
    const previous = path === null ? this.#tail : fileQueues.get(path);
    const result = (previous ?? Promise.resolve()).then(action);
    const settled = result.then(() => undefined, () => undefined);
    this.#tail = settled;
    if (path !== null) {
      fileQueues.set(path, settled);
      void settled.then(() => { if (fileQueues.get(path) === settled) fileQueues.delete(path); });
    }
    return result;
  }

  async #readFile(path: string): Promise<FileCache> {
    try {
      const info = await stat(path);
      const signature = `${info.mtimeMs}:${info.size}`;
      if (this.#cache?.signature === signature) return this.#cache;
      const data = parseRows(await readFile(path, "utf8"));
      return this.#cache = { signature, ...data };
    } catch (error) {
      if (!isMissing(error)) throw error;
      return this.#cache = { signature: "missing", rows: [], repair: false };
    }
  }

  async #readArchives(): Promise<TraceArchives> {
    if (this.filePath === null) return this.#archives;
    try {
      const raw = await readFile(`${this.filePath}.archive.json`, "utf8");
      const parsed = archiveSchema.parse(JSON.parse(raw));
      return { project: new Map(parsed.project), session: new Map(parsed.session) };
    } catch (error) {
      if (!isMissing(error)) throw error;
      return emptyArchives();
    }
  }

  async #changeArchives(change: (archives: TraceArchives) => TraceArchives | undefined | Promise<TraceArchives | undefined>): Promise<void> {
    const path = this.filePath;
    const update = async () => {
      const next = await change(await this.#readArchives());
      if (!next) return;
      if (path === null) {
        this.#archives = next;
      } else {
        await this.#replace(`${path}.archive.json`, JSON.stringify({ project: [...next.project], session: [...next.session] }) + "\n");
      }
    };
    if (path === null) return update();
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await withFileWriteLock(path, TRACE_WRITE_LOCK_ERROR, update);
  }

  async #replace(path: string, text: string): Promise<void> {
    const temporary = join(dirname(path), `.${basename(path)}.${crypto.randomUUID()}.tmp`);
    try {
      await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

function jsonLine(row: CompletedTrace): string {
  return `${JSON.stringify(row)}\n`;
}

function elapsed(start: number, end: number): number {
  return Math.max(0, end - start);
}

function closeStage(trace: TurnTrace, name: TraceStageName, status: TraceStageStatus, time: number): void {
  const stage = trace.stages[name];
  const start = stage.started_at ?? time;
  stage.status = status;
  stage.started_at = start;
  stage.finished_at = Math.max(start, time);
  stage.elapsed_ms = elapsed(start, time);
}

function enterStage(
  trace: TurnTrace,
  name: TraceStageName,
  time: number,
  previousStatus: TraceStageStatus = "done",
): void {
  if (trace.stages[name].status !== "pending") return;
  if (trace.active_stage) {
    closeStage(trace, trace.active_stage, previousStatus, time);
  }
  trace.stages[name] = { status: "active", started_at: time, elapsed_ms: 0 };
  trace.active_stage = name;
}

function copyAtTime(trace: TurnTrace, now: number): TurnTrace {
  const copy = structuredClone(trace);
  if (copy.status === "running") {
    copy.elapsed_ms = elapsed(copy.started_at, now);
    if (copy.active_stage) {
      const stage = copy.stages[copy.active_stage];
      stage.elapsed_ms = elapsed(stage.started_at ?? now, now);
    }
  }
  return copy;
}

function recency(turn: TurnTrace): number {
  if (turn.finished_at !== undefined) return turn.finished_at;
  const stageStart = turn.active_stage && turn.stages[turn.active_stage].started_at;
  return Math.max(turn.started_at, stageStart || 0, turn.steps.at(-1)?.ts ?? 0);
}

interface TraceFiles {
  changed_files: string[];
  changed_files_truncated?: true;
}

function aggregateFiles(turns: TurnTrace[]): TraceFiles {
  return boundedFiles(turns.flatMap((turn) => turn.changed_files), turns.some((turn) => turn.changed_files_truncated));
}

function boundedFiles(paths: string[], alreadyTruncated = false): TraceFiles {
  const files = new Set<string>();
  let bytes = 0;
  let truncated = alreadyTruncated;
  for (const file of paths) {
    if (files.has(file)) continue;
    const length = Buffer.byteLength(file);
    if (files.size === MAX_FILES || bytes + length > MAX_FILE_PATH_BYTES) {
      truncated = true;
      continue;
    }
    files.add(file);
    bytes += length;
  }
  return { changed_files: [...files], ...(truncated ? { changed_files_truncated: true } : {}) };
}

function addToGroup(groups: Map<string, TurnTrace[]>, key: string, turn: TurnTrace): void {
  const group = groups.get(key);
  if (group) group.push(turn);
  else groups.set(key, [turn]);
}

function limitFileSummaries(rows: TraceFiles[]): void {
  let remaining = MAX_SUMMARY_FILE_BYTES;
  for (const row of rows) {
    const count = row.changed_files.length;
    row.changed_files = row.changed_files.filter((file) => {
      const bytes = Buffer.byteLength(JSON.stringify(file)) + 1;
      if (bytes > remaining) return false;
      remaining -= bytes;
      return true;
    });
    if (row.changed_files.length < count) row.changed_files_truncated = true;
  }
}

function detailPage(turns: TurnTrace[], offset: number, limit: number): TurnTrace[] {
  let bytes = 0;
  const page: TurnTrace[] = [];
  for (const turn of turns.slice(offset, offset + limit)) {
    bytes += Buffer.byteLength(JSON.stringify(turn));
    if (bytes > MAX_PAGE_BYTES) break;
    page.push(turn);
  }
  return page;
}

function archiveKey(trace: TurnTrace, scope: ArchiveScope): string {
  return scope === "project" ? trace.project_path : trace.session_key;
}

function sessionArchive(trace: TurnTrace, archives: TraceArchives): Pick<SessionTrace, "archived" | "archived_at" | "archive_source" | "project_archived"> {
  const sessionAt = archives.session.get(trace.session_key);
  const projectAt = archives.project.get(trace.project_path);
  if (sessionAt !== undefined) {
    return {
      archived: true, archived_at: sessionAt, archive_source: "session",
      ...(projectAt === undefined ? {} : { project_archived: true as const }),
    };
  }
  if (projectAt !== undefined) return { archived: true, archived_at: projectAt, archive_source: "project", project_archived: true };
  return {};
}

type ArchiveCounts = Pick<TraceSnapshot["summary"], "archived_project_count" | "archived_session_count">;

function aggregate(turns: TurnTrace[], offset: number, limit: number, archives: TraceArchives, archiveCounts: ArchiveCounts): TraceSnapshot {
  const sessions = new Map<string, TurnTrace[]>();
  const selectedSessions = new Map<string, TurnTrace[]>();
  const projects = new Map<string, TurnTrace[]>();
  const providerCounts = new Map<string, number>();
  const active: TurnTrace[] = [];
  const page = detailPage(turns, offset, limit);
  for (const turn of page) addToGroup(selectedSessions, turn.session_key, turn);
  let finished = 0;
  let completed = 0;
  let totalElapsed = 0;
  for (const turn of turns) {
    addToGroup(sessions, turn.session_key, turn);
    addToGroup(projects, turn.project_path, turn);
    providerCounts.set(turn.provider, (providerCounts.get(turn.provider) ?? 0) + 1);
    if (turn.status === "running") {
      active.push(turn);
    } else {
      finished++;
      if (turn.status === "completed") completed++;
      totalElapsed += turn.elapsed_ms;
    }
  }

  const projectRows: ProjectTrace[] = [];
  for (const [path, rows] of projects) {
    const [latest] = rows;
    if (!latest) continue;
    const archivedAt = archives.project.get(path);
    projectRows.push({
      project_path: path,
      project_name: latest.project_name,
      ...(archivedAt === undefined ? {} : { archived: true, archived_at: archivedAt }),
      active_count: rows.filter((turn) => turn.status === "running").length,
      session_count: new Set(rows.map((turn) => turn.session_key)).size,
      providers: [...new Set(rows.map((turn) => turn.provider))].sort(),
      recent_activity_at: Math.max(...rows.map(recency)),
      ...aggregateFiles(rows),
    });
  }
  const sessionRows: SessionTrace[] = [];
  for (const [key, rows] of sessions) {
    const [latest] = rows;
    const details = selectedSessions.get(key);
    if (!latest || !details) continue;
    const modeled = rows.find((turn) => turn.model) ?? latest;
    sessionRows.push({
      session_key: key,
      project_path: latest.project_path,
      project_name: latest.project_name,
      ...sessionArchive(latest, archives),
      provider: latest.provider,
      thread_id: latest.thread_id,
      model: modeled.model,
      reasoning_effort: modeled.reasoning_effort,
      isolated_worktree: latest.isolated_worktree,
      worktree_id: latest.worktree_id,
      turn_count: rows.length,
      total_elapsed_ms: rows.reduce((total, turn) => total + turn.elapsed_ms, 0),
      status: latest.status,
      recent_activity_at: Math.max(...rows.map(recency)),
      turns: details,
      turns_truncated: details.length < rows.length,
      ...aggregateFiles(rows),
    });
  }
  const activitySort = (a: { recent_activity_at: number }, b: { recent_activity_at: number }) =>
    b.recent_activity_at - a.recent_activity_at;
  projectRows.sort(activitySort);
  sessionRows.sort(activitySort);
  limitFileSummaries(projectRows);
  limitFileSummaries(sessionRows);
  let projectBytes = 0;
  const visibleProjects = projectRows.filter((project) => {
    projectBytes += Buffer.byteLength(JSON.stringify(project));
    return projectBytes <= MAX_PROJECT_BYTES;
  });
  return {
    active_traces: detailPage(active, 0, Math.min(limit, MAX_ACTIVE_TRACES)),
    latest_trace: turns[0],
    summary: {
      active_count: active.length,
      project_count: projects.size,
      session_count: sessions.size,
      ...archiveCounts,
      turn_count: turns.length,
      provider_counts: Object.fromEntries(providerCounts),
      success_rate: finished ? completed / finished : null,
      average_elapsed_ms: finished ? Math.round(totalElapsed / finished) : null,
    },
    projects: visibleProjects,
    ...(visibleProjects.length < projectRows.length ? { projects_truncated: true as const } : {}),
    sessions: sessionRows,
    pagination: { offset, limit, total_turns: turns.length, returned_turns: page.length, has_more: offset + page.length < turns.length },
  };
}

export class TraceStore implements TelemetrySink {
  readonly #active = new Map<string, TurnTrace>();
  readonly #saving = new Map<string, Promise<void>>();
  readonly #unsaved = new Map<string, CompletedTrace>();
  readonly #sink: JsonlTraceSink;
  readonly #maxRecords: number;
  #storageWarning = false;

  constructor(options: TraceStoreOptions = {}) {
    this.#maxRecords = buildRecordLimit(options.maxRecords);
    this.#sink = new JsonlTraceSink(options);
  }

  async begin(input: BeginTrace): Promise<string> {
    const traceId = crypto.randomUUID();
    const now = Date.now();
    const cwd = resolve(input.cwd);
    const trace: TurnTrace = {
      trace_id: traceId,
      session_key: input.thread_id ? `${input.provider}:${input.thread_id}` : traceId,
      thread_id: input.thread_id,
      project_path: cwd,
      project_name: basename(cwd) || cwd,
      provider: input.provider,
      tool: input.tool,
      cwd,
      sandbox: input.sandbox,
      isolated_worktree: input.worktree_id ? true : input.isolated_worktree,
      worktree_id: input.worktree_id,
      model: input.model,
      reasoning_effort: input.reasoning_effort,
      prompt_preview: truncateUtf8Bytes(input.prompt.trim(), 384),
      status: "running",
      active_stage: "agy_dispatch",
      stages: {
        agy_dispatch: { status: "active", started_at: now, elapsed_ms: 0 },
        mcp_prepare: { status: "pending", elapsed_ms: 0 },
        cli_execute: { status: "pending", elapsed_ms: 0 },
        audit_return: { status: "pending", elapsed_ms: 0 },
      },
      started_at: now,
      elapsed_ms: 0,
      steps: [],
      changed_files: [],
      diff_stat: "",
    };
    this.#active.set(traceId, trace);
    // The server observes the AGY dispatch when the handler is entered. Git
    // discovery and path resolution are part of MCP preparation.
    enterStage(trace, "mcp_prepare", now);
    trace.cwd = await realpath(cwd).catch(() => cwd);
    trace.project_path = await findGitWorktreeRoot(trace.cwd) ?? trace.cwd;
    trace.project_name = basename(trace.project_path) || trace.project_path;
    return traceId;
  }

  bindJob(traceId: string, jobId: string): void {
    const trace = this.#active.get(traceId);
    if (trace) trace.job_id = jobId;
  }

  bindWorktree(traceId: string, worktreeId: string): void {
    const trace = this.#active.get(traceId);
    if (!trace) return;
    trace.isolated_worktree = true;
    trace.worktree_id = worktreeId;
  }

  record(entry: TelemetryRecord): void | Promise<void> {
    if (!entry.trace_id) return;
    const trace = this.#active.get(entry.trace_id);
    if (!trace || entry.provider !== trace.provider) return;
    if (entry.job_id) trace.job_id = entry.job_id;

    const event = entry.event;
    switch (event.type) {
      case "trace_worktree":
        this.bindWorktree(trace.trace_id, event.worktree_id);
        break;
      case "session":
        this.#setThread(trace, event.thread_id);
        if (event.turn_id) trace.turn_id = event.turn_id;
        if (event.model) trace.model = event.model;
        if (event.reasoning_effort) trace.reasoning_effort = event.reasoning_effort;
        enterStage(trace, "cli_execute", entry.ts);
        break;
      case "phase_change":
        trace.phase = event.phase;
        if (event.phase === "thinking" || event.phase === "coding" || event.phase === "executing") {
          enterStage(trace, "cli_execute", entry.ts);
        }
        break;
      case "step":
        enterStage(trace, "cli_execute", entry.ts);
        trace.steps.push({ kind: truncateUtf8Bytes(event.kind, 256), label: truncateUtf8Bytes(event.label, 320), ts: event.ts });
        if (trace.steps.length > MAX_STEPS) trace.steps.shift();
        break;
      case "trace_audit_return": {
        // Providers with no progress events still have an observed invocation interval.
        const earliest = trace.stages.mcp_prepare.started_at ?? trace.started_at;
        enterStage(trace, "cli_execute", Math.max(earliest, event.started_at));
        const end = event.status === "completed" ? "done" : event.status;
        enterStage(trace, "audit_return", entry.ts, end);
        break;
      }
      case "trace_terminal":
        // Synchronous MCP calls close audit_return after formatting their response.
        // A background run owns its terminal response after the original dispatch returns.
        if (trace.tool === "agent_start_task") return this.finish(trace.trace_id, event.outcome, entry.ts);
        break;
      case "message":
      case "token_usage":
        break;
    }
  }

  finish(traceId: string, outcome: TurnTelemetryOutcome, time = Date.now()): Promise<void> {
    const trace = this.#active.get(traceId);
    if (!trace) return this.#saving.get(traceId) ?? Promise.resolve();
    const result = outcome.result;
    if (result) {
      this.#setThread(trace, result.thread_id);
      trace.turn_id = result.turn_id;
      trace.model = result.model;
      trace.reasoning_effort = result.reasoning_effort ?? trace.reasoning_effort;
    }
    const audit = outcome.git_audit ?? result?.git_audit;
    if (audit) {
      Object.assign(trace, boundedFiles(audit.changed_files));
      trace.diff_stat = truncateUtf8Bytes(audit.diff_stat, MAX_DIFF_BYTES);
      if (trace.diff_stat !== audit.diff_stat) trace.diff_stat_truncated = true;
    }
    if (outcome.error) trace.error = truncateUtf8Bytes(outcome.error, 512);
    if (outcome.status === "completed") {
      for (const name of STAGES) enterStage(trace, name, time);
    }
    if (trace.active_stage) {
      const status = outcome.status === "completed" || trace.active_stage === "audit_return" ? "done" : outcome.status;
      closeStage(trace, trace.active_stage, status, time);
    }
    delete trace.active_stage;
    const row: CompletedTrace = { ...trace, status: outcome.status, finished_at: time };
    row.elapsed_ms = elapsed(row.started_at, time);
    this.#active.delete(traceId);
    const saving = this.#sink.append(row).catch(() => {
      this.#warnStorage();
      this.#unsaved.set(traceId, row);
      if (this.#unsaved.size > this.#maxRecords) {
        const oldest = this.#unsaved.keys().next().value;
        if (oldest) this.#unsaved.delete(oldest);
      }
    }).finally(() => this.#saving.delete(traceId));
    this.#saving.set(traceId, saving);
    return saving;
  }

  async getTraceSnapshot(query: TraceQuery = {}): Promise<TraceSnapshot> {
    const path = query.project_path;
    const filterPath = path ? await realpath(path).catch(() => resolve(path)) : undefined;
    const now = Date.now();
    const active = [...this.#active.values()].map((trace) => copyAtTime(trace, now));
    const [persisted, archives] = await Promise.all([
      this.#sink.history().catch(() => {
        this.#warnStorage();
        return [];
      }),
      this.#sink.archives().catch(() => {
        this.#warnStorage();
        return emptyArchives();
      }),
    ]);
    const history = new Map(persisted.map((trace) => [trace.trace_id, trace]));
    for (const row of this.#unsaved.values()) history.set(row.trace_id, row);
    const recent = [...history.values()].reverse().sort((a, b) => b.finished_at - a.finished_at).slice(0, this.#maxRecords);
    const all = new Map(active.map((trace) => [trace.trace_id, trace]));
    for (const row of recent) all.set(row.trace_id, structuredClone(row));
    const archivedProjects = new Set<string>();
    const archivedSessions = new Set<string>();
    const archiveFilter = query.archived ?? "active";
    const filtered = [...all.values()].filter((trace) => {
      const projectArchived = archives.project.has(trace.project_path);
      const sessionArchived = projectArchived || archives.session.has(trace.session_key);
      if (projectArchived) archivedProjects.add(trace.project_path);
      if (sessionArchived) archivedSessions.add(trace.session_key);
      return (archiveFilter === "all" || sessionArchived === (archiveFilter === "archived")) &&
        (!filterPath || trace.project_path === filterPath) &&
        (!query.provider || trace.provider === query.provider) &&
        (!query.session_key || trace.session_key === query.session_key);
    });
    filtered.sort((a, b) => b.started_at - a.started_at || recency(b) - recency(a));
    const latest = new Map<string, TurnTrace>();
    for (const trace of filtered) if (!latest.has(trace.session_key)) latest.set(trace.session_key, trace);
    const matching = query.status ? filtered.filter((trace) => latest.get(trace.session_key)?.status === query.status) : filtered;
    const limit = Number.isFinite(query.limit) && query.limit !== undefined
      ? Math.max(1, Math.min(Math.trunc(query.limit), MAX_PAGE_SIZE))
      : DEFAULT_PAGE_SIZE;
    const offset = Number.isFinite(query.offset) && query.offset !== undefined ? Math.max(0, Math.trunc(query.offset)) : 0;
    return aggregate(matching, offset, limit, archives, {
      archived_project_count: archivedProjects.size,
      archived_session_count: archivedSessions.size,
    });
  }

  async setProjectArchived(projectPath: string, archived: boolean): Promise<void> {
    const path = await realpath(projectPath).catch(() => resolve(projectPath));
    await this.#setArchived("project", path, archived);
  }

  setSessionArchived(sessionKey: string, archived: boolean): Promise<void> {
    return this.#setArchived("session", sessionKey, archived);
  }

  #setArchived(scope: ArchiveScope, key: string, archived: boolean): Promise<void> {
    return this.#sink.setArchived(scope, key, archived, () =>
      [...this.#active.values(), ...this.#unsaved.values()]);
  }

  #setThread(trace: TurnTrace, threadId: string): void {
    const previous = trace.session_key;
    trace.thread_id = threadId;
    trace.session_key = `${trace.provider}:${threadId}`;
    if (previous === trace.trace_id) {
      // A provider may report the session identity after its running turn is archived.
      void this.#sink.moveSessionArchive(previous, trace.session_key).catch(() => this.#warnStorage());
    }
  }

  async clearHistory(): Promise<void> {
    await this.#sink.clear();
    this.#unsaved.clear();
  }

  async flush(): Promise<void> {
    await Promise.all([this.#sink.flush(), ...this.#saving.values()]);
  }

  #warnStorage(): void {
    if (this.#storageWarning) return;
    console.error("[trace] Local history is unavailable. Recent unsaved traces are kept in memory.");
    this.#storageWarning = true;
  }
}
