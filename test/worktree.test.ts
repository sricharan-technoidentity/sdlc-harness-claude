/**
 * Worktree adoption.
 *
 * Recovery after worker loss re-provisions the SAME branch. The dead worker
 * usually left its worktree behind, because teardown was addressed to a queue
 * that no longer had a poller. git refuses to check a branch out twice, so
 * recovery died on `fatal: … is already used by worktree at …` — turning a
 * recoverable worker loss into a failed workflow.
 *
 * These run against a real git repo: the failure was in git's behaviour, not in
 * our arithmetic, so a mock would have proved nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execChecked } from '#lib/runtime/exec';
import { assertRefName, createWorktree, findWorktreeForBranch } from '#lib/runtime/worktree';

let root: string;
let repoPath: string;
let worktreeRoot: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'wt-adopt-'));
  repoPath = path.join(root, 'repo');
  worktreeRoot = path.join(root, 'wt');

  await execChecked('git', ['init', '-q', '-b', 'main', repoPath]);
  const git = (...args: string[]) => execChecked('git', ['-C', repoPath, ...args]);
  await git('config', 'user.email', 'a@b.c');
  await git('config', 'user.name', 'test');
  await git('commit', '-q', '--allow-empty', '-m', 'initial');
}, 60_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

describe('createWorktree adoption', () => {
  it('cuts a fresh worktree when the branch is not checked out anywhere', async () => {
    const info = await createWorktree({
      repoPath,
      worktreeRoot,
      workspaceId: 'ws-first',
      branch: 'agent/adopt-me',
    });
    expect(info.adopted).toBe(false);
    expect(info.worktreePath).toContain('ws-first');
  }, 60_000);

  it('ADOPTS the existing worktree when the branch is already checked out', async () => {
    // A different workspaceId, same branch — exactly what recovery does.
    const info = await createWorktree({
      repoPath,
      worktreeRoot,
      workspaceId: 'ws-recovered',
      branch: 'agent/adopt-me',
    });
    expect(info.adopted).toBe(true);
    // It reuses the FIRST worktree's path, not one derived from its own id.
    expect(info.worktreePath).toContain('ws-first');
    expect(info.worktreePath).not.toContain('ws-recovered');
  }, 60_000);

  it('locates the worktree holding a branch', async () => {
    const found = await findWorktreeForBranch(repoPath, 'agent/adopt-me');
    expect(found).toBeDefined();
    expect(found).toContain('ws-first');
  }, 60_000);

  it('returns undefined for a branch no worktree holds', async () => {
    expect(await findWorktreeForBranch(repoPath, 'agent/nobody')).toBeUndefined();
  }, 60_000);

  it('does not confuse a branch with one that shares its prefix', async () => {
    await createWorktree({ repoPath, worktreeRoot, workspaceId: 'ws-pfx', branch: 'agent/adopt' });
    // 'agent/adopt' must not be reported as the holder of 'agent/adopt-me'.
    expect(await findWorktreeForBranch(repoPath, 'agent/adopt')).toContain('ws-pfx');
    expect(await findWorktreeForBranch(repoPath, 'agent/adopt-me')).toContain('ws-first');
  }, 60_000);
});

/**
 * Ref-name validation is the control that closes option injection on
 * `git worktree add`.
 *
 * The branch derives from a caller-supplied workflow id and lands in git argv,
 * so a name beginning with `-` would be read as an option — no shell required.
 * The obvious alternative fix is a `--` separator, which this codebase does NOT
 * use: `git worktree add` accepts one on modern git but the runtime's own
 * `podman exec` path already proves that "every CLI tolerates `--`" is false,
 * and the worker's git version is not something this repo pins. Rejecting the
 * name at the boundary works on every version and produces a better error.
 *
 * The control existed and was untested, which is the same risk as not having
 * it: nothing would have failed if it were deleted.
 */
describe('assertRefName', () => {
  it('rejects a name git would read as an option', () => {
    expect(() => assertRefName('--upload-pack=touch /tmp/pwned')).toThrow(/not a safe git ref/);
    expect(() => assertRefName('-b')).toThrow(/not a safe git ref/);
  });

  it('rejects the shapes git itself refuses', () => {
    expect(() => assertRefName('agent/a..b')).toThrow(/not a safe git ref/);
    expect(() => assertRefName('agent/a@{0}')).toThrow(/not a safe git ref/);
    expect(() => assertRefName('agent/trailing/')).toThrow(/not a safe git ref/);
    expect(() => assertRefName('agent/x.lock')).toThrow(/not a safe git ref/);
  });

  it('names the argument that was wrong', () => {
    expect(() => assertRefName('-x', 'baseRef')).toThrow(/baseRef name/);
  });

  it('accepts the names this system actually generates', () => {
    expect(() => assertRefName('agent/issue-4-issueToPr-1787120917500')).not.toThrow();
    expect(() => assertRefName('main', 'baseRef')).not.toThrow();
  });

  it('refuses a dangerous branch before git is invoked at all', async () => {
    await expect(
      createWorktree({
        repoPath,
        worktreeRoot,
        workspaceId: 'ws-evil',
        branch: '--force',
      }),
    ).rejects.toThrow(/not a safe git ref/);
  }, 60_000);
});
