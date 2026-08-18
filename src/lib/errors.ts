/**
 * Error classification for Temporal's retry policy.
 *
 * These are OUR error classes now. The previous version of this file matched on
 * the string tags of ~25 unexported Effect `TaggedError`s from Sandcastle,
 * because `instanceof` was not available across that boundary — a translation
 * table that existed purely to cope with somebody else's internals. Owning the
 * runtime removes the reason for it; what remains is a deliberate decision about
 * which failures are worth another attempt.
 *
 * Matching is still on `name` rather than `instanceof`, and that is intentional:
 * `type` on an `ApplicationFailure` is a STRING, and it is the string that
 * Temporal's `retry.nonRetryableErrorTypes` compares against. Keeping the class
 * name and the wire value identical means the workflow-side lists and these sets
 * cannot drift apart silently.
 *
 * §13 rule 4: retryable versus non-retryable is a decision, not a default. Every
 * class in §8.6 appears in exactly one set below, and anything unclassified logs
 * a warning so the table grows from evidence rather than guesswork.
 */
import { ApplicationFailure } from '@temporalio/common';

/** Raised when a pinned activity cannot reach the worker holding its workspace. */
export const SANDBOX_LOST = 'SandboxLostError';
/** Raised when a reviewer rejects the change. Terminal by definition. */
export const APPROVAL_REJECTED = 'ApprovalRejectedError';

/**
 * Failures that will never succeed on retry. Each costs a container start and
 * ~30s to arrive at the same answer, three times.
 */
const NON_RETRYABLE_TAGS = new Set([
  // A misconfigured worker should fail loudly on the first attempt. Covers a bad
  // host repo directory AND an unusable worktree mount (a Windows/drvfs path, or
  // a rootless uid that owns nothing in the bind mount).
  'CwdError',
  // The prompt template is missing or malformed. It will not appear.
  'PromptError',
  // A missing image is a deployment mistake; three attempts pull the same nothing.
  'ImageNotFoundError',
  // Retrying a broken MCP configuration cannot fix the configuration.
  'McpStartupError',
  // No credentials, or an interactive login the worker cannot complete. Phase 0
  // measured this as a HANG rather than an error, which is why it is caught by a
  // pre-flight and must never be retried into a second four-hour timeout.
  'AgentAuthError',
  // The captured session is not on this worker. Asking again does not move it;
  // the caller degrades to a fresh conversation instead.
  'SessionNotFoundError',
  // The token cannot write to this remote. No number of retries grants access,
  // and retrying buries the real cause — a credential scope problem — under
  // three identical 403s.
  'PushDeniedError',
  // Structural problems with what a caller passed.
  'ValidationError',
  'InvalidArgumentError',
  'ConfigDirError',
  // Retried once by the WORKFLOW's attempt loop, never by Temporal: re-reading
  // the same transcript yields the same failure, whereas the next iteration
  // feeds the failure back into the prompt and is a genuinely different input.
  'StructuredOutputError',
  // A pinned activity whose worker is gone. Retrying the same dead queue cannot help.
  SANDBOX_LOST,
  APPROVAL_REJECTED,
]);

/**
 * Failures genuinely worth another attempt: transient infrastructure, or an
 * agent that stalled and may not stall again.
 */
const RETRYABLE_TAGS = new Set([
  // The agent went quiet. It may not next time.
  'AgentIdleTimeoutError',
  // Container start is the flakiest step in the chain.
  'ContainerStartTimeoutError',
  // Usually a transient index.lock from a concurrent git process on the clone.
  'WorktreeError',
  // Generic subprocess failure from runtime/exec.ts.
  'ExecError',
  'NetworkError',
  // A push or PR creation can fail on a network blip or a brief remote outage.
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
    console.warn(`[errors] unclassified error "${tag}" — defaulting to retryable`);
  }

  throw ApplicationFailure.create({
    type: tag,
    // Finding 21: `message` lands in event history exactly like `details`, but
    // nothing guarded it and the audit script never scanned it. A failed clone
    // or fetch puts the credentialed remote URL straight into this string.
    message: redact(`${tag}: ${message}`),
    nonRetryable,
    details: [sanitiseDetails({ ...context, ...extractSafeFields(error) })],
  });
}

/**
 * Strip credentials from anything bound for event history.
 *
 * Ordered from most to least structural. The URL form is the one that actually
 * leaked; the bare-token patterns are a backstop for tokens that reach a
 * message some other way (a git error quoting a header, an env dump in a
 * stack trace).
 */
export function redact(text: string): string {
  return text
    // https://user:token@host -> https://***:***@host
    .replace(/(\w+:\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1***:***@')
    // Provider token shapes, whatever they are embedded in.
    .replace(/\bghp_[A-Za-z0-9]{16,}/g, 'ghp_***')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_***')
    .replace(/\bsk-ant-[A-Za-z0-9-_]{16,}/g, 'sk-ant-***')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/g, 'eyJ***');
}

/** Pull the reference-shaped fields our richer errors attach. */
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
    if (typeof value === 'string') {
      const safe = redact(value);
      out[key] = safe.length > 1_000 ? `${safe.slice(0, 1_000)}…[truncated]` : safe;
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
