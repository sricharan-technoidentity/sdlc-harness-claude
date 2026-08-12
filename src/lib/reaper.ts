/**
 * Cross-process orphan reaping.
 *
 * `registry.startReaper()` only sweeps workspaces in its OWN process Map. When
 * a worker is SIGKILLed (or the box loses power), that Map dies with it and the
 * container it created keeps running forever — nothing left alive knows it
 * exists. On a long-lived fleet that is a slow disk leak.
 *
 * Reaping by container age would be unsafe: on a host running two workers, the
 * younger one would kill the elder's live containers. So ownership is recorded
 * on disk keyed by pid. A worker reaps only containers whose owning process is
 * demonstrably gone.
 *
 * Containers are matched by their `/home/agent/workspace` bind-mount source,
 * which equals `sandbox.worktreePath` — sandcastle exposes no container id and
 * accepts no labels (verified in 0.12.0).
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const exec = promisify(execFile);

interface OwnershipFile {
  pid: number;
  startedAt: number;
  worktreePaths: string[];
}

let stateDir = '';
let owned = new Set<string>();

export function initOwnership(logRoot: string): string {
  stateDir = path.join(logRoot, '.workers');
  return stateDir;
}

/** Record that this process holds a worktree. Best-effort: never blocks work. */
export async function claim(worktreePath: string): Promise<void> {
  owned.add(worktreePath);
  await persist();
}

export async function release(worktreePath: string): Promise<void> {
  owned.delete(worktreePath);
  await persist();
}

export async function releaseAll(): Promise<void> {
  owned = new Set();
  try {
    await rm(ownershipPath(process.pid), { force: true });
  } catch {
    /* shutting down anyway */
  }
}

async function persist(): Promise<void> {
  if (!stateDir) return;
  try {
    await mkdir(stateDir, { recursive: true });
    const payload: OwnershipFile = {
      pid: process.pid,
      startedAt: Date.now(),
      worktreePaths: [...owned],
    };
    await writeFile(ownershipPath(process.pid), JSON.stringify(payload), 'utf8');
  } catch (error) {
    console.warn('[reaper] could not persist ownership:', error);
  }
}

function ownershipPath(pid: number): string {
  return path.join(stateDir, `${pid}.json`);
}

/**
 * Startup sweep: remove containers owned by dead workers.
 *
 * Returns the number reaped. Failures are logged, never thrown — a worker that
 * cannot reap should still start and serve traffic.
 */
export async function reapOrphans(): Promise<number> {
  if (!stateDir) return 0;

  let files: string[];
  try {
    files = (await readdir(stateDir)).filter((f) => f.endsWith('.json'));
  } catch {
    return 0; // No state dir yet: nothing has ever run here.
  }

  const abandoned: string[] = [];
  for (const file of files) {
    const pid = Number(path.basename(file, '.json'));
    if (!Number.isFinite(pid) || pid === process.pid) continue;
    if (isAlive(pid)) continue; // A live sibling — leave its containers alone.

    try {
      const parsed = JSON.parse(await readFile(path.join(stateDir, file), 'utf8')) as OwnershipFile;
      abandoned.push(...parsed.worktreePaths);
    } catch {
      /* unreadable state file — drop it below */
    }
    await rm(path.join(stateDir, file), { force: true });
  }

  if (abandoned.length === 0) return 0;

  const containers = await sandcastleContainers();
  let reaped = 0;
  for (const { id, worktreePath } of containers) {
    if (!worktreePath || !abandoned.includes(worktreePath)) continue;
    try {
      await exec('docker', ['rm', '-f', id]);
      console.warn(`[reaper] removed orphaned container ${id.slice(0, 12)} (${worktreePath})`);
      reaped++;
    } catch (error) {
      console.error(`[reaper] failed to remove ${id.slice(0, 12)}:`, error);
    }
  }
  return reaped;
}

/** True if the pid exists. Signal 0 tests for existence without delivering one. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists but belongs to another user — still alive.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** All sandcastle containers on this host, with the worktree each has mounted. */
async function sandcastleContainers(): Promise<{ id: string; worktreePath?: string }[]> {
  try {
    const { stdout } = await exec('docker', [
      'ps', '-a', '--filter', 'name=sandcastle-', '--format', '{{.ID}}',
    ]);
    const ids = stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    if (ids.length === 0) return [];

    const { stdout: inspected } = await exec('docker', [
      'inspect', ...ids,
      '--format', '{{.ID}}\t{{range .Mounts}}{{if eq .Destination "/home/agent/workspace"}}{{.Source}}{{end}}{{end}}',
    ]);

    return inspected
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [id, worktreePath] = line.split('\t');
        return { id: id!, worktreePath: worktreePath || undefined };
      });
  } catch (error) {
    console.warn('[reaper] could not list containers:', error);
    return [];
  }
}
