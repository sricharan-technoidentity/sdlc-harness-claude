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
 * DELETED, and with it three findings:
 *
 *   14/15 — pid is a meaningless identity in a container (it is almost always
 *           1), so both the queue name and the `kill(pid, 0)` liveness check
 *           were wrong wherever workers were containerised.
 *   16    — the ownership files were written non-atomically into the log root,
 *           so a crash mid-write left a file that parsed as "owns nothing".
 *
 * Now we create the containers, so they carry `sdlc.owner=<bootId>` and Podman's
 * own storage is the single source of truth. There is no second copy to go
 * stale. A worker reaps containers whose owner id is not its own AND is not any
 * live worker's — established by asking the containers, not the filesystem.
 */
import { bootId } from '#lib/affinity';
import { listByOwner, removeContainer, containerBin } from '#lib/runtime/podman';
import { execStream } from '#lib/runtime/exec';

/**
 * Owner ids seen as live. A worker publishes its own on startup and refreshes
 * nothing: the id is only meaningful while the process that minted it runs, and
 * the process holds it in memory for exactly that long.
 */
export function ownerId(): string {
  return bootId();
}

interface LabelledContainer {
  id: string;
  owner: string;
}

/** Every sdlc container on this host, with its owner label. */
async function allSdlcContainers(): Promise<LabelledContainer[]> {
  const result = await execStream(
    containerBin(),
    ['ps', '-a', '--filter', 'label=sdlc.owner', '--format', '{{.ID}}\t{{.Labels}}'],
    { idleTimeoutMs: 60_000, tailBytes: 64 * 1024 },
  );
  if (result.exitCode !== 0) {
    console.warn('[reaper] could not list containers:', result.tail.trim());
    return [];
  }

  const out: LabelledContainer[] = [];
  for (const line of result.tail.split('\n')) {
    const [id, labels = ''] = line.trim().split('\t');
    if (!id || !/^[0-9a-f]{12,64}$/.test(id)) continue;
    const owner = labels
      .split(',')
      .map((pair) => pair.split('='))
      .find(([key]) => key?.trim() === 'sdlc.owner')?.[1]
      ?.trim();
    if (owner) out.push({ id, owner });
  }
  return out;
}

/**
 * Startup sweep: remove containers owned by workers that are no longer running.
 *
 * `liveOwners` is how a host with two workers stays safe. A caller that cannot
 * enumerate its siblings should pass nothing, in which case only containers
 * whose owner differs from ours are candidates — which is correct on the
 * one-worker-per-host topology this fleet actually runs, and is why the sweep
 * happens at STARTUP, before this worker has created anything of its own.
 *
 * Returns the number reaped. Failures are logged, never thrown — a worker that
 * cannot reap should still start and serve traffic.
 */
export async function reapOrphans(liveOwners: string[] = []): Promise<number> {
  const mine = ownerId();
  const live = new Set([mine, ...liveOwners]);

  const containers = await allSdlcContainers();
  let reaped = 0;

  for (const { id, owner } of containers) {
    if (live.has(owner)) continue; // Ours, or a live sibling's.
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

/** Remove every container this process owns. Called on shutdown. */
export async function removeOwnContainers(): Promise<number> {
  let removed = 0;
  for (const { id } of await listByOwner(ownerId())) {
    try {
      await removeContainer(id);
      removed++;
    } catch (error) {
      console.error(`[reaper] failed to remove own container ${id.slice(0, 12)}:`, error);
    }
  }
  return removed;
}
