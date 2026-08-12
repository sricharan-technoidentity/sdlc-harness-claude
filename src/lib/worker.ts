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

export interface SandcastleWorkerOptions {
  connection: NativeConnection;
  namespace: string;
  sharedTaskQueue: string;
  /** Absolute path to the workflows entry point. */
  workflowsPath: string;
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

  const shared = await Worker.create({
    connection: options.connection,
    namespace: options.namespace,
    taskQueue: options.sharedTaskQueue,
    workflowsPath: options.workflowsPath,
    activities,
  });

  // No workflowsPath: this worker only serves pinned activities, so it needs no
  // workflow bundle. It also must not compete for workflow tasks.
  const pinned = await Worker.create({
    connection: options.connection,
    namespace: options.namespace,
    taskQueue: uniqueQueue,
    activities,
  });

  const stopReaper = registry.startReaper();

  return {
    uniqueTaskQueue: uniqueQueue,
    async run() {
      const shutdown = async (signal: string) => {
        console.log(`\n[worker] ${signal} — closing ${registry.size()} workspace(s) before exit.`);
        stopReaper();
        // Containers outlive the process unless we close them explicitly.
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
