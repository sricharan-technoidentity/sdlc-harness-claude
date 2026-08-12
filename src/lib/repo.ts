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

  assertNoEmbeddedCredentials(repoUrl);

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
    //
    // Credentials must be supplied here exactly as they are for the clone.
    // `origin` deliberately holds the CLEAN url (see below), so a bare
    // `git fetch` has nothing to authenticate with: against a private repo it
    // fails with "could not read Username for 'https://github.com'". A
    // developer machine hides this behind a credential helper in the user's
    // keychain; a worker has none, so only the SECOND run against a given repo
    // on a given worker fails -- the first one takes the clone path.
    //
    // The refspec is not optional. `git fetch <url>` writes FETCH_HEAD only,
    // and it is refs/remotes/origin/* that a new branch gets cut from.
    await exec(
      'git',
      [
        '-C', target,
        'fetch', '--prune', '--quiet',
        authenticated(repoUrl),
        '+refs/heads/*:refs/remotes/origin/*',
      ],
      { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
    );
    return target;
  }

  onProgress?.('cloning');
  await exec('git', ['clone', '--quiet', authenticated(repoUrl), target], {
    // Fail fast rather than hanging on a credential prompt: a worker has no
    // terminal, so an interactive prompt would block until the activity times out.
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });

  // Store the CLEAN url as the remote. `git clone` would otherwise persist the
  // credentialed one in .git/config, where it ends up bind-mounted into every
  // container and readable by the agent.
  await exec('git', ['-C', target, 'remote', 'set-url', 'origin', repoUrl]);
  return target;
}

/**
 * Credentials must never appear in a repo URL, because the URL is a workflow
 * INPUT — and inputs are serialized into event history exactly like results.
 *
 * This is a real leak that happened: passing
 * `https://x-access-token:<pat>@github.com/...` to make cloning work put a
 * GitHub PAT into Temporal Cloud. The output-side guards (`assertPayloadSize`,
 * the `prose()` schema) never see inputs, so nothing else catches this.
 */
function assertNoEmbeddedCredentials(repoUrl: string): void {
  // Matches user:pass@host in an http(s) URL. SSH `git@github.com:` is fine —
  // that is a username, not a secret.
  if (/^https?:\/\/[^/@]*:[^/@]*@/.test(repoUrl)) {
    throw Object.assign(
      new Error(
        'repoUrl must not contain embedded credentials — it is stored in Temporal event history. ' +
          'Pass the clean URL (https://github.com/org/repo.git); the worker supplies GH_TOKEN at clone time.',
      ),
      { name: 'ConfigDirError' }, // non-retryable: retrying cannot fix a bad input
    );
  }
}

/**
 * Add credentials for the clone only, from the worker's own environment. The
 * token lives in the worker process and the container env — never in a payload.
 */
function authenticated(repoUrl: string): string {
  const token = process.env.GH_TOKEN?.trim();
  if (!token || !/^https:\/\/github\.com\//.test(repoUrl)) return repoUrl;
  return repoUrl.replace('https://github.com/', `https://x-access-token:${token}@github.com/`);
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
