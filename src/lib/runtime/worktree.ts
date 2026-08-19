/**
 * Git worktrees — the workspace half of a sandbox.
 *
 * Invariant 1 lives here: the branch is the durable state and the worktree is
 * a cache in front of it. Every worktree is cut on a NAMED branch; there is no
 * code path that writes agent work anywhere else. Sandcastle's `head` and
 * `merge-to-head` strategies are not ported and must not be — both write to the
 * host repo's active branch, which is racy the moment two runs share a clone.
 */
import { access, rm } from 'node:fs/promises';
import path from 'node:path';
import { execChecked, execStream } from '#lib/runtime/exec';

export class WorktreeError extends Error {
  override readonly name = 'WorktreeError';
}

export interface CreateWorktreeOptions {
  /** Host clone the worktree is cut from. */
  repoPath: string;
  /** Where worktrees for this clone live. */
  worktreeRoot: string;
  workspaceId: string;
  branch: string;
  /** Commit-ish to branch from. Defaults to the clone's default branch. */
  baseRef?: string;
}

export interface WorktreeInfo {
  worktreePath: string;
  branch: string;
  baseRef: string;
  /** True when an existing worktree for this branch was reused (recovery path). */
  adopted?: boolean;
}

const GIT_TIMEOUT_MS = 300_000;

async function git(repoPath: string, args: string[], errorName = 'WorktreeError') {
  return execChecked('git', ['-C', repoPath, ...args], {
    idleTimeoutMs: GIT_TIMEOUT_MS,
    errorName,
    env: { GIT_TERMINAL_PROMPT: '0' },
  });
}

/**
 * What to branch from when the caller did not say.
 *
 * `origin/HEAD` is right when there is a remote, but a local demo repo has
 * none — so fall back to whichever default branch actually exists. Guessing
 * wrong here does not fail loudly, it silently branches from the wrong point,
 * which is why the candidates are ordered rather than assumed.
 *
 * The final fallback resolves to a SHA, deliberately. The branch name `HEAD`
 * would resolve in the WORKTREE at collect time — to the agent branch's own
 * tip — and `git log HEAD..HEAD` reports zero commits for a run that did real
 * work. A sha names the same commit in every checkout, which is what "the
 * point we branched from" means.
 */
export async function detectBaseRef(repoPath: string): Promise<string> {
  for (const ref of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) {
    const { exitCode } = await execStream('git', ['-C', repoPath, 'rev-parse', '--verify', '--quiet', ref], {
      idleTimeoutMs: 60_000,
    });
    if (exitCode === 0) return ref;
  }

  // No recognisable default branch (e.g. the repo's default is `trunk`).
  const head = await execStream('git', ['-C', repoPath, 'rev-parse', 'HEAD'], {
    idleTimeoutMs: 60_000,
  });
  const sha = head.tail.trim().split('\n').pop()?.trim() ?? '';
  if (head.exitCode !== 0 || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new WorktreeError(
      `${repoPath} has no resolvable HEAD — an empty repository has nothing to branch from.`,
    );
  }
  return sha;
}

/**
 * Reject ref names git would misread.
 *
 * Branch and baseRef arrive as workflow INPUTS and land in git argv. A name
 * starting with `-` is parsed as an option (option injection; no shell needed),
 * and the rest are shapes git itself rejects — rejecting them here turns a
 * confusing late failure into a non-retryable input error at the boundary.
 */
export function assertRefName(ref: string, kind = 'branch'): void {
  const safe =
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) &&
    !ref.includes('..') &&
    !ref.includes('@{') &&
    !ref.endsWith('/') &&
    !ref.endsWith('.lock');
  if (!safe) {
    throw Object.assign(
      new Error(
        `${kind} name "${ref.slice(0, 80)}" is not a safe git ref name. ` +
          `Names must start with an alphanumeric and contain no "..", "@{", trailing "/", or ".lock".`,
      ),
      { name: 'ValidationError' },
    );
  }
}

/**
 * Cut a worktree on a named branch.
 *
 * Re-attaching to an existing branch is deliberate and load-bearing: recovery
 * after worker loss re-provisions from the SAME branch, and the commits the
 * dead worker made are already on it (invariant 1). A fresh `-b` there would
 * discard exactly the work recovery exists to preserve.
 */
export async function createWorktree(options: CreateWorktreeOptions): Promise<WorktreeInfo> {
  assertRefName(options.branch, 'branch');
  if (options.baseRef !== undefined) assertRefName(options.baseRef, 'baseRef');

  const baseRef = options.baseRef ?? (await detectBaseRef(options.repoPath));
  const worktreePath = path.join(options.worktreeRoot, options.workspaceId);

  // ADOPT an existing worktree for this branch rather than failing.
  //
  // Recovery after worker loss re-provisions the SAME branch, and the worker
  // that died usually left its worktree on this host — teardown never ran,
  // because the queue it was addressed to no longer had a poller. git then
  // refuses outright:
  //
  //   fatal: 'agent/issue-4' is already used by worktree at '/…/<old-id>'
  //
  // which turned a recoverable worker loss into a failed workflow. Measured
  // against a real podman rather than reasoned about.
  //
  // Adopting is preferred over pruning-and-recreating because the orphan may
  // hold uncommitted work — the same work D2's preserve rule exists to protect.
  // The commits are on the branch either way (invariant 1); what adoption saves
  // is whatever had not been committed yet.
  const adoptable = await findWorktreeForBranch(options.repoPath, options.branch);
  if (adoptable) {
    if (await exists(adoptable)) {
      return { worktreePath: adoptable, branch: options.branch, baseRef, adopted: true };
    }
    // git still lists it but the directory is gone — a half-deleted orphan.
    // Prune the metadata so the `worktree add` below can proceed.
    await pruneWorktrees(options.repoPath);
  }

  if (await exists(worktreePath)) {
    throw new WorktreeError(
      `Worktree path ${worktreePath} already exists but does not hold ${options.branch}. ` +
        `A previous run left it behind; remove it or use a fresh workspace id.`,
    );
  }

  const branchExists = await refExists(options.repoPath, `refs/heads/${options.branch}`);
  const args = branchExists
    ? ['worktree', 'add', worktreePath, options.branch]
    : ['worktree', 'add', '-b', options.branch, worktreePath, baseRef];

  await git(options.repoPath, args);
  return { worktreePath, branch: options.branch, baseRef, adopted: false };
}

/**
 * The worktree currently holding `branch` on this host, if any.
 *
 * Parses the porcelain form rather than the human one: the human output aligns
 * columns and truncates, which is fine to read and wrong to parse.
 */
export async function findWorktreeForBranch(
  repoPath: string,
  branch: string,
): Promise<string | undefined> {
  const listed = await execStream('git', ['-C', repoPath, 'worktree', 'list', '--porcelain'], {
    idleTimeoutMs: 60_000,
    tailBytes: 256 * 1024,
  });
  if (listed.exitCode !== 0) return undefined;

  let current: string | undefined;
  for (const raw of listed.tail.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}` && current) return current;
  }
  return undefined;
}

async function refExists(repoPath: string, ref: string): Promise<boolean> {
  const { exitCode } = await execStream('git', ['-C', repoPath, 'show-ref', '--verify', '--quiet', ref], {
    idleTimeoutMs: 60_000,
  });
  return exitCode === 0;
}

/** Uncommitted or untracked content in the worktree. */
export async function isDirty(worktreePath: string): Promise<boolean> {
  const result = await execStream('git', ['-C', worktreePath, 'status', '--porcelain'], {
    idleTimeoutMs: 60_000,
  });
  if (result.exitCode !== 0) return false;
  return result.tail.trim().length > 0;
}

/** Commits on this branch since it diverged from `baseRef`. Shas only — invariant 3. */
export async function collectCommits(worktreePath: string, baseRef: string): Promise<string[]> {
  const result = await execStream(
    'git',
    ['-C', worktreePath, 'log', '--format=%H', `${baseRef}..HEAD`],
    { idleTimeoutMs: 120_000, tailBytes: 64 * 1024 },
  );
  if (result.exitCode !== 0) return [];
  return result.tail
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[0-9a-f]{7,40}$/.test(line));
}

export interface RemoveWorktreeResult {
  /** Set when the worktree was KEPT because it held uncommitted work. */
  preservedWorktreePath?: string;
}

/**
 * Remove a worktree, preserving it when it is dirty.
 *
 * Ported verbatim in behaviour from Sandcastle's `close()`. The preservation
 * rule is not tidiness — a failed run's uncommitted state is usually the only
 * evidence of why it failed, and deleting it turns a debuggable failure into a
 * mystery. Committed work is safe either way; it is on the branch.
 *
 * Idempotent: a worktree that is already gone is a success.
 */
export async function removeWorktree(
  repoPath: string,
  worktreePath: string,
  options: { preserveDirty?: boolean } = {},
): Promise<RemoveWorktreeResult> {
  if (!(await exists(worktreePath))) {
    await pruneWorktrees(repoPath);
    return {};
  }

  if ((options.preserveDirty ?? true) && (await isDirty(worktreePath))) {
    return { preservedWorktreePath: worktreePath };
  }

  const removed = await execStream(
    'git',
    ['-C', repoPath, 'worktree', 'remove', '--force', worktreePath],
    { idleTimeoutMs: GIT_TIMEOUT_MS },
  );

  if (removed.exitCode !== 0) {
    // git refuses in cases that do not matter once the directory is gone (a
    // locked or already-detached worktree). Removing the directory and pruning
    // the metadata is the same end state.
    await rm(worktreePath, { recursive: true, force: true });
  }
  await pruneWorktrees(repoPath);
  return {};
}

async function pruneWorktrees(repoPath: string): Promise<void> {
  await execStream('git', ['-C', repoPath, 'worktree', 'prune'], { idleTimeoutMs: 60_000 });
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}
