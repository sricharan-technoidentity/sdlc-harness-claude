/**
 * Dual-worker bootstrap: the TypeScript stand-in for Go's Sessions API.
 *
 * One process, two Workers:
 *   - shared queue: workflows + prepareRepo (placement-free)
 *   - unique queue: everything that touches a live worktree on this host
 *
 * Both share one activity object, so both see the same in-process registry.
 * That shared Map is the whole point — it is why the unique queue must exist.
 */
import { NativeConnection, Worker } from '@temporalio/worker';
// @temporalio/proto is CommonJS, and Node cannot statically detect
// `temporal` as a named export from it — a named ESM import typechecks and
// then throws SyntaxError at boot. The default import is module.exports.
import protos from '@temporalio/proto';
import path from 'node:path';
import { uniqueTaskQueue } from '#lib/affinity';
import { createActivities } from '#lib/activities';
import { kiro } from '#lib/runtime/agents/kiro';
import type { AgentRunner } from '#lib/runtime/agent';
import * as registry from '#lib/registry';
import { reapOrphans } from '#lib/reaper';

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
 * A cancelled agent run does not lose work: the commits are on
 * `agent/<workflowId>` (invariant 1). It costs a re-clone, a fresh container,
 * and a restarted agent conversation — plus the 60s scheduleToStartTimeout the
 * workflow must wait out before it gives up on this worker's pinned queue.
 */
export interface DrainPolicy {
  graceMs: number;
  forceMs: number;
}

/**
 * The drain policy: let a healthy run finish, cut off a wedged one.
 *
 * 600s is not an arbitrary round number — it is the same bound the runtime
 * applies to agent idleness (`AgentIdleTimeoutError`). An agent still making
 * progress finishes inside it; one that has stopped making progress was going
 * to fail at the same mark anyway. Force sits above grace with room for
 * container teardown, so the worker gives up deliberately rather than being
 * killed mid-cleanup.
 *
 * Callers deploying under systemd should revisit both numbers together with
 * TimeoutStopSec, which must exceed `forceMs` — otherwise systemd SIGKILLs the
 * process before it can abandon cleanup on its own terms, and the containers
 * become crash-orphans for the next boot's reaper.
 */
export function drainPolicy(): DrainPolicy {
  return { graceMs: 600_000, forceMs: 660_000 };
}

export interface AgentWorkerOptions {
  connection: NativeConnection;
  namespace: string;
  sharedTaskQueue: string;
  /** Absolute path to the workflows entry point. */
  workflowsPath: string;
  /** Overrides {@link drainPolicy} — tests use this to drain instantly. */
  drain?: DrainPolicy;
  /** Defaults to kiro() configured from AGENT_* env. What B4 invokes. */
  agentRunner?: AgentRunner;
  repoRoot?: string;
  logRoot?: string;
  /**
   * Concurrent activity executions per worker. Temporal's default (100) assumes
   * cheap tasks; the unit of work here is a running container, so set this to
   * what the host can actually hold. Applies to both queues.
   */
  maxConcurrentActivities?: number;
  /** Concurrent workflow task executions on the shared-queue worker. */
  maxConcurrentWorkflowTasks?: number;
}

export interface AgentWorkers {
  run(): Promise<void>;
  uniqueTaskQueue: string;
}

export async function createAgentWorkers(
  options: AgentWorkerOptions,
): Promise<AgentWorkers> {
  const uniqueQueue = uniqueTaskQueue();
  const logRoot = path.resolve(options.logRoot ?? process.env.AGENT_LOG_ROOT ?? './logs');

  // Before serving anything: collect containers left behind by workers that
  // died without cleaning up. Ownership is a container LABEL, so this is a
  // query against podman's own storage; liveness of a foreign owner is
  // established by asking Temporal whether the owner's pinned queue still has
  // a poller — the only source of truth that cannot go stale with a process.
  const { TaskQueueKind, TaskQueueType } = protos.temporal.api.enums.v1;
  const reaped = await reapOrphans({
    isWorkerAlive: async (taskQueue) => {
      const description = await options.connection.workflowService.describeTaskQueue({
        namespace: options.namespace,
        taskQueue: { name: taskQueue, kind: TaskQueueKind.TASK_QUEUE_KIND_NORMAL },
        taskQueueType: TaskQueueType.TASK_QUEUE_TYPE_ACTIVITY,
      });
      return (description.pollers?.length ?? 0) > 0;
    },
  });
  if (reaped > 0) console.log(`[worker] reaped ${reaped} orphaned container(s) from dead workers.`);

  const activities = createActivities({
    // The first-party agent. Effort and model come from the
    // environment so a fleet can be retuned without a redeploy.
    agentRunner:
      options.agentRunner ??
      kiro({
        effort: process.env.AGENT_EFFORT,
        model: process.env.AGENT_MODEL,
        // An MCP server that fails to start silently changes what the agent can
        // do. Better to fail the run and say so.
        requireMcpStartup: true,
      }),
    // REPO_ROOT is the honest name: it holds the host clones, and worktrees
    // live under `<repoRoot>/.worktrees`. WORKTREE_ROOT is read as a legacy
    // alias — it named the thing it indirectly placed, not the thing it set.
    repoRoot: path.resolve(
      options.repoRoot ?? process.env.REPO_ROOT ?? process.env.WORKTREE_ROOT ?? './worktrees',
    ),
    logRoot,

    // Secrets reach the agent HERE and only here: they land in the container's
    // environment, never in a prompt, never in an activity result, and so never
    // in a Temporal payload (invariant 3).
    image: process.env.AGENT_IMAGE ?? 'sdlc-agent:latest',
    containerEnv: {
      KIRO_API_KEY: process.env.KIRO_API_KEY,
      GH_TOKEN: process.env.GH_TOKEN,
    },
    // Rootless podman maps a bare --user through a user namespace onto a subuid
    // that owns nothing in the bind mount, so the container must run as the
    // HOST uid with --userns=keep-id. On Windows
    // there is no meaningful host uid, and the mount is unusable for git
    // anyway — runtime/podman.ts rejects that configuration explicitly.
    containerUser:
      process.getuid && process.getgid
        ? { uid: process.getuid(), gid: process.getgid() }
        : undefined,

    // No agent binary mount: the image carries the real Kiro CLI (installed by
    // docker/Containerfile.agent), authenticated by the KIRO_API_KEY injected
    // above.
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
    maxConcurrentActivityTaskExecutions: options.maxConcurrentActivities,
    maxConcurrentWorkflowTaskExecutions: options.maxConcurrentWorkflowTasks,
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
    maxConcurrentActivityTaskExecutions: options.maxConcurrentActivities,
  });

  const stopReaper = registry.startReaper();

  return {
    uniqueTaskQueue: uniqueQueue,
    async run() {
      // SIGTERM/SIGINT initiate a DRAIN, not an exit.
      //
      // Worker.shutdown() stops polling immediately and then lets in-flight
      // activities run out the grace window (drainPolicy, above). The two
      // run() promises resolve when the drain completes — or reject with
      // GracefulShutdownPeriodExpiredError past the force deadline, in which
      // case the finally below still runs. The two failure modes this
      // replaces: exiting before the SDK could honour the grace values (the
      // handler raced run()), and closing workspaces under live activities
      // (registry.closeAll() before the drain).
      //
      // What a cancelled run costs when grace expires: re-work, never the
      // work — the commits are on agent/<workflowId>, so the workflow
      // re-provisions and completes (invariant 1).
      const shutdown = (signal: string) => {
        console.log(
          `\n[worker] ${signal} — draining: no new work, in-flight activities have ` +
            `${Math.round(drain.graceMs / 1000)}s to finish (${registry.size()} workspace(s) open).`,
        );
        stopReaper();
        shared.shutdown();
        pinned.shutdown();
      };
      process.once('SIGINT', () => shutdown('SIGINT'));
      process.once('SIGTERM', () => shutdown('SIGTERM'));

      try {
        await Promise.all([shared.run(), pinned.run()]);
      } finally {
        // Only reached after the drain: containers of activities still in
        // flight were cancelled by Core first (grace expiry), so nothing live
        // is pulled from under a running agent here. What remains — stopped
        // containers, worktrees — is collected so a planned stop leaves no
        // orphans for the next boot's reaper.
        stopReaper();
        await registry.closeAll();
        await options.connection.close();
      }
    },
  };
}
