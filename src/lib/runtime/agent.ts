/**
 * The agent seam.
 *
 * One interface, one implementation (Kiro). The interface exists anyway because
 * the alternative — calling the Kiro CLI directly from the activity — is how
 * the previous design ended up with a translation table for somebody else's
 * unexported error tags. A Claude adapter stays POSSIBLE here; none is ported
 * now, because porting a provider nobody calls is speculative work against a
 * moving target.
 *
 * Everything crossing this boundary is a reference or a count. The transcript
 * goes to `logPath` on the worker's disk and never into a return value
 * (invariant 3).
 */
import type { IterationUsage } from '#lib/types';

/** Raised when the agent has no usable credentials. Never retried. */
export class AgentAuthError extends Error {
  override readonly name = 'AgentAuthError';
}

/** An MCP server failed to start and the caller asked for that to be fatal. */
export class McpStartupError extends Error {
  override readonly name = 'McpStartupError';
}

export interface AgentInvocation {
  containerId: string;
  /** Prompt file path AS SEEN INSIDE the container. */
  promptPath: string;
  /** Continue an earlier conversation. Absent means a fresh one. */
  sessionId?: string;
  /** Silence budget for the run. */
  idleTimeoutMs?: number;
  /** Host-side transcript destination. The full stream lands here, never in a payload. */
  logPath: string;
  signal?: AbortSignal;
  /**
   * Called as the run produces output.
   *
   * `session` fires the moment a session id becomes known — the caller
   * heartbeats it immediately so a retry can resume even if this attempt dies
   * before returning.
   */
  onEvent?: (event: AgentEvent) => void;
}

export type AgentEvent =
  | { type: 'line'; line: string; meaningful: boolean }
  | { type: 'session'; sessionId: string }
  | { type: 'completion'; signal: string };

export interface AgentResult {
  exitCode: number;
  sessionId?: string;
  /** The completion token, when the agent emitted one. */
  completionSignal?: string;
  logPath: string;
  linesSeen: number;
  /** What the run reported spending. Absent when the agent reported nothing. */
  usage?: IterationUsage;
}

export interface AgentRunner {
  readonly name: string;

  /**
   * Prove the agent can actually run before committing to a four-hour ceiling.
   *
   * This is not defensive padding. A Kiro CLI with no
   * credentials opening an interactive login and blocking forever rather than
   * exiting non-zero, which an activity cannot distinguish from a long,
   * healthy run. Failing here, fast and non-retryably, is the only place that
   * distinction is cheap.
   */
  preflight(containerId: string): Promise<void>;

  /** Version string for the workspace ready-marker. Best effort. */
  version(containerId: string): Promise<string | undefined>;

  run(invocation: AgentInvocation): Promise<AgentResult>;
}
