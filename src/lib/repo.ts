/**
 * Host clone management.
 *
 * Sandcastle's `createSandbox()` takes a local repo directory, not a URL — it
 * cuts a git worktree under `<cwd>/.sandcastle/worktrees/`. So obtaining the
 * repo is our job.
 *
 * One clone per repo URL per worker, reused across workflows. Cloning is the
 * slowest step in provisioning, and re-cloning per run would dominate wall
 * clock for anything larger than a toy repo.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

const exec = promisify(execFile);

/** Stable per-URL directory name, so repeat runs reuse one clone. */
export function repoDirName(repoUrl: string): string {
  const slug = repoUrl.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(-40);
  const hash = createHash('sha256').update(repoUrl).digest('hex').slice(0, 8);
  return `${slug}-${hash}`;
}

export interface EnsureRepoOptions {
  repoUrl: string;
  repoRoot: string;
  /** Called between git steps so a slow clone keeps the activity heartbeating. */
  onProgress?: (stage: string) => void;
}

/**
 * Returns a path to a local clone, cloning on first use and fetching after.
 *
 * Accepts a local path as well as a URL, which is what makes the demo runnable
 * against a throwaway repo with no network or GitHub account.
 */
export async function ensureRepo(options: EnsureRepoOptions): Promise<string> {
  const { repoUrl, repoRoot, onProgress } = options;

  // A local path is already a repo — use it in place. Cloning it would detach
  // the demo from the repo the user is actually looking at.
  if (repoUrl.startsWith('/') || repoUrl.startsWith('.')) {
    const resolved = path.resolve(repoUrl);
    await assertGitRepo(resolved);
    return resolved;
  }

  await mkdir(repoRoot, { recursive: true });
  const target = path.join(repoRoot, repoDirName(repoUrl));

  if (await exists(path.join(target, '.git'))) {
    onProgress?.('fetching');
    // Refresh so a new branch is cut from current upstream, but never touch
    // the working tree: sandcastle's worktrees hang off this checkout.
    await exec('git', ['-C', target, 'fetch', '--all', '--prune', '--quiet']);
    return target;
  }

  onProgress?.('cloning');
  await exec('git', ['clone', '--quiet', repoUrl, target], {
    // Fail fast rather than hanging on a credential prompt: a worker has no
    // terminal, so an interactive prompt would block until the activity times out.
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return target;
}

async function assertGitRepo(dir: string): Promise<void> {
  if (!(await exists(path.join(dir, '.git')))) {
    throw Object.assign(new Error(`${dir} is not a git repository`), { name: 'CwdError' });
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}
