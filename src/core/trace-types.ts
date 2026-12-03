import type { Phase, Sandbox, Step } from "./types.ts";

export type TraceTool = "agent_ask" | "agent_run_task" | "agent_start_task";
export type TraceStageName = "agy_dispatch" | "mcp_prepare" | "cli_execute" | "audit_return";
export type TraceStageStatus = "pending" | "active" | "done" | "failed" | "cancelled";
export type TraceStatus = "running" | "completed" | "failed" | "cancelled";

export interface TraceStage {
  status: TraceStageStatus;
  elapsed_ms: number;
  started_at?: number;
  finished_at?: number;
}

export interface TurnTrace {
  trace_id: string;
  session_key: string;
  thread_id?: string;
  turn_id?: string;
  job_id?: string;
  project_path: string;
  project_name: string;
  tool: TraceTool;
  provider: string;
  cwd: string;
  prompt_preview: string;
  sandbox: Sandbox;
  isolated_worktree?: boolean;
  worktree_id?: string;
  model?: string;
  reasoning_effort?: string;
  phase?: Phase;
  status: TraceStatus;
  active_stage?: TraceStageName;
  stages: Record<TraceStageName, TraceStage>;
  steps: Step[];
  changed_files: string[];
  changed_files_truncated?: true;
  diff_stat: string;
  diff_stat_truncated?: true;
  started_at: number;
  finished_at?: number;
  elapsed_ms: number;
  error?: string;
}

export interface ProjectTrace {
  project_path: string;
  project_name: string;
  archived?: boolean;
  archived_at?: number;
  active_count: number;
  session_count: number;
  providers: string[];
  recent_activity_at: number;
  changed_files: string[];
  changed_files_truncated?: true;
}

export interface SessionTrace {
  session_key: string;
  project_path: string;
  project_name: string;
  archived?: boolean;
  archived_at?: number;
  /** A direct session archive takes precedence over its project archive. */
  archive_source?: "project" | "session";
  project_archived?: true;
  provider: string;
  thread_id?: string;
  model?: string;
  reasoning_effort?: string;
  isolated_worktree?: boolean;
  worktree_id?: string;
  turn_count: number;
  total_elapsed_ms: number;
  status: TraceStatus;
  recent_activity_at: number;
  turns: TurnTrace[];
  turns_truncated: boolean;
  changed_files: string[];
  changed_files_truncated?: true;
}

export interface TraceSnapshot {
  active_traces: TurnTrace[];
  latest_trace?: TurnTrace;
  summary: {
    active_count: number;
    project_count: number;
    session_count: number;
    archived_project_count: number;
    archived_session_count: number;
    turn_count: number;
    provider_counts: Record<string, number>;
    success_rate: number | null;
    average_elapsed_ms: number | null;
  };
  projects: ProjectTrace[];
  projects_truncated?: true;
  sessions: SessionTrace[];
  pagination: {
    offset: number;
    limit: number;
    total_turns: number;
    returned_turns: number;
    has_more: boolean;
  };
}

export interface TraceQuery {
  project_path?: string;
  provider?: string;
  status?: TraceStatus;
  session_key?: string;
  /** Defaults to active projects and sessions. */
  archived?: "active" | "archived" | "all";
  /** Cap returned turn details across all sessions. Aggregates still cover all matches. */
  limit?: number;
  offset?: number;
}
