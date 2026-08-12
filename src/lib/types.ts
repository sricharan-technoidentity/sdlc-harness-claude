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

export interface RunAgentInput {
  workspaceId: string;
  promptFile: string;
  promptArgs?: Record<string, string | number | boolean>;
  /** Resumed automatically from heartbeat details on retry; callers rarely set this. */
  resumeSession?: string;
  /** Seconds of silence before the agent is considered stalled. Default 600. */
  idleTimeoutSeconds?: number;
  /**
   * Extract and validate a tagged block from the agent's output.
   *
   * A Zod schema is a live object and cannot be serialized into a Temporal
   * payload, so the workflow names a schema rather than passing one. The
   * activity resolves it via `src/lib/schemas.ts`.
   */
  output?: { tag: string; schemaName: SchemaName };
}

/**
 * Invariant 3: references, never content.
 *
 * `logPath` points at a file on the worker's disk. The full agent transcript
 * stays there and never enters a Temporal payload.
 */
export interface RunAgentResult {
  commitShas: string[];
  sessionId?: string;
  logPath: string;
  completionSignal?: string;
  /** Present when `output` was requested. Typed at the call site via the schema. */
  output?: unknown;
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

/** Checkpoint carried in Temporal heartbeat details; read back via `info.heartbeatDetails`. */
export interface AgentCheckpoint {
  sessionId?: string;
  iteration: number;
  commitCount: number;
  updatedAt: number;
}

/** Max serialized size for any activity return value. Enforcement of invariant 3. */
export const MAX_ACTIVITY_RESULT_BYTES = 64 * 1024;

/** How much command output we keep. The rest stays on disk. */
export const EXEC_TAIL_BYTES = 4 * 1024;
