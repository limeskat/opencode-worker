export type JobStatus = "running" | "completed" | "failed" | "cancelled" | "timed_out";

export interface GitSummary {
  branch: string | null;
  preexisting_dirty: string[];
  changed_files: string[];
  diff_stat: string | null;
}

export interface JobSnapshot {
  status: JobStatus | "not_found";
  job_id: string;
  session_id: string | null;
  cwd: string;
  model: string;
  agent: string;
  worktree_name: string | null;
  worktree_path: string | null;
  duration_ms: number;
  events_seen: number;
  last_activity: string;
  exit_code: number | null;
  output: string | null;
  truncated: boolean;
  log_path: string | null;
  git_summary: GitSummary | null;
  error: string | null;
}

export interface RunParams {
  task: string;
  cwd: string;
  session_id?: string;
  fork?: boolean;
  model?: string;
  agent?: string;
  auto_approve?: boolean;
  worktree?: boolean;
  worktree_name?: string;
  files?: string[];
  title?: string;
  wait_seconds?: number;
  timeout_seconds?: number;
}

export interface BatchSummary {
  completed: number;
  failed: number;
  cancelled: number;
  timed_out: number;
  running: number;
  not_found: number;
}

export interface BatchResult {
  wait_mode: "all" | "any";
  summary: BatchSummary;
  jobs: Array<JobSnapshot | NotFoundJob>;
  still_running_ids: string[];
}

export interface NotFoundJob {
  status: "not_found";
  job_id: string;
  error: string;
}

export interface LogSlice {
  job_id: string;
  spilled: boolean;
  log_slice: string;
  offset: number;
  next_offset: number;
  total_bytes: number;
  has_more: boolean;
}

export interface WorkspaceSession {
  session_id: string | null;
  title: string | null;
  directory: string;
  is_worktree: boolean;
  agent: string | null;
  model: string | null;
  outcome: string | null;
  updated_at: number;
  running_job_id: string | null;
  status: "running" | "idle";
}

export interface AgentInfo {
  id: string;
  name: string;
  mode: string;
  read_only: boolean;
  description: string | null;
}
