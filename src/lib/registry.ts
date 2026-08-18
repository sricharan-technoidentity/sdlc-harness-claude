/**
 * Process-local registry of live workspaces.
 *
 * This Map is the entire reason worker affinity exists. A workspace is a
 * running container plus a git worktree on *this* host's disk — it cannot be
 * serialized, and no other worker can act on it. So any activity touching a
 * workspace must be routed back to the process that created it.
 *
 * Nothing here is durable, and that is fine: the durable state is the git
 * branch (invariant 1). Losing this Map costs a re-provision, not the work.
 */
import type { Sandbox } from '@ai-hero/sandcastle';
import * as podman from '#lib/runtime/podman';
import * as worktree from '#lib/runtime/worktree';
import type { SandboxHandle } from '#lib/runtime/provision';

/**
 * Provisioning is no longer one atomic step (§6.1 splits it into A3/A4/A5), so
 * the registry has to represent a workspace that exists but is not yet usable.
 * Without this, the idle sweeper and D3 disagree about whether a half-built
 * workspace is garbage: the sweeper sees an entry nothing has touched and
 * collects it out from under the activity still building it.
 */
export type WorkspaceState = 'provisioning' | 'ready' | 'closing';

export interface WorkspaceEntry {
  handle: SandboxHandle;
  state: WorkspaceState;
  /**
   * Sandcastle sandbox for the agent path, which is NOT migrated yet.
   * Phase 2 removes this field along with the dependency (migration doc §12).
   */
  legacySandbox?: Sandbox;
  createdAt: number;
  lastUsedAt: number;
}

const workspaces = new Map<string, WorkspaceEntry>();

/**
 * Containers outlive their workflow if a workflow is terminated abruptly, so a
 * sweeper is not optional — without it a long-lived worker accumulates dead
 * containers until the host runs out of disk.
 */
const IDLE_TIMEOUT_MS = 60 * 60 * 1000; // 1 hour
const SWEEP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

export function register(handle: SandboxHandle, legacySandbox?: Sandbox): void {
  const now = Date.now();
  workspaces.set(handle.workspaceId, {
    handle,
    legacySandbox,
    state: 'provisioning',
    createdAt: now,
    lastUsedAt: now,
  });
}

export function setState(workspaceId: string, state: WorkspaceState): void {
  const entry = workspaces.get(workspaceId);
  if (entry) {
    entry.state = state;
    entry.lastUsedAt = Date.now();
  }
}

/** Returns undefined when this process does not hold the workspace. */
export function lookup(workspaceId: string): WorkspaceEntry | undefined {
  const entry = workspaces.get(workspaceId);
  if (entry) entry.lastUsedAt = Date.now();
  return entry;
}

export function has(workspaceId: string): boolean {
  return workspaces.has(workspaceId);
}

/** D3 — drop the entry. Closes the trace A3 opened. Idempotent. */
export function unregister(workspaceId: string): void {
  workspaces.delete(workspaceId);
}

export function size(): number {
  return workspaces.size;
}

export function ids(): string[] {
  return [...workspaces.keys()];
}

/**
 * Full teardown for one workspace: container, then worktree, then the entry.
 *
 * Used by the sweeper and by shutdown. The activity path deliberately does NOT
 * call this — it runs D1/D2/D3 separately so each lands as its own event.
 * Never throws: cleanup failure must not become a workflow failure.
 */
export async function teardown(workspaceId: string): Promise<{ preservedWorktreePath?: string }> {
  const entry = workspaces.get(workspaceId);
  if (!entry) return {};
  entry.state = 'closing';

  let preserved: { preservedWorktreePath?: string } = {};
  try {
    if (entry.legacySandbox) {
      preserved = await entry.legacySandbox.close();
    } else {
      if (entry.handle.containerId) await podman.removeContainer(entry.handle.containerId);
      preserved = await worktree.removeWorktree(entry.handle.repoPath, entry.handle.worktreePath);
    }
  } catch (error) {
    console.error(`[registry] teardown of ${workspaceId} failed:`, error);
  } finally {
    workspaces.delete(workspaceId);
  }
  return preserved;
}

/**
 * Start the idle sweeper. Returns a stop function; the worker calls it on
 * shutdown so the process can exit.
 */
export function startReaper(idleMs = IDLE_TIMEOUT_MS, intervalMs = SWEEP_INTERVAL_MS): () => void {
  const timer = setInterval(() => {
    const cutoff = Date.now() - idleMs;
    for (const [workspaceId, entry] of workspaces) {
      // A workspace still being built has not been "used" yet; collecting it
      // here would race the activity that is provisioning it.
      if (entry.state === 'provisioning') continue;
      if (entry.lastUsedAt < cutoff) {
        console.warn(
          `[registry] reaping idle workspace ${workspaceId} (idle ${Math.round((Date.now() - entry.lastUsedAt) / 60_000)}m)`,
        );
        void teardown(workspaceId).catch((error) => {
          console.error(`[registry] failed to reap ${workspaceId}:`, error);
        });
      }
    }
  }, intervalMs);

  // Do not hold the event loop open just to sweep.
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Tear down everything. Called on SIGINT/SIGTERM so Ctrl-C leaves no containers. */
export async function closeAll(): Promise<void> {
  const entries = [...workspaces.keys()];
  if (entries.length > 0) {
    console.log(`[registry] closing ${entries.length} workspace(s)…`);
    await Promise.allSettled(entries.map((id) => teardown(id)));
  }
}
