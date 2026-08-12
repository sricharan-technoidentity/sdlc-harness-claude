/**
 * Dual-worker bootstrap: the TypeScript stand-in for Go's Sessions API.
 *
 * One process, two Workers:
 *   - shared queue: workflows + provisionWorkspace (placement-free)
 *   - unique queue: everything that touches a live worktree on this host
 *
 * Both share one activity object, so both see the same in-process registry.
 * That shared Map is the whole point — it is why the unique queue must exist.
 */
import { NativeConnection, Worker } from '@temporalio/worker';
import { docker } from '@ai-hero/sandcastle/sandboxes/docker';
import { claudeCode, type AgentProvider, type SandboxProvider } from '@ai-hero/sandcastle';
import path from 'node:path';
import { uniqueTaskQueue } from '#lib/affinity';
import { createActivities } from '#lib/activities';
import * as registry from '#lib/registry';
import { initOwnership, reapOrphans } from '#lib/reaper';

/**
 * What SIGTERM means to a worker holding live sandboxes.
 *
 * `Worker.shutdown()` stops polling at once, so no NEW work arrives either way.
 * These two numbers govern what happens to work already in flight:
 *
 *   graceMs  how long a running activity may keep going before Core cancels it
 *            with CancelledFailure('WORKER_SHUTDOWN'). The SDK default is 0 —
 *            i.e. cancel immediately — which is almost never what you want on a
 *            host that may be holding a 20-minute agent run.
 *
 *   forceMs  hard deadline. Past this the worker throws
 *            GracefulShutdownPeriodExpiredError and abandons cleanup, so it must
 *            sit above graceMs with room for teardown.
 *
 * A cancelled runAgent does not lose work: the commits are on
 * `agent/<workflowId>` (invariant 1). It costs a re-clone, a fresh container,
 * and a restarted agent conversation — plus the 60s scheduleToStartTimeout the
 * workflow must wait out before it gives up on this worker's pinned queue.
 */
export interface DrainPolicy {
  graceMs: number;
  forceMs: number;
}

/**
 * The intended drain policy: let a healthy run finish, cut off a wedged one.
 *
 * NOT IN EFFECT TODAY. These values are passed to Worker.create() as
 * shutdownGraceTime/shutdownForceTime, and they are the right values — but the
 * SIGTERM handler in run() exits before the SDK can honour them. Fixing that is
 * open work; see docs/aws-verification.md F4 for two failed attempts and the
 * evidence from each. Kept here rather than deleted so the policy decision
 * survives, and so the fix is a change to one function instead of a rediscovery.
 *
 * 600s is not an arbitrary round number — it is the bound sandcastle already
 * applies to agent idleness (`AgentIdleTimeoutError`). An agent still making
 * progress finishes inside it; one that has stopped making progress was going
 * to fail at the same mark anyway. Force sits above grace with room for
 * container teardown, so the worker gives up deliberately rather than being
 * killed mid-cleanup.
 *
 * Callers deploying this elsewhere should revisit both numbers together with
 * systemd's TimeoutStopSec (see deploy/aws/sdlc-worker.service), which must
 * exceed `forceMs` — otherwise systemd SIGKILLs the process before it can
 * abandon cleanup on its own terms, and the containers become crash-orphans for
 * the next boot's reaper.
 */
export function drainPolicy(): DrainPolicy {
  return { graceMs: 600_000, forceMs: 660_000 };
}

export interface SandcastleWorkerOptions {
  connection: NativeConnection;
  namespace: string;
  sharedTaskQueue: string;
  /** Absolute path to the workflows entry point. */
  workflowsPath: string;
  /** Overrides {@link drainPolicy} — tests use this to drain instantly. */
  drain?: DrainPolicy;
  /** Defaults to docker() with the image from SANDCASTLE_IMAGE. */
  sandbox?: SandboxProvider;
  /** Defaults to claudeCode() with the model from AGENT_MODEL. */
  agent?: AgentProvider;
  repoRoot?: string;
  logRoot?: string;
}

export interface SandcastleWorkers {
  run(): Promise<void>;
  uniqueTaskQueue: string;
}

export async function createSandcastleWorkers(
  options: SandcastleWorkerOptions,
): Promise<SandcastleWorkers> {
  const uniqueQueue = uniqueTaskQueue();
  const logRoot = path.resolve(options.logRoot ?? process.env.AGENT_LOG_ROOT ?? './logs');

  // Before serving anything: collect containers left behind by workers that
  // died without cleaning up. Only pids that are demonstrably gone are touched,
  // so a live sibling on this host is unaffected.
  initOwnership(logRoot);
  const reaped = await reapOrphans();
  if (reaped > 0) console.log(`[worker] reaped ${reaped} orphaned container(s) from dead workers.`);

  const activities = createActivities({
    agent:
      options.agent ??
      claudeCode(process.env.AGENT_MODEL ?? 'claude-sonnet-4-6', {
        // The agent runs inside a container with no reviewer at the keyboard,
        // on a throwaway branch. Prompting for permission would just stall
        // until the idle timeout fires.
        permissionMode: 'bypassPermissions',
      }),
    sandbox:
      options.sandbox ??
      docker({
        imageName: process.env.SANDCASTLE_IMAGE ?? 'sdlc-agent:latest',
        // Secrets reach the agent here and ONLY here. They are never written
        // into prompts and never returned from activities, so they cannot
        // reach a Temporal payload.
        env: {
          ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? '',
          GH_TOKEN: process.env.GH_TOKEN ?? '',
        },
      }),
    repoRoot: path.resolve(options.repoRoot ?? process.env.WORKTREE_ROOT ?? './worktrees'),
    logRoot,
  });

  const drain = options.drain ?? drainPolicy();

  const shared = await Worker.create({
    connection: options.connection,
    namespace: options.namespace,
    taskQueue: options.sharedTaskQueue,
    workflowsPath: options.workflowsPath,
    activities,
    shutdownGraceTime: drain.graceMs,
    shutdownForceTime: drain.forceMs,
  });

  // No workflowsPath: this worker only serves pinned activities, so it needs no
  // workflow bundle. It also must not compete for workflow tasks.
  const pinned = await Worker.create({
    connection: options.connection,
    namespace: options.namespace,
    taskQueue: uniqueQueue,
    activities,
    shutdownGraceTime: drain.graceMs,
    shutdownForceTime: drain.forceMs,
  });

  const stopReaper = registry.startReaper();

  return {
    uniqueTaskQueue: uniqueQueue,
    async run() {
      // SIGTERM stops this worker PROMPTLY. It does not drain.
      //
      // Do not read the drainPolicy() values above as a promise that in-flight
      // agent runs are allowed to finish — they are not, today. Two attempts to
      // make them are recorded in docs/aws-verification.md F4; both produced a
      // worker that logged a 600-second drain and then killed the agent inside
      // one second, which is worse than not claiming to drain at all.
      //
      // What this costs: a planned stop (rolling deploy, instance refresh,
      // scale-in) discards in-flight runs. It costs re-work, never the work —
      // the commits are on agent/<workflowId>, so the workflow re-provisions and
      // completes (invariant 1, proven by the Gate 3 termination drill). The
      // bill is a fresh clone, a fresh container, a restarted agent
      // conversation, and the ~3m45s heartbeat detection before recovery starts.
      //
      // Closing workspaces explicitly is the part that does matter: containers
      // outlive this process otherwise, and a crash-orphan is only collected by
      // the next worker's startup reaper.
      const shutdown = async (signal: string) => {
        console.log(
          `\n[worker] ${signal} — stopping; closing ${registry.size()} workspace(s). ` +
            `In-flight agent runs are NOT drained (see docs/aws-verification.md F4).`,
        );
        stopReaper();
        await registry.closeAll();
        process.exit(0);
      };
      process.once('SIGINT', () => void shutdown('SIGINT'));
      process.once('SIGTERM', () => void shutdown('SIGTERM'));

      try {
        await Promise.all([shared.run(), pinned.run()]);
      } finally {
        stopReaper();
        await registry.closeAll();
      }
    },
  };
}
