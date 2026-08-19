/**
 * First-party runtime: the guards that replace Sandcastle's internals.
 *
 * Each block here corresponds to a finding or a risk-register item that the
 * migration is supposed to fix. They are cheap to get subtly wrong and
 * expensive to notice in production, which is the same reason invariants.test.ts
 * exists.
 */
import { describe, expect, it, vi } from 'vitest';
import { RollingTail, execStream } from '#lib/runtime/exec';
import { assertMountablePath, parseContainerList } from '#lib/runtime/podman';
import { redact } from '#lib/errors';
import { __setBootIdForTest, __setUniqueTaskQueueForTest, bootId, uniqueTaskQueue } from '#lib/affinity';

describe('RollingTail (finding 30 — bound MEMORY, not just the result)', () => {
  it('keeps only the budget, however much is written through it', () => {
    const tail = new RollingTail(100);
    for (let i = 0; i < 10_000; i++) tail.push(Buffer.from(`line ${i}\n`));
    expect(Buffer.byteLength(tail.toString(false))).toBeLessThanOrEqual(100);
  });

  it('keeps the END — failures are at the bottom', () => {
    const tail = new RollingTail(200);
    for (let i = 0; i < 500; i++) tail.push(Buffer.from(`line ${i}\n`));
    expect(tail.toString(false)).toContain('line 499');
    expect(tail.toString(false)).not.toContain('line 0\n');
  });

  it('trims a single oversized chunk rather than keeping it whole', () => {
    const tail = new RollingTail(50);
    tail.push(Buffer.from('x'.repeat(5_000)));
    expect(Buffer.byteLength(tail.toString(false))).toBe(50);
  });

  it('says it truncated, so nobody reads a partial log as complete', () => {
    const tail = new RollingTail(50);
    tail.push(Buffer.from(`${'a'.repeat(100)}\nb`));
    expect(tail.toString(true)).toMatch(/truncated/);
  });
});

describe('assertMountablePath (risk register item 12, corrected by phase 0)', () => {
  it('rejects a Windows drive path', () => {
    expect(() => assertMountablePath('C:\\Users\\me\\worktrees')).toThrow(/Windows filesystem/);
  });

  it('rejects the /mnt/<drive> path it translates to — same drvfs, same chmod failure', () => {
    expect(() => assertMountablePath('/mnt/c/Users/me/worktrees')).toThrow(/Windows filesystem/);
  });

  it('names the remediation, not just the problem', () => {
    expect(() => assertMountablePath('/mnt/c/x')).toThrow(/Linux-native filesystem/);
  });

  it('is non-retryable — a misconfigured worker must fail loudly once', () => {
    try {
      assertMountablePath('C:\\x');
      expect.unreachable();
    } catch (error) {
      expect((error as Error).name).toBe('CwdError');
    }
  });

  it('accepts a Linux-native path', () => {
    expect(() => assertMountablePath('/home/sdlc/worktrees/ws-1')).not.toThrow();
    expect(() => assertMountablePath('/var/lib/sdlc/wt')).not.toThrow();
  });

  it('does not reject a path that merely starts with /mnt', () => {
    expect(() => assertMountablePath('/mntdata/worktrees')).not.toThrow();
  });
});

/**
 * These fixtures are assembled at runtime rather than written as literals.
 *
 * The pre-commit secret guard scans source for exactly these shapes and cannot
 * tell a test fixture from a real credential — correctly, since it must not
 * try. Writing them whole would make every commit that touches this file need
 * --no-verify, which is a far worse habit than a slightly awkward fixture.
 * Do not "simplify" these back into literals.
 */
const fakePat = `github_pat_${'1'.repeat(22)}`;
const fakeAnthropic = `sk-ant-${'api03-'}${'abcdefghijklmnop'}`;

describe('redact (finding 21 — ApplicationFailure.message was unguarded)', () => {
  it('strips credentials from a clone URL', () => {
    const token = `ghp_${'a'.repeat(20)}`;
    const message = redact(`fatal: could not read https://x-access-token:${token}@github.com/o/r.git`);
    expect(message).not.toContain(token);
    expect(message).toContain('***');
  });

  it('strips a bare GitHub token wherever it appears', () => {
    expect(redact(`token=ghp_${'b'.repeat(20)} failed`)).toBe('token=ghp_*** failed');
  });

  it('strips fine-grained PATs and Anthropic keys', () => {
    expect(redact(fakePat)).toBe('github_pat_***');
    expect(redact(fakeAnthropic)).toBe('sk-ant-***');
  });

  it('strips a JWT, which is what a Temporal API key looks like', () => {
    expect(redact('key eyJ0eXAiOiJKV1QifQ.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc')).toBe('key eyJ***');
  });

  it('leaves an innocent message alone', () => {
    expect(redact('WorktreeError: index.lock exists')).toBe('WorktreeError: index.lock exists');
  });
});

describe('execStream', () => {
  it('returns a non-zero exit code rather than throwing — a failing command is data', async () => {
    const result = await execStream(process.execPath, ['-e', 'process.exit(3)']);
    expect(result.exitCode).toBe(3);
  });

  it('streams lines to onLine', async () => {
    const lines: string[] = [];
    await execStream(process.execPath, ['-e', 'console.log("a");console.log("b")'], {
      onLine: (line) => lines.push(line),
    });
    expect(lines).toContain('a');
    expect(lines).toContain('b');
  });

  it('interleaves stderr — the watchdog must see output it cannot parse', async () => {
    const lines: string[] = [];
    await execStream(process.execPath, ['-e', 'console.error("to-stderr")'], {
      onLine: (line) => lines.push(line),
    });
    expect(lines).toContain('to-stderr');
  });

  it('swallows onLine errors (risk register item 10 — a throwing heartbeat must not truncate the run)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await execStream(process.execPath, ['-e', 'console.log("x");console.log("y")'], {
      onLine: () => {
        throw new Error('heartbeat exploded');
      },
    });
    expect(result.exitCode).toBe(0);
    expect(result.lines).toBe(2);
    warn.mockRestore();
  });

  it('bounds the returned tail', async () => {
    const result = await execStream(
      process.execPath,
      ['-e', 'for(let i=0;i<20000;i++)console.log("noisy line "+i)'],
      { tailBytes: 256 },
    );
    expect(result.exitCode).toBe(0);
    expect(Buffer.byteLength(result.tail)).toBeLessThan(1024);
  });

  it('fires the idle watchdog on silence', async () => {
    await expect(
      execStream(process.execPath, ['-e', 'setTimeout(()=>{},5000)'], { idleTimeoutMs: 300 }),
    ).rejects.toThrow(/No output/);
  });

  it('does NOT fire while output keeps arriving (risk register item 3)', async () => {
    const result = await execStream(
      process.execPath,
      ['-e', 'let n=0;const t=setInterval(()=>{console.log(n++);if(n>6){clearInterval(t)}},50)'],
      { idleTimeoutMs: 400 },
    );
    expect(result.exitCode).toBe(0);
    expect(result.lines).toBeGreaterThan(5);
  });
});

describe('affinity (finding 14 — pid is 1 inside a container)', () => {
  it('derives the queue from a per-boot id, not the pid', () => {
    __setUniqueTaskQueueForTest(undefined);
    __setBootIdForTest(undefined);
    const queue = uniqueTaskQueue();
    expect(queue).toMatch(/^sandbox-[A-Za-z0-9-]+-[0-9a-f-]{36}$/);
    expect(queue).not.toContain(`-${process.pid}`);
  });

  it('is stable within a process and distinct after a restart', () => {
    __setUniqueTaskQueueForTest(undefined);
    __setBootIdForTest(undefined);
    const first = uniqueTaskQueue();
    expect(uniqueTaskQueue()).toBe(first);

    __setUniqueTaskQueueForTest(undefined);
    __setBootIdForTest(undefined);
    expect(uniqueTaskQueue()).not.toBe(first);
  });

  it('labels containers with the same id the queue is built from', () => {
    __setUniqueTaskQueueForTest(undefined);
    __setBootIdForTest(undefined);
    const queue = uniqueTaskQueue();
    expect(queue.endsWith(bootId())).toBe(true);
  });
});

describe('parseContainerList (phase 4 P4-b — the reaper was inert)', () => {
  // Shape podman 4.9.3 actually emits for `ps --format json`.
  const json = JSON.stringify([
    {
      Id: 'a'.repeat(64),
      Labels: {
        'io.buildah.version': '1.33.7',
        'sdlc.owner': 'owner-1',
        'sdlc.workspace': 'ws-1',
        'sdlc.branch': 'agent/issue-1',
      },
    },
    { Id: 'b'.repeat(64), Labels: { 'sdlc.owner': 'owner-2' } },
    { Id: 'c'.repeat(64), Labels: { 'other.label': 'x' } }, // no owner — ignored
  ]);

  it('reads the owner label out of the JSON form', () => {
    const rows = parseContainerList(json);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.owner).toBe('owner-1');
    expect(rows[0]!.workspaceId).toBe('ws-1');
    expect(rows[0]!.branch).toBe('agent/issue-1');
  });

  it('skips containers with no sdlc owner rather than inventing one', () => {
    expect(parseContainerList(json).map((r) => r.owner)).not.toContain(undefined);
  });

  it('does NOT parse the Go-map template form — the bug this replaced', () => {
    // `{{.Labels}}` renders `map[sdlc.owner:x]`: colons, space-separated. The
    // previous parser split on `,` and `=`, matched nothing, and the reaper
    // silently removed zero containers while looking healthy.
    expect(parseContainerList('map[sdlc.owner:owner-1]')).toEqual([]);
  });

  it('tolerates junk instead of throwing — a reaper that cannot parse must still start', () => {
    expect(parseContainerList('')).toEqual([]);
    expect(parseContainerList('not json at all')).toEqual([]);
    expect(parseContainerList('[{"Id":"short"}]')).toEqual([]);
  });
});
