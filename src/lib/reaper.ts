/**
 * Cross-process orphan reaping, by container label.
 *
 * `registry.startReaper()` only sweeps workspaces in its OWN process Map. When
 * a worker is SIGKILLed (or the box loses power), that Map dies with it and the
 * container it created keeps running forever — nothing left alive knows it
 * exists. On a long-lived fleet that is a slow disk leak.
 *
 * Reaping by container age would be unsafe: on a host running two workers, the
 * younger one would kill the elder's live containers. So ownership has to be
 * recorded somewhere.
 *
 * It used to be recorded in pid-keyed JSON files under the log root, because
 * Sandcastle exposed no container id and accepted no labels. That mechanism is
 * DELETED, and with it two whole classes of defect:
 *
 *   - pid is a meaningless identity in a container (it is almost always 1), so
 *     both the queue name and the `kill(pid, 0)` liveness check were wrong
 *     wherever workers were containerised.
 *   - the ownership files were written non-atomically into the log root, so a
 *     crash mid-write left a file that parsed as "owns nothing".
 *
 * Now we create the containers, so they carry `sdlc.owner=<bootId>` and Podman's
 * own storage is the single source of truth for ownership. Liveness of that
 * owner is a separate question, and the filesystem cannot answer it — but
 * Temporal can: every container also carries `sdlc.queue=<pinned queue>`, and a
 * queue with a live poller belongs to a worker that is still running. A foreign
 * container whose owner's queue has no poller is an orphan by construction.
 */
import { bootId } from '#lib/affinity';
import { listOwned, removeContainer } from '#lib/runtime/podman';

/**
 * Owner ids seen as live. A worker publishes its own on startup and refreshes
 * nothing: the id is only meaningful while the process that minted it runs, and
 * the process holds it in memory for exactly that long.
 */
export function ownerId(): string {
  return bootId();
}

export interface ReapOrphansOptions {
  /**
   * Is the worker polling this task queue still alive? Asked once per foreign
   * container before it is touched.
   *
   * Fail-safe direction: a probe ERROR answers "alive". Leaking an orphan for
   * one boot is cheaper than reaping a live sibling's container because the
   * server was unreachable for a second.
   */
  isWorkerAlive?: (taskQueue: string) => Promise<boolean>;
}

/**
 * Startup sweep: remove containers owned by workers that are no longer running.
 *
 * Runs at STARTUP, before this worker has created anything of its own, so our
 * own containers are never candidates. Without a probe, a foreign-owned
 * container is reaped unconditionally — correct on the one-worker-per-host
 * topology, and the reason multi-worker hosts must pass `isWorkerAlive`.
 *
 * Returns the number reaped. Failures are logged, never thrown — a worker that
 * cannot reap should still start and serve traffic.
 */
export async function reapOrphans(options: ReapOrphansOptions = {}): Promise<number> {
  const mine = ownerId();

  const containers = await listOwned();
  let reaped = 0;

  for (const { id, owner, queue } of containers) {
    if (owner === mine) continue; // Ours (impossible at startup, but cheap to skip).

    if (queue && options.isWorkerAlive && (await options.isWorkerAlive(queue).catch(() => true))) {
      continue; // A live sibling's container. Not ours to reap.
    }

    try {
      await removeContainer(id);
      console.warn(`[reaper] removed orphaned container ${id.slice(0, 12)} (owner ${owner.slice(0, 8)})`);
      reaped++;
    } catch (error) {
      console.error(`[reaper] failed to remove ${id.slice(0, 12)}:`, error);
    }
  }
  return reaped;
}

