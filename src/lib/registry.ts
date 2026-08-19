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
import * as podman from '#lib/runtime/podman';
import * as worktree from '#lib/runtime/worktree';
import type { SandboxHandle } from '#lib/runtime/provision';

/**
 * Provisioning is no longer one atomic step (it splits into A3/A4/A5), so
 * the registry has to represent a workspace that exists but is not yet usable.
 * Without this, the idle sweeper and D3 disagree about whether a half-built
 * workspace is garbage: the sweeper sees an entry nothing has touched and
 * collects it out from under the activity still building it.
 */
export type WorkspaceState = 'provisioning' | 'ready' | 'closing';

export interface WorkspaceEntry {
  handle: SandboxHandle;
  state: WorkspaceState;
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

/**
 * How long a workspace may sit in `provisioning` before the sweeper stops
 * protecting it. A4/A5 take seconds; an entry older than this is not being
 * built, it was ABANDONED mid-build (the provisioning activity failed and the
 * workflow moved on), and skipping it forever would leak its container until
 * worker restart.
 */
const PROVISIONING_BUDGET_MS = 15 * 60 * 1000; // 15 minutes

export function register(handle: SandboxHandle): void {
  const now = Date.now();
  workspaces.set(handle.workspaceId, {
    handle,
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

/**
 * Activity-level liveness. `lookup` advances the clock only at activity START,
 * so a four-hour agent run would otherwise read as "idle for one hour" and be
 * swept from under itself. Long-running activities call this as they
 * heartbeat: idle means no live work, not no work recently started.
 */
export function touch(workspaceId: string): void {
  const entry = workspaces.get(workspaceId);
  if (entry) entry.lastUsedAt = Date.now();
}

/** D3 — drop the entry. Closes the trace A3 opened. Idempotent. */
export function unregister(workspaceId: string): void {
  workspaces.delete(workspaceId);
}

export function size(): number {
  return workspaces.size;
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
    if (entry.handle.containerId) await podman.removeContainer(entry.handle.containerId);
    preserved = await worktree.removeWorktree(entry.handle.repoPath, entry.handle.worktreePath);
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
export function startReaper(
  idleMs = IDLE_TIMEOUT_MS,
  intervalMs = SWEEP_INTERVAL_MS,
  provisioningBudgetMs = PROVISIONING_BUDGET_MS,
): () => void {
  const timer = setInterval(() => {
    const now = Date.now();
    const cutoff = now - idleMs;
    const provisioningCutoff = now - provisioningBudgetMs;
    for (const [workspaceId, entry] of workspaces) {
      // A workspace still being built has not been "used" yet; collecting it
      // here would race the activity that is provisioning it. The protection
      // expires with the provisioning budget; past it the entry obeys the
      // ordinary idle rule, so an abandoned build cannot leak past the idle
      // timeout. (A4's own startToClose is an hour, so a 15-minute budget
      // cannot race a legitimately slow container start.)
      if (entry.state === 'provisioning' && entry.createdAt > provisioningCutoff) continue;
      if (entry.lastUsedAt < cutoff) {
        console.warn(
          `[registry] reaping idle workspace ${workspaceId} (idle ${Math.round((now - entry.lastUsedAt) / 60_000)}m)`,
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
