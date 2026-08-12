/**
 * Process-local registry of live Sandbox handles.
 *
 * This Map is the entire reason worker affinity exists. A `Sandbox` wraps a
 * running container plus a git worktree on *this* host's disk — it cannot be
 * serialized, and no other worker can act on it. So any activity touching a
 * workspace must be routed back to the process that created it.
 *
 * Nothing here is durable, and that is fine: the durable state is the git
 * branch (invariant 1). Losing this Map costs a re-provision, not the work.
 */
import type { Sandbox } from '@ai-hero/sandcastle';
import * as ownership from '#lib/reaper';

export interface WorkspaceEntry {
  sandbox: Sandbox;
  branch: string;
  /** Host repo the worktree was cut from — needed to re-provision. */
  repoPath: string;
  createdAt: number;
  lastUsedAt: number;
}

const workspaces = new Map<string, WorkspaceEntry>();

/**
 * Containers outlive their workflow if a workflow is terminated abruptly, so a
 * sweeper is not optional — without it a long-lived worker accumulates dead
 * containers until Docker runs out of disk.
 */
const IDLE_TIMEOUT_MS = 60 * 60 * 1000; // 1 hour
const SWEEP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

export function register(workspaceId: string, entry: Omit<WorkspaceEntry, 'createdAt' | 'lastUsedAt'>): void {
  const now = Date.now();
  workspaces.set(workspaceId, { ...entry, createdAt: now, lastUsedAt: now });
  // Record ownership on disk so a future worker can reap this container if
  // this process is killed before it can clean up.
  void ownership.claim(entry.sandbox.worktreePath);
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

export async function remove(workspaceId: string): Promise<{ preservedWorktreePath?: string }> {
  const entry = workspaces.get(workspaceId);
  if (!entry) return {};
  workspaces.delete(workspaceId);
  const worktreePath = entry.sandbox.worktreePath;
  try {
    // close() preserves the worktree when it has uncommitted changes, which is
    // what you want when debugging a failed run.
    return await entry.sandbox.close();
  } finally {
    await ownership.release(worktreePath);
  }
}

export function size(): number {
  return workspaces.size;
}

export function ids(): string[] {
  return [...workspaces.keys()];
}

/**
 * Start the idle sweeper. Returns a stop function; the worker calls it on
 * shutdown so the process can exit.
 */
export function startReaper(idleMs = IDLE_TIMEOUT_MS, intervalMs = SWEEP_INTERVAL_MS): () => void {
  const timer = setInterval(() => {
    const cutoff = Date.now() - idleMs;
    for (const [workspaceId, entry] of workspaces) {
      if (entry.lastUsedAt < cutoff) {
        console.warn(`[registry] reaping idle workspace ${workspaceId} (idle ${Math.round((Date.now() - entry.lastUsedAt) / 60_000)}m)`);
        void remove(workspaceId).catch((error) => {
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
    await Promise.allSettled(entries.map((id) => remove(id)));
  }
  // Drop our ownership file: a clean exit leaves nothing for a future worker
  // to reap, and a stale file would make it inspect containers pointlessly.
  await ownership.releaseAll();
}
