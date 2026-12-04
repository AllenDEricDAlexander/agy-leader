import type { TaskIntensity } from "./model-config.ts";

export type Sandbox = "read-only" | "workspace-write";
export type Phase = "connecting" | "thinking" | "coding" | "executing" | "completed" | "failed";

export interface ProviderCapabilities {
  supportsPersistentSession: boolean;
  supportsReasoningEffort: boolean;
  supportsInterrupt: boolean;
  supportsQuota: boolean;
  supportedSandboxes: Sandbox[];
}

export interface ProviderHealth {
  healthy: boolean;
  message?: string;
  binary_path?: string;
  authenticated?: boolean;
  auth_mode?: string;
}

export interface TokenUsage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  total_tokens: number;
}

export interface Step {
  kind: string;
  label: string;
  ts: number;
}

export type UnifiedEvent =
  | { type: "phase_change"; phase: Phase }
  | ({ type: "step" } & Step)
  | ({ type: "token_usage" } & TokenUsage)
  | { type: "message"; text: string; is_final: boolean }
  // Session identity arrives before completion so a job can interrupt its own turn.
  | { type: "session"; thread_id: string; turn_id?: string; model?: string; reasoning_effort?: string };

export type WorktreeCleanupPolicy = "keep_on_changes" | "always" | "keep";

export interface WorktreeResult {
  worktree_id: string;
  repo_root: string;
  worktree_path: string;
  base_commit: string;
  kept: boolean;
  cleanup_error?: string;
}

export interface TurnRequest {
  prompt: string;
  cwd: string;
  sandbox: Sandbox;
  thread_id?: string;
  model?: string;
  task_intensity?: TaskIntensity;
  reasoning_effort?: string;
  idle_timeout_ms?: number;
  hard_timeout_ms?: number;
  signal?: AbortSignal;
  /** Internal correlation for turns launched through the MCP entry point. */
  trace_id?: string;
  isolate_worktree?: boolean;
  worktree_id?: string;
  worktree_cleanup?: WorktreeCleanupPolicy;
}

export interface GitAuditResult {
  is_git_repo: boolean;
  changed_files: string[];
  diff_stat: string;
  warnings?: string[];
}

export interface TurnResult {
  provider: string;
  thread_id: string;
  turn_id: string;
  status: "completed" | "cancelled";
  model: string;
  reasoning_effort?: string;
  text: string;
  usage?: TokenUsage;
  elapsed_ms: number;
  git_audit?: GitAuditResult;
  worktree?: WorktreeResult;
}

export interface ModelInfo {
  id: string;
  display_name: string;
  description?: string;
  reasoning_efforts: string[];
  default_reasoning_effort?: string;
  is_default?: boolean;
}

export interface ModelListResult {
  provider: string;
  models: ModelInfo[];
  default_model?: string;
  default_reasoning_effort?: string;
  source: "live" | "cache" | "config";
  warning?: string;
}

export interface ThreadInfo {
  id: string;
  cwd?: string;
  preview?: string;
}

export interface ThreadActionResult {
  provider: string;
  action: "list" | "close" | "reset";
  threads?: ThreadInfo[];
  thread_id?: string;
  message?: string;
}

export type JobStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export interface JobSnapshot {
  job_id: string;
  provider: string;
  status: JobStatus;
  thread_id?: string;
  turn_id?: string;
  phase?: Phase;
  steps: Step[];
  progress_note: string;
  model?: string;
  reasoning_effort?: string;
  elapsed_ms: number;
  created_at: number;
  last_activity_at?: number;
  idle_ms?: number;
  finished_at?: number;
  result?: TurnResult;
  git_audit?: GitAuditResult;
  error?: string;
  worktree?: WorktreeResult;
}
