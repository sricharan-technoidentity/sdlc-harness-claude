/**
 * Error translation between Sandcastle and Temporal.
 *
 * Sandcastle errors are Effect `TaggedError`s and most are NOT exported from
 * the package (see docs/sandcastle-api-notes.md), so `instanceof` is not
 * available to us. We match on the tag/name instead and re-throw as
 * `ApplicationFailure` with an explicit `type`, which is the string Temporal's
 * `retry.nonRetryableErrorTypes` actually compares against.
 *
 * Without this translation every sandbox failure looks the same to the retry
 * policy: a bad cwd would be retried three times exactly like a flaky
 * container start.
 */
import { ApplicationFailure } from '@temporalio/common';

/** Raised when a pinned activity cannot reach the worker holding its workspace. */
export const SANDBOX_LOST = 'SandboxLostError';
/** Raised when a reviewer rejects the change. Terminal by definition. */
export const APPROVAL_REJECTED = 'ApprovalRejectedError';

/**
 * Sandcastle failures that will never succeed on retry. Retrying these burns
 * a container start and ~30s to arrive at the same answer.
 */
const NON_RETRYABLE_TAGS = new Set([
  'CwdError', // bad or missing host repo directory
  'ConfigDirError', // malformed .sandcastle config
  'InitError', // provider could not initialise at all
  'PromptError', // prompt file missing or malformed
  'ValidationError', // caller passed something structurally invalid
  'InvalidArgumentError',
  // The token cannot write to this remote. No number of retries grants it
  // access, and retrying buries the real cause — a credential scope problem —
  // under three identical 403s.
  'PushDeniedError',
]);

/**
 * Failures that are genuinely worth another attempt: transient infrastructure,
 * or an agent that stalled and may not stall again.
 */
const RETRYABLE_TAGS = new Set([
  'AgentIdleTimeoutError',
  'ContainerStartTimeoutError',
  'DockerError',
  'PodmanError',
  'WorktreeTimeoutError',
  'GitSetupTimeoutError',
  'CommitCollectionTimeoutError',
  'MergeToHostTimeoutError',
  'HookTimeoutError',
  'SyncInTimeoutError',
  'NetworkError',
  // Ours, from publishBranch. A push or PR creation can fail on a transient
  // network blip or a brief remote outage, so both are worth another attempt.
  'PushError',
  'PullRequestError',
]);

/** Best-effort tag extraction. Effect puts it on `_tag`; JS errors use `name`. */
export function errorTag(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const tagged = error as { _tag?: unknown; name?: unknown; constructor?: { name?: string } };
    if (typeof tagged._tag === 'string') return tagged._tag;
    if (typeof tagged.name === 'string' && tagged.name !== 'Error') return tagged.name;
    if (tagged.constructor?.name && tagged.constructor.name !== 'Object') {
      return tagged.constructor.name;
    }
  }
  return 'UnknownError';
}

/**
 * Re-throw a Sandcastle error as a Temporal `ApplicationFailure`.
 *
 * `details` deliberately carries only references — a session id, a branch, a
 * preserved worktree path. Never the agent's output. (Invariant 3: failure
 * payloads land in event history exactly like success payloads do.)
 */
export function toApplicationFailure(error: unknown, context: Record<string, unknown> = {}): never {
  if (error instanceof ApplicationFailure) throw error;

  const tag = errorTag(error);
  const message = error instanceof Error ? error.message : String(error);

  // Anything we have not classified is treated as retryable. A spurious retry
  // is cheaper than a pipeline that dies on a transient blip.
  const nonRetryable = NON_RETRYABLE_TAGS.has(tag);

  if (!nonRetryable && !RETRYABLE_TAGS.has(tag)) {
    // Surfaces unclassified failures in the worker log so this table can grow
    // from evidence rather than guesswork.
    console.warn(`[errors] unclassified sandcastle error "${tag}" — defaulting to retryable`);
  }

  throw ApplicationFailure.create({
    type: tag,
    message: `${tag}: ${message}`,
    nonRetryable,
    details: [sanitiseDetails({ ...context, ...extractSafeFields(error) })],
  });
}

/** Pull the reference-shaped fields Sandcastle attaches to its richer errors. */
function extractSafeFields(error: unknown): Record<string, unknown> {
  if (typeof error !== 'object' || error === null) return {};
  const source = error as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ['sessionId', 'sessionFilePath', 'branch', 'preservedWorktreePath', 'tag'] as const) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  // `commits` on StructuredOutputError is an array of {sha}; keep the shas only.
  if (Array.isArray(source.commits)) {
    out.commitShas = source.commits
      .map((c) => (typeof c === 'object' && c !== null ? (c as { sha?: string }).sha : undefined))
      .filter((sha): sha is string => typeof sha === 'string');
  }
  return out;
}

/** Last line of defence: truncate anything unexpectedly large before it ships. */
function sanitiseDetails(details: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (typeof value === 'string' && value.length > 1_000) {
      out[key] = `${value.slice(0, 1_000)}…[truncated]`;
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function sandboxLost(workspaceId: string, taskQueue: string): ApplicationFailure {
  return ApplicationFailure.create({
    type: SANDBOX_LOST,
    message:
      `Workspace ${workspaceId} is unreachable on queue ${taskQueue}. ` +
      `The worker holding it is gone; re-provision from the branch.`,
    nonRetryable: true, // Retrying on the same dead queue cannot help.
    details: [{ workspaceId, taskQueue }],
  });
}
