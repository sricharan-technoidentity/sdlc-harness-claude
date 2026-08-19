/**
 * Types shared across the workflow/activity boundary.
 *
 * This module is imported by workflow code, so it must contain ONLY types and
 * plain constants — no imports of sandcastle, no Node built-ins, nothing with
 * a side effect. Temporal's workflow bundler runs in a deterministic V8 isolate
 * where none of those exist. (Invariant 2.)
 *
 * `SchemaName` is imported as a TYPE only: it erases at compile time, so the
 * Zod module it comes from never enters the workflow bundle.
 */
import type { SchemaName } from '#lib/schemas';

/** Where a provisioned workspace lives, and which queue can reach it. */
export interface WorkspaceHandle {
  workspaceId: string;
  /** Per-worker queue. Every activity touching this workspace must be pinned here. */
  taskQueue: string;
  /** The git branch holding the agent's work — the actual durable state. */
  branch: string;
}

export interface ProvisionWorkspaceInput {
  repoUrl: string;
  branch: string;
  /** Optional base commit; defaults to the repo's default branch head. */
  baseRef?: string;
}

export interface ExecInput {
  workspaceId: string;
  command: string;
}

export interface ExecResult {
  exitCode: number;
  /** Last 4KB of combined output. The full stream is at `logPath`. */
  tail: string;
  logPath: string;
}

export interface PublishInput {
  workspaceId: string;
  title: string;
  body?: string;
}

export interface PublishResult {
  branch: string;
  /**
   * `github` when a PR was opened; `local` when the repo has no GitHub remote.
   * The demo runs against a throwaway local repo, so local mode is the normal
   * path there — the branch is still pushed and reviewable.
   */
  mode: 'github' | 'local';
  prUrl?: string;
  prNumber?: number;
  commitShas: string[];
}

/* ------------------------------------------------------------------ *
 * Granular provisioning + teardown (migration doc §6.1 / §6.4).
 *
 * One activity per step, so a failed run's event history reads like a
 * checklist with exactly one unchecked box. Every result below is
 * reference-shaped and bounded — paths, ids, shas, counts, versions — because
 * all of it lands in event history (invariant 3).
 * ------------------------------------------------------------------ */

/** A2 — runs on the SHARED queue and discovers which worker owns everything after it. */
export interface PrepareRepoInput {
  repoUrl: string;
}

export interface PrepareRepoResult {
  /** Host clone path on the worker that served this. */
  repoPath: string;
  /** The winning worker's pinned queue. Everything downstream is addressed here. */
  taskQueue: string;
  defaultBranch: string;
}

/** A3 — cut the worktree. This is where the named branch (invariant 1) is established. */
export interface CreateWorktreeInput {
  repoPath: string;
  branch: string;
  baseRef?: string;
}

export interface CreateWorktreeResult {
  workspaceId: string;
  worktreePath: string;
  branch: string;
  baseRef: string;
  /**
   * True when an existing worktree for this branch was REUSED rather than cut
   * fresh — the recovery path after worker loss. Recorded because "did this run
   * inherit someone else's working directory?" is not answerable afterwards.
   */
  adopted?: boolean;
}

/** A4 — create + start the container. */
export interface StartContainerInput {
  workspaceId: string;
}

export interface StartContainerResult {
  containerId: string;
  containerWorkdir: string;
}

/** A5 — the explicit "ready" marker. Any failure here is a host or image defect. */
export interface VerifyWorkspaceInput {
  workspaceId: string;
}

export interface VerifyWorkspaceResult {
  podmanVersion: string;
  gitVersion: string;
  agentVersion?: string;
  /** False is never returned — a mismatch throws. Present so history records the check ran. */
  uidGidOk: boolean;
  containerUser: string;
}

/** D1/D2/D3 — teardown, split purely so a half-finished cleanup shows which third it reached. */
export interface StopContainerResult {
  stopped: boolean;
}

export interface RemoveWorktreeInput {
  workspaceId: string;
  /** Keep a worktree holding uncommitted work — usually the only evidence of a failure. */
  preserveDirty?: boolean;
}

export interface RemoveWorktreeResult {
  preservedWorktreePath?: string;
}

/* ------------------------------------------------------------------ *
 * Per-iteration chain (migration doc §6.2). B1 and B4 land in phase 2;
 * B2/B3/B5/B6/B7 follow in phase 3.
 * ------------------------------------------------------------------ */

/** B1 — prompt construction, previously invisible inside Sandcastle. */
export interface RenderPromptInput {
  workspaceId: string;
  /** Template path on the worker, e.g. `prompts/implement-issue.md`. */
  promptFile: string;
  promptArgs?: Record<string, string | number | boolean>;
  iteration: number;
}

export interface RenderPromptResult {
  /** Path AS SEEN INSIDE the container. The rendered text never enters a payload. */
  promptPath: string;
  promptBytes: number;
}

/** B4 — the agent run itself. */
export interface InvokeAgentInput {
  workspaceId: string;
  promptPath: string;
  sessionId?: string;
  /** Seconds of silence before the agent is considered stalled. Default 600. */
  idleTimeoutSeconds?: number;
  iteration?: number;
}

export interface InvokeAgentResult {
  exitCode: number;
  completionSignal?: string;
  sessionId?: string;
  logPath: string;
  linesSeen: number;
}

/**
 * B2 — decide whether a conversation can be continued, and say so out loud.
 *
 * This never fails. A missing session degrades to `none`, exactly as the old
 * `runAgent` did internally — the difference is that the decision is now a
 * visible event in history instead of a log line nobody reads.
 */
export interface ResolveResumeSessionInput {
  workspaceId: string;
  requestedSessionId?: string;
}

export interface ResolveResumeSessionResult {
  sessionId?: string;
  /**
   * `input`     — the workflow threaded a session id and it is usable here.
   * `heartbeat` — recovered from a previous attempt's checkpoint (B4 retries).
   * `none`      — nothing to resume; the agent starts fresh.
   */
  source: 'input' | 'heartbeat' | 'none';
}

/** B3 — put the captured store back into a fresh container. */
export interface RestoreSessionInput {
  workspaceId: string;
  sessionId: string;
}

export interface RestoreSessionResult {
  /** Path inside the container. Reference only. */
  sessionFilePath: string;
}

/** B5 — take the store out before the container is destroyed. */
export interface CaptureSessionInput {
  workspaceId: string;
  expectedSessionId?: string;
}

export interface CaptureSessionResult {
  sessionId?: string;
  /** Host path the store was copied to, when there was one to copy. */
  sessionFilePath?: string;
}

/** B6 — extract the agent's tagged block from the on-disk transcript. */
export interface ExtractReportInput {
  /** Transcript written by B4. Read from disk; its contents never enter a payload. */
  logPath: string;
  tag: string;
  schemaName: SchemaName;
}

export interface ExtractReportResult {
  /** The parsed, schema-validated object. Bounded by the schema (invariant 3). */
  output: unknown;
}

/** B7 — what the agent actually committed. */
export interface CollectCommitsInput {
  workspaceId: string;
  baseRef?: string;
}

export interface CollectCommitsResult {
  commitShas: string[];
  baseRef: string;
}

/* ------------------------------------------------------------------ *
 * Publish chain (migration doc §6.3). Four events instead of one, so
 * "what did the agent do" is separable from "did the push work".
 * ------------------------------------------------------------------ */

/** C1 — the diff base and the commits on top of it. */
export interface DetectPublishBaseResult {
  baseRef: string;
  commitShas: string[];
}

/** C2 — the local-mode / GitHub branching, made explicit and queryable. */
export interface CheckRemoteResult {
  hasRemote: boolean;
  isGitHub: boolean;
}

/** C3 — push. */
export interface PushBranchResult {
  pushed: boolean;
}

/** C4 — open the PR. */
export interface OpenPullRequestInput {
  workspaceId: string;
  title: string;
  body?: string;
}

export interface OpenPullRequestResult {
  prUrl?: string;
  prNumber?: number;
}

/** What a pipeline asks for in one pass of the loop. */
export interface RunIterationInput {
  promptFile: string;
  promptArgs?: Record<string, string | number | boolean>;
  iteration: number;
  resumeSession?: string;
  idleTimeoutSeconds?: number;
  /** Extract and validate a tagged block from the agent's output (routes to B6). */
  output?: { tag: string; schemaName: SchemaName };
}

export interface IterationResult {
  exitCode: number;
  sessionId?: string;
  completionSignal?: string;
  logPath: string;
  promptBytes: number;
  /** From B6, when `output` was requested. */
  output?: unknown;
  /** From B7. */
  commitShas?: string[];
  baseRef?: string;
  /** What B2 decided. Lets a pipeline see that continuity was lost, not guess. */
  resumeSource?: 'input' | 'heartbeat' | 'none';
}

/** Checkpoint carried in Temporal heartbeat details; read back via `info.heartbeatDetails`. */
export interface AgentCheckpoint {
  sessionId?: string;
  iteration: number;
  commitCount: number;
  updatedAt: number;
  /** Lines seen so far — lets a retry report how far the dead attempt got. */
  linesSeen?: number;
}

/** Max serialized size for any activity return value. Enforcement of invariant 3. */
export const MAX_ACTIVITY_RESULT_BYTES = 64 * 1024;

/** How much command output we keep. The rest stays on disk. */
export const EXEC_TAIL_BYTES = 4 * 1024;
