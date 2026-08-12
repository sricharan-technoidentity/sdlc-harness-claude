/**
 * Workflow-side helpers. Bundled into the deterministic V8 isolate.
 *
 * INVARIANT 2: nothing in this file's import graph may touch sandcastle, Node
 * built-ins, or anything non-deterministic. Types from `#lib/types` cross as
 * `import type` only, so they erase at compile time — verified by their
 * absence from the workflow bundle.
 */
import { CancellationScope, proxyActivities, log, TimeoutFailure } from '@temporalio/workflow';
import { ApplicationFailure, TimeoutType } from '@temporalio/common';
import type { Activities } from '#lib/activities';
import type {
  ExecResult,
  ProvisionWorkspaceInput,
  PublishResult,
  RunAgentInput,
  RunAgentResult,
} from '#lib/types';

/** Matches the `type` on the ApplicationFailure raised in lib/errors.ts. */
const SANDBOX_LOST = 'SandboxLostError';

/**
 * Activities pinned to one worker's queue — everything touching a live worktree.
 *
 * `scheduleToStartTimeout` is doing the important work here. If the worker
 * holding this workspace has died, its queue has no poller, and the activity
 * would sit in Scheduled indefinitely: `startToCloseTimeout` only starts
 * counting once an activity is PICKED UP. Without this timeout, losing a
 * worker is an indefinite hang instead of a fast, recoverable failure.
 */
export function pinnedActivities(taskQueue: string) {
  return proxyActivities<Activities>({
    taskQueue,
    scheduleToStartTimeout: '60 seconds',
    startToCloseTimeout: '1 hour',
    heartbeatTimeout: '2 minutes',
    retry: {
      maximumAttempts: 3,
      nonRetryableErrorTypes: [SANDBOX_LOST, 'CwdError', 'ConfigDirError', 'PromptError'],
    },
  });
}

/** Shared queue: any worker may serve these. How we find a live host. */
export const sharedActivities = proxyActivities<Activities>({
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 3 },
});

/** Activities bound to the worker holding this workspace. */
export interface PinnedWorkspace {
  workspaceId: string;
  branch: string;
  taskQueue: string;
  runAgent(input: Omit<RunAgentInput, 'workspaceId'>): Promise<RunAgentResult>;
  exec(command: string): Promise<ExecResult>;
  publish(input: { title: string; body?: string }): Promise<PublishResult>;
}

export interface WorkspaceOptions extends ProvisionWorkspaceInput {
  /** Re-provision once if the holding worker dies mid-run. Default true. */
  recoverOnSandboxLost?: boolean;
}

/**
 * Provision a workspace, run `body` against it, tear it down.
 *
 * Two things this exists to get right, both easy to get wrong by hand:
 *
 *  1. Teardown runs in a NON-CANCELLABLE scope. Workflow cancellation would
 *     otherwise skip cleanup and leak the container — cancellation propagates
 *     to every activity in scope, including the one that cleans up.
 *
 *  2. Losing the holding worker is recoverable. The agent's commits are on the
 *     branch (invariant 1), so we re-provision on the shared queue and hand
 *     `body` a fresh handle. Note this does NOT recover the agent's session:
 *     resume requires the session JSONL on the original host. Commits survive;
 *     the conversation restarts.
 */
export async function withWorkspace<T>(
  options: WorkspaceOptions,
  body: (workspace: PinnedWorkspace) => Promise<T>,
): Promise<T> {
  const { recoverOnSandboxLost = true, ...provisionInput } = options;

  let handle = await sharedActivities.provisionWorkspace(provisionInput);
  let attempted = false;

  for (;;) {
    try {
      return await runBody(handle, body);
    } catch (error) {
      const lost = isSandboxLost(error);
      if (!lost || !recoverOnSandboxLost || attempted) throw error;

      attempted = true;
      log.warn('Worker holding the workspace is gone; re-provisioning from the branch.', {
        workspaceId: handle.workspaceId,
        branch: handle.branch,
      });

      // Re-provision from the SAME branch: the commits are already there, so
      // the new worker picks up where the dead one left off.
      handle = await sharedActivities.provisionWorkspace({
        ...provisionInput,
        branch: handle.branch,
      });
    }
  }
}

async function runBody<T>(
  handle: { workspaceId: string; branch: string; taskQueue: string },
  body: (workspace: PinnedWorkspace) => Promise<T>,
): Promise<T> {
  const pinned = pinnedActivities(handle.taskQueue);

  const workspace: PinnedWorkspace = {
    workspaceId: handle.workspaceId,
    branch: handle.branch,
    taskQueue: handle.taskQueue,
    runAgent: (input) => pinned.runAgent({ ...input, workspaceId: handle.workspaceId }),
    exec: (command) => pinned.execInSandbox({ workspaceId: handle.workspaceId, command }),
    publish: (input) => pinned.publishBranch({ ...input, workspaceId: handle.workspaceId }),
  };

  try {
    return await body(workspace);
  } finally {
    // Point 1 above. Without nonCancellable, a cancelled workflow leaks the
    // container and its worktree.
    await CancellationScope.nonCancellable(async () => {
      await pinned.teardownWorkspace(handle.workspaceId);
    });
  }
}

/**
 * Did we lose the worker holding this workspace?
 *
 * Two DIFFERENT failure shapes mean this, and missing the second one makes the
 * whole recovery path dead code:
 *
 *  1. `ApplicationFailure(SandboxLostError)` — a worker answered, but its
 *     registry has no such workspace. Happens when a process restarted and
 *     reused the queue name, or the reaper collected an idle workspace.
 *
 *  2. `TimeoutFailure(SCHEDULE_TO_START)` — nobody answered at all. This is
 *     the actual worker-death case: the pinned queue has no poller, so the
 *     task is never picked up. It is NOT an ApplicationFailure, and checking
 *     only for case 1 means a killed worker hangs the workflow until
 *     startToClose instead of recovering.
 *
 * Failures arrive wrapped in `ActivityFailure`, so walk the cause chain rather
 * than inspecting only the top-level error.
 */
function isSandboxLost(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current && depth < 10; depth++) {
    if (current instanceof ApplicationFailure && current.type === SANDBOX_LOST) return true;
    if (current instanceof TimeoutFailure && current.timeoutType === TimeoutType.SCHEDULE_TO_START) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
