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
import { access, mkdir, rm } from 'node:fs/promises';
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
  assertAllowedScheme(repoUrl);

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
    // A clone killed mid-write (SIGKILL on heartbeat timeout) can leave a
    // directory that has `.git` but no usable repository. Accepting it as a
    // cache hit diverts every later run to the fetch path against a broken
    // repo — verify, and re-clone over a partial.
    if (!(await isUsableClone(target))) {
      await rm(target, { recursive: true, force: true });
    } else {
      onProgress?.('fetching');
      // Refresh so a new branch is cut from current upstream, but never touch
      // the working tree: worktrees hang off this checkout.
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
          ...credentialHelper(repoUrl),
          '-C', target,
          'fetch', '--prune', '--quiet',
          '--', repoUrl,
          '+refs/heads/*:refs/remotes/origin/*',
        ],
        { env: gitEnv() },
      );
      return target;
    }
  }

  onProgress?.('cloning');
  await exec('git', [...credentialHelper(repoUrl), 'clone', '--quiet', '--', repoUrl, target], {
    env: gitEnv(),
  });

  // The remote is already the CLEAN url — the token never went into it — so
  // there is nothing to scrub afterwards. Previously a credentialed url was
  // spliced in and then unset, which left a window where .git/config held the
  // token and any failure in between reported it.
  return target;
}

/**
 * Authenticate through a credential helper, not by splicing the token into the
 * URL.
 *
 * The URL is the problem. `git clone https://x-access-token:<pat>@github.com/…`
 * puts the token into argv, into `.git/config`, and — the part that actually
 * leaked — into git's own error messages, which `toApplicationFailure` copies
 * into `ApplicationFailure.message` and ships to event history.
 *
 * A helper keeps the secret in the worker process's environment and hands it to
 * git over a pipe at the moment it is needed. `-c` applies it to this
 * invocation only, so nothing is persisted to any config file.
 */
function credentialHelper(repoUrl: string): string[] {
  const token = process.env.GH_TOKEN?.trim();
  if (!token || !/^https:\/\//.test(repoUrl)) return [];

  // Reads GH_TOKEN from the environment git inherits; the value is never an
  // argument, so it cannot appear in a process listing or an error message.
  return [
    '-c',
    'credential.helper=!f() { test "$1" = get && echo username=x-access-token && echo "password=$GH_TOKEN"; }; f',
  ];
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // Fail fast rather than hanging on a credential prompt: a worker has no
    // terminal, so an interactive prompt would block until the activity times out.
    GIT_TERMINAL_PROMPT: '0',
  };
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
 * Only the schemes this project actually uses.
 *
 * git speaks more transports than anyone intends to expose. `ext::` runs an
 * arbitrary command; `file://` and local paths reach the worker's own disk. The
 * repo URL is a workflow INPUT — whoever can start a workflow chooses it — so
 * the set of transports it can reach should be the small deliberate one, not
 * everything git happens to support.
 *
 * Local paths stay permitted because the demo and both drills run against a
 * throwaway repo on disk; that is a development affordance, and a deployment
 * that does not want it should reject relative paths at the pipeline edge.
 * `file://` is permitted for the same reason and no other: it is the same
 * capability as a local path spelled differently, so blocking one while allowing
 * the other would be theatre rather than a boundary.
 *
 * What this actually excludes: `ext::` (runs an arbitrary command), `ssh://` and
 * `git://` (reach other hosts), and plain `http://` (credentials in clear text).
 */
function assertAllowedScheme(repoUrl: string): void {
  const isLocalPath = repoUrl.startsWith('/') || repoUrl.startsWith('.');
  if (isLocalPath || /^(https|file):\/\//.test(repoUrl)) return;

  throw Object.assign(
    new Error(
      `repoUrl scheme is not allowed: "${repoUrl.slice(0, 60)}". ` +
        `Permitted are https://, file://, and local filesystem paths. What this excludes: ` +
        `ext:: (runs an arbitrary command), ssh:// and git:// (reach other hosts), and plain ` +
        `http:// (credentials in clear text). repoUrl is a workflow input.`,
    ),
    { name: 'CwdError' }, // non-retryable: a bad input will not become good
  );
}

async function assertGitRepo(dir: string): Promise<void> {
  if (!(await exists(path.join(dir, '.git')))) {
    throw Object.assign(new Error(`${dir} is not a git repository`), { name: 'CwdError' });
  }
}

/**
 * `.git` existing is not proof a clone completed — the directory is created
 * early and a killed clone leaves it half-written. Resolving HEAD is the
 * cheapest question only a whole repository can answer.
 */
async function isUsableClone(dir: string): Promise<boolean> {
  try {
    await exec('git', ['-C', dir, 'rev-parse', '--verify', '--quiet', 'HEAD'], { env: gitEnv() });
    return true;
  } catch {
    return false;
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
