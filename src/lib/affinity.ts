/**
 * Worker affinity via per-process task queues.
 *
 * Go's SDK ships a Sessions API that pins a sequence of activities to one
 * worker. TypeScript has no equivalent, so we implement the same guarantee the
 * documented way: each worker process polls TWO queues —
 *
 *   shared  ("sdlc-agents")            any worker may pick this up
 *   unique  ("sandbox-<host>-<pid>")   only THIS process polls it
 *
 * `provisionWorkspace` runs on the shared queue and returns its own unique
 * queue name. The workflow then addresses every follow-up activity to that
 * queue, which is what keeps them landing on the process holding the live
 * Sandbox handle and the worktree on local disk.
 *
 * See: temporalio/samples-typescript/worker-specific-task-queues
 */
import { hostname } from 'node:os';

/**
 * Stable for the lifetime of the process, and different after a restart — which
 * is the correct behaviour. A restarted worker has an empty registry, so it
 * must not inherit the old queue and claim workspaces it no longer holds.
 */
let cached: string | undefined;

export function uniqueTaskQueue(): string {
  if (!cached) {
    // Task queue names allow a limited character set; hostnames can contain
    // dots and other characters that make the name awkward to read in the UI.
    const host = hostname().split('.')[0]!.replace(/[^A-Za-z0-9-]/g, '-');
    cached = `sandbox-${host}-${process.pid}`;
  }
  return cached;
}

/** Test seam — lets a test pretend to be a different worker process. */
export function __setUniqueTaskQueueForTest(value: string | undefined): void {
  cached = value;
}
