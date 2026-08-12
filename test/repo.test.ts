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
