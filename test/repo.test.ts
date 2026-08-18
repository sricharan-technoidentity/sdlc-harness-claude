/**
 * Input-side guards.
 *
 * The output-side guards (`assertPayloadSize`, the `prose()` schema) only run
 * on activity RESULTS. Workflow inputs are serialized into event history in
 * exactly the same way and were unguarded — which is how a GitHub PAT reached
 * Temporal Cloud, embedded in a repo URL to make cloning work.
 *
 * Caught by `npm run audit`, which is the only check in the system that looks
 * at inputs. These tests stop it recurring.
 */
import { describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ensureRepo, repoDirName } from '#lib/repo';

describe('repoUrl credential guard', () => {
  const cases = [
    ['https://x-access-token:github_pat_ABC123@github.com/org/repo.git', 'GitHub PAT'],
    ['https://user:hunter2@github.com/org/repo.git', 'basic auth'],
    ['http://user:pass@internal.git.example.com/repo.git', 'internal host over http'],
  ];

  for (const [url, label] of cases) {
    it(`rejects a URL carrying ${label}`, async () => {
      await expect(
        ensureRepo({ repoUrl: url!, repoRoot: '/tmp/does-not-matter' }),
      ).rejects.toThrow(/must not contain embedded credentials/);
    });
  }

  it('names event history as the reason, so the fix is obvious', async () => {
    await expect(
      ensureRepo({ repoUrl: cases[0]![0]!, repoRoot: '/tmp/x' }),
    ).rejects.toThrow(/event history/);
  });

  it('is non-retryable — retrying cannot fix a bad input', async () => {
    const error = await ensureRepo({ repoUrl: cases[0]![0]!, repoRoot: '/tmp/x' }).catch((e) => e);
    // lib/errors.ts classifies by name; ConfigDirError is in NON_RETRYABLE_TAGS.
    expect(error.name).toBe('ConfigDirError');
  });

  it('allows a clean https URL', async () => {
    // Fails later for other reasons (no network in test); what matters is that
    // it gets past the credential guard.
    const error = await ensureRepo({
      repoUrl: 'https://github.com/org/repo.git',
      repoRoot: '/tmp/sandcastle-test-noexist',
    }).catch((e) => e);
    expect(String(error?.message ?? '')).not.toMatch(/embedded credentials/);
  });

  it('allows scp-style ssh, where the username is not a secret', async () => {
    const error = await ensureRepo({
      repoUrl: 'git@github.com:org/repo.git',
      repoRoot: '/tmp/sandcastle-test-noexist',
    }).catch((e) => e);
    expect(String(error?.message ?? '')).not.toMatch(/embedded credentials/);
  });
});

/**
 * The cache path, which is the one that broke in the deployed fleet.
 *
 * `ensureRepo` clones on first use and fetches thereafter. Those are different
 * code paths with different credential handling, and only the clone path was
 * covered — so a bug that appears exclusively on the SECOND run against a repo
 * shipped undetected. See docs/aws-verification.md F2.
 *
 * A `file://` remote exercises the same branch without needing a network or a
 * private repo: `authenticated()` only rewrites https://github.com/ URLs, so
 * the url passes through untouched and the refspec behaviour is what is tested.
 */
describe('ensureRepo cache path', () => {
  it('updates remote-tracking refs on the second call, not just FETCH_HEAD', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'sandcastle-fetch-'));
    const origin = path.join(tmp, 'origin');
    const repoRoot = path.join(tmp, 'cache');
    const run = (args: string[], cwd: string) =>
      promisify(execFile)('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

    await mkdir(origin, { recursive: true });
    await run(['init', '-q', '--initial-branch=main'], origin);
    await run(['config', 'user.email', 'test@example.com'], origin);
    await run(['config', 'user.name', 'Test'], origin);
    await writeFile(path.join(origin, 'a.txt'), 'one\n');
    await run(['add', '-A'], origin);
    await run(['commit', '-qm', 'first'], origin);

    const url = `file://${origin}`;
    const first = await ensureRepo({ repoUrl: url, repoRoot });
    expect(first).toBe(path.join(repoRoot, repoDirName(url)));

    // A commit that exists only upstream after the clone.
    await writeFile(path.join(origin, 'a.txt'), 'two\n');
    await run(['commit', '-qam', 'second'], origin);
    const { stdout: upstream } = await run(['rev-parse', 'HEAD'], origin);

    // Second call takes the fetch path.
    await ensureRepo({ repoUrl: url, repoRoot });

    const { stdout: tracked } = await run(['rev-parse', 'refs/remotes/origin/main'], first);
    expect(tracked.trim()).toBe(upstream.trim());

    await rm(tmp, { recursive: true, force: true });
  });
});

describe('repoDirName', () => {
  it('is stable for the same URL, so clones are reused', () => {
    const url = 'https://github.com/org/repo.git';
    expect(repoDirName(url)).toBe(repoDirName(url));
  });

  it('differs across repos that share a suffix', () => {
    expect(repoDirName('https://github.com/a/repo.git')).not.toBe(
      repoDirName('https://github.com/b/repo.git'),
    );
  });
});

describe('scheme allow-list (finding 27)', () => {
  const repoRoot = '/tmp/does-not-matter';

  it('rejects ext::, which runs an arbitrary command', async () => {
    await expect(
      ensureRepo({ repoUrl: 'ext::sh -c whoami', repoRoot }),
    ).rejects.toThrow(/scheme is not allowed/);
  });

  it('rejects transports that reach other hosts', async () => {
    for (const url of ['ssh://git@example.com/r.git', 'git://example.com/r.git']) {
      await expect(ensureRepo({ repoUrl: url, repoRoot })).rejects.toThrow(/scheme is not allowed/);
    }
  });

  it('rejects plain http, which would carry credentials in clear text', async () => {
    await expect(
      ensureRepo({ repoUrl: 'http://github.com/o/r.git', repoRoot }),
    ).rejects.toThrow(/scheme is not allowed/);
  });

  it('is non-retryable — a bad input will not become good', async () => {
    await expect(ensureRepo({ repoUrl: 'ext::sh', repoRoot })).rejects.toMatchObject({
      name: 'CwdError',
    });
  });
});

describe('credential handling (findings 20/21)', () => {
  it('never puts the token in the repo URL', async () => {
    // The leak this replaces: a credentialed URL reached git's argv, .git/config,
    // and git's own error messages — which are copied into event history.
    const previous = process.env.GH_TOKEN;
    process.env.GH_TOKEN = `ghp_${'z'.repeat(20)}`;
    try {
      await expect(
        ensureRepo({ repoUrl: 'https://github.com/nonexistent-org/nope.git', repoRoot: '/tmp/x' }),
      ).rejects.toSatisfy((error: unknown) => !String((error as Error).message).includes('ghp_'));
    } finally {
      if (previous === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = previous;
    }
  }, 60_000);
});
