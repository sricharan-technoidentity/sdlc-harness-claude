/**
 * Worker affinity via per-process task queues.
 *
 * Go's SDK ships a Sessions API that pins a sequence of activities to one
 * worker. TypeScript has no equivalent, so we implement the same guarantee the
 * documented way: each worker process polls TWO queues —
 *
 *   shared  ("sdlc-agents")               any worker may pick this up
 *   unique  ("sandbox-<host>-<bootId>")   only THIS process polls it
 *
 * `prepareRepo` runs on the shared queue and returns its own unique queue name.
 * The workflow then addresses every follow-up activity to that queue, which is
 * what keeps them landing on the process holding the live worktree on local
 * disk.
 *
 * See: temporalio/samples-typescript/worker-specific-task-queues
 */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

/**
 * Per-BOOT identity, not per-pid (finding 14).
 *
 * The queue name must be unique to one running process, and pid is not: inside
 * a container the pid is almost always 1, so every containerised worker on the
 * fleet derived the SAME queue name and they silently stole each other's pinned
 * activities. A random id per process start has the property pid was chosen for
 * — stable for this process's lifetime, different after a restart — without
 * colliding across hosts or containers.
 *
 * Different after a restart is correct, not incidental: a restarted worker has
 * an empty registry, so it must not inherit the old queue and claim workspaces
 * it no longer holds.
 */
let cached: string | undefined;
let cachedBootId: string | undefined;

/**
 * This process's owner id. Every container it creates is labelled with it, and
 * the reaper uses it to tell its own containers from a live sibling's.
 */
export function bootId(): string {
  if (!cachedBootId) cachedBootId = randomUUID();
  return cachedBootId;
}

export function uniqueTaskQueue(): string {
  if (!cached) {
    // Task queue names allow a limited character set; hostnames can contain
    // dots and other characters that make the name awkward to read in the UI.
    const host = hostname().split('.')[0]!.replace(/[^A-Za-z0-9-]/g, '-');
    cached = `sandbox-${host}-${bootId()}`;
  }
  return cached;
}

/** Test seam — lets a test pretend to be a different worker process. */
export function __setUniqueTaskQueueForTest(value: string | undefined): void {
  cached = value;
}

/** Test seam — pins the owner id so label assertions are deterministic. */
export function __setBootIdForTest(value: string | undefined): void {
  cachedBootId = value;
}
