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
  IterationResult,
  ProvisionWorkspaceInput,
  PublishResult,
  RunIterationInput,
} from '#lib/types';

/** Matches the `type` on the ApplicationFailure raised in lib/errors.ts. */
const SANDBOX_LOST = 'SandboxLostError';
const APPROVAL_MISMATCH = 'ApprovalMismatchError';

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

/**
 * `invokeAgent` gets its own proxy group for one reason: its ceiling.
 *
 * An agent run is the only step here measured in hours rather than minutes, and
 * putting it in the shared pinned group would raise the ceiling for every
 * activity — a wedged `git push` would then hold a slot for four hours instead
 * of failing in one. Timeouts bound blast radius, so they belong as tight as
 * each step allows.
 *
 * Four hours is provisional. Tightening it needs evidence from
 * real runs about how long they actually take, and none has been captured yet.
 * The heartbeat timeout is unchanged and is what actually detects a hang.
 */
export function agentActivities(taskQueue: string) {
  return proxyActivities<Activities>({
    taskQueue,
    scheduleToStartTimeout: '60 seconds',
    startToCloseTimeout: '4 hours',
    heartbeatTimeout: '2 minutes',
    retry: {
      maximumAttempts: 3,
      nonRetryableErrorTypes: [
        SANDBOX_LOST,
        'CwdError',
        'ConfigDirError',
        'PromptError',
        // Retrying a broken MCP config, or a worker with no credentials, only
        // buys the same answer three times.
        'McpStartupError',
        'AgentAuthError',
      ],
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
  /** One pass of the loop: B1 -> B2 -> (B3)? -> B4 -> B5 -> B6? -> B7. */
  runIteration(input: RunIterationInput): Promise<IterationResult>;
  /**
   * A string runs through `sh -c`; an array runs as argv with no shell. The
   * array is the form to use whenever a value is interpolated — see `ExecInput`.
   */
  exec(command: string | string[]): Promise<ExecResult>;
  /**
   * `expectCommitShas` is the branch state a reviewer approved. Supply it from
   * any pipeline with an approval gate; publish refuses if the branch has moved.
   */
  publish(input: {
    title: string;
    body?: string;
    expectCommitShas?: string[];
  }): Promise<PublishResult>;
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

  let handle = await provisionWorkspace(provisionInput);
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
      handle = await provisionWorkspace({ ...provisionInput, branch: handle.branch });
    }
  }
}

/**
 * The granular provisioning chain: A2 on the shared queue, then A3-A5
 * pinned to whichever worker served A2.
 *
 * Four events in event history instead of one. The point is diagnostic: a run
 * that fails during provisioning now names the step — clone, worktree,
 * container, or verify — instead of reporting one opaque `provisionWorkspace`
 * failure that could be any of them.
 *
 * Recovery re-enters here, so a lost worker re-runs A3-A5 on a fresh host
 * rather than repeating an undifferentiated re-provision.
 */
async function provisionWorkspace(
  input: ProvisionWorkspaceInput,
): Promise<{ workspaceId: string; branch: string; taskQueue: string }> {
  // A2 — shared queue. Whichever worker answers owns everything after this.
  const repo = await sharedActivities.prepareRepo({ repoUrl: input.repoUrl });
  const pinned = pinnedActivities(repo.taskQueue);

  // A3 — the named branch, i.e. the durable state (invariant 1).
  const worktree = await pinned.createWorktree({
    repoPath: repo.repoPath,
    branch: input.branch,
    baseRef: input.baseRef,
  });

  // A4 — container. A5 — the explicit ready marker.
  await pinned.startContainer({ workspaceId: worktree.workspaceId });
  await pinned.verifyWorkspace({ workspaceId: worktree.workspaceId });

  return {
    workspaceId: worktree.workspaceId,
    branch: worktree.branch,
    taskQueue: repo.taskQueue,
  };
}

async function runBody<T>(
  handle: { workspaceId: string; branch: string; taskQueue: string },
  body: (workspace: PinnedWorkspace) => Promise<T>,
): Promise<T> {
  const pinned = pinnedActivities(handle.taskQueue);
  const agent = agentActivities(handle.taskQueue);

  const workspace: PinnedWorkspace = {
    workspaceId: handle.workspaceId,
    branch: handle.branch,
    taskQueue: handle.taskQueue,

    /**
     * One pass of the loop, composed workflow-side.
     *
     * B1 renders the prompt and B4 runs the agent. The result is assembled here
     * rather than returned whole by one activity, which is the point of the
     * decomposition: each step is separately visible, timed and retried, and a
     * failure names the step instead of the pass.
     *
     * B2/B3 resolve and restore the session, B5 captures it again, B6 extracts
     * the tagged report and B7 collects the commits. `output` and `commitShas`
     * stay undefined when a step has nothing to report, and pipelines read what
     * exists rather than assuming.
     */
    async runIteration(input: RunIterationInput) {
      const prompt = await pinned.renderPrompt({
        workspaceId: handle.workspaceId,
        promptFile: input.promptFile,
        // SOURCE_BRANCH is supplied by the core rather than by each pipeline.
        // Every prompt wants to tell the agent which branch it is on, the core
        // is the thing that knows, and a pipeline that forgets to pass it gets
        // no error: `substitute` leaves an unmatched placeholder standing, so
        // the agent reads the literal text `{{SOURCE_BRANCH}}`. That was true
        // of both shipped pipelines. A caller may still override it.
        promptArgs: { SOURCE_BRANCH: handle.branch, ...input.promptArgs },
        iteration: input.iteration,
      });

      // B2. Whether the conversation can be continued is now a decision in
      // history, not a log line inside the agent activity.
      const resume = await pinned.resolveResumeSession({
        workspaceId: handle.workspaceId,
        requestedSessionId: input.resumeSession,
      });

      // B3. Only when there is something to restore. A store that turns out not
      // to be here is not a failure — it means this run starts fresh, which is
      // the same outcome B2 would have produced had it known.
      let sessionId = resume.sessionId;
      if (sessionId) {
        try {
          await pinned.restoreSession({ workspaceId: handle.workspaceId, sessionId });
        } catch (error) {
          log.warn('Session restore failed; continuing with a fresh conversation.', {
            sessionId,
            error: String(error),
          });
          sessionId = undefined;
        }
      }

      const run = await agent.invokeAgent({
        workspaceId: handle.workspaceId,
        promptPath: prompt.promptPath,
        sessionId,
        idleTimeoutSeconds: input.idleTimeoutSeconds,
        iteration: input.iteration,
      });

      // B5. Take the store out before teardown destroys the container. A miss
      // costs the next attempt some context and nothing else.
      const captured = await pinned.captureSession({
        workspaceId: handle.workspaceId,
        expectedSessionId: run.sessionId,
      });

      // B6. Only when the caller asked for typed output.
      //
      // A failed extraction does NOT fail the iteration. The agent may have
      // done the work and simply not formatted its report — and the test gate,
      // not the report, is what decides whether the work was good. Losing the
      // narration is worth strictly less than discarding the commits, so this
      // degrades to no report and lets the caller's loop decide.
      let output: unknown;
      if (input.output) {
        try {
          const report = await pinned.extractReport({
            logPath: run.logPath,
            tag: input.output.tag,
            schemaName: input.output.schemaName,
          });
          output = report.output;
        } catch (error) {
          log.warn('Report extraction failed; continuing without a structured report.', {
            iteration: input.iteration,
            logPath: run.logPath,
            error: String(error),
          });
        }
      }

      // B7. What actually landed on the branch — the durable half of the run.
      const commits = await pinned.collectCommits({ workspaceId: handle.workspaceId });

      return {
        exitCode: run.exitCode,
        // Prefer the CAPTURED id: it is the one that has a store on this worker
        // and can therefore actually be resumed next pass.
        sessionId: captured.sessionId ?? run.sessionId,
        completionSignal: run.completionSignal,
        logPath: run.logPath,
        promptBytes: prompt.promptBytes,
        resumeSource: resume.source,
        output,
        commitShas: commits.commitShas,
        baseRef: commits.baseRef,
        usage: run.usage,
      };
    },

    exec: (command) => pinned.execInSandbox({ workspaceId: handle.workspaceId, command }),

    /**
     * C1 -> C4, composed. The old single `mode` falls out of C2's answer.
     *
     * Local mode is not a degraded path — it is the normal one for a repo with
     * no remote, where the commits are already in the repository the operator
     * is looking at. Nothing to push, nothing to open.
     */
    async publish(input) {
      const base = await pinned.detectPublishBase(handle.workspaceId);

      // Recovery re-invokes this whole callback, and a pipeline's approval gate
      // lives inside it. A worker lost after approval therefore re-runs the
      // agent — producing DIFFERENT commits — then passes straight through the
      // decision it already recorded and publishes work no reviewer ever saw.
      //
      // An approval is only ever valid for the commits it was shown, so the
      // branch must still hold exactly those. Terminal on purpose: the run has
      // real work on a branch and a human to ask, and silently publishing the
      // wrong thing is the failure worth preventing.
      if (input.expectCommitShas && !sameCommits(input.expectCommitShas, base.commitShas)) {
        throw ApplicationFailure.create({
          type: APPROVAL_MISMATCH,
          message:
            `The branch no longer holds the commits that were approved ` +
            `(approved ${input.expectCommitShas.length}, found ${base.commitShas.length}).`,
          nonRetryable: true,
          details: [
            {
              branch: handle.branch,
              approved: input.expectCommitShas.length,
              found: base.commitShas.length,
            },
          ],
        });
      }

      const remote = await pinned.checkRemote(handle.workspaceId);

      if (!remote.hasRemote) {
        log.info('No remote; the commits are already on the branch in the local repo.', {
          branch: handle.branch,
          commits: base.commitShas.length,
        });
        return { branch: handle.branch, mode: 'local' as const, commitShas: base.commitShas };
      }

      await pinned.pushBranch(handle.workspaceId);

      if (!remote.isGitHub) {
        log.info('Remote is not GitHub; branch pushed, PR skipped.', { branch: handle.branch });
        return { branch: handle.branch, mode: 'local' as const, commitShas: base.commitShas };
      }

      const pr = await pinned.openPullRequest({ ...input, workspaceId: handle.workspaceId });
      return {
        branch: handle.branch,
        mode: 'github' as const,
        prUrl: pr.prUrl,
        prNumber: pr.prNumber,
        commitShas: base.commitShas,
      };
    },
  };

  try {
    return await body(workspace);
  } finally {
    // Point 1 above. Without nonCancellable, a cancelled workflow leaks the
    // container and its worktree.
    //
    // D1 -> D2 -> D3 run as three separate activities so a teardown that only
    // half-ran shows WHICH third it reached. Each failure is logged and
    // swallowed: cleanup must never turn a successful run into a failed one,
    // and anything left behind is collected by the next worker's label-based
    // reaper.
    await CancellationScope.nonCancellable(async () => {
      for (const step of [
        { name: 'stopContainer', run: () => pinned.stopContainer(handle.workspaceId) },
        { name: 'removeWorktree', run: () => pinned.removeWorktree({ workspaceId: handle.workspaceId }) },
        { name: 'unregisterWorkspace', run: () => pinned.unregisterWorkspace(handle.workspaceId) },
      ]) {
        try {
          await step.run();
        } catch (error) {
          log.warn(`Teardown step ${step.name} failed; the reaper will collect what is left.`, {
            workspaceId: handle.workspaceId,
            error: String(error),
          });
        }
      }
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
/** Order is part of the identity: the approval covers a branch state, not a set. */
function sameCommits(approved: string[], found: string[]): boolean {
  return approved.length === found.length && approved.every((sha, i) => sha === found[i]);
}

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
