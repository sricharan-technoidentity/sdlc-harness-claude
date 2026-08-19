/**
 * Invariant 3 enforcement and error classification.
 *
 * These are the guards that keep source code out of Temporal Cloud's event
 * history, and the translation layer that lets a retry policy tell a bad
 * config from a flaky container. Both are cheap to get subtly wrong and
 * expensive to notice in production, so they get direct tests.
 */
import { describe, expect, it } from 'vitest';
import { MockActivityEnvironment } from '@temporalio/testing';
import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import { assertPayloadSize, substitute, tail } from '#lib/activities';
import { errorTag, toApplicationFailure } from '#lib/errors';
import { MAX_ACTIVITY_RESULT_BYTES } from '#lib/types';
import type { AgentCheckpoint } from '#lib/types';

describe('tail (invariant 3)', () => {
  it('leaves short output alone', () => {
    expect(tail('all tests passed', 4096)).toBe('all tests passed');
  });

  it('keeps the END of long output — failures are at the bottom', () => {
    const text = Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n');
    const result = tail(text, 200);
    expect(result).toContain('line 499');
    expect(result).not.toContain('line 0\n');
    expect(Buffer.byteLength(result)).toBeLessThan(400);
  });

  it('says it truncated, so nobody reads a partial log as complete', () => {
    const text = 'x'.repeat(10_000);
    expect(tail(text, 100)).toMatch(/truncated/);
  });
});

describe('assertPayloadSize (invariant 3)', () => {
  it('accepts reference-shaped results', () => {
    expect(() =>
      assertPayloadSize({ commitShas: ['abc123'], logPath: '/logs/x.log' }, 'runAgent'),
    ).not.toThrow();
  });

  it('rejects a result carrying file contents', () => {
    // The failure this exists to prevent: someone returns a diff "just for
    // debugging" and ships proprietary source to a third party.
    const withSource = { diff: 'x'.repeat(MAX_ACTIVITY_RESULT_BYTES + 1) };
    expect(() => assertPayloadSize(withSource, 'runAgent')).toThrow(/must carry references/);
  });
});

describe('error classification', () => {
  it('prefers an explicit _tag when an error carries one', () => {
    expect(errorTag({ _tag: 'AgentIdleTimeoutError' })).toBe('AgentIdleTimeoutError');
  });

  it('falls back to name for ordinary errors', () => {
    expect(errorTag(Object.assign(new Error('x'), { name: 'CwdError' }))).toBe('CwdError');
  });

  it('marks config mistakes non-retryable — retrying cannot fix them', () => {
    const error = catchFailure(() => toApplicationFailure({ _tag: 'CwdError', message: 'bad dir' }));
    expect(error.nonRetryable).toBe(true);
  });

  it('marks a stalled agent retryable — it may not stall again', () => {
    const error = catchFailure(() =>
      toApplicationFailure({ _tag: 'AgentIdleTimeoutError', message: 'idle' }),
    );
    expect(error.nonRetryable).toBe(false);
  });

  it('defaults unknown failures to retryable', () => {
    // A spurious retry is cheaper than a pipeline that dies on a blip.
    const error = catchFailure(() => toApplicationFailure(new Error('who knows')));
    expect(error.nonRetryable).toBe(false);
  });

  it('carries the sessionId forward so the retry can resume', () => {
    const error = catchFailure(() =>
      toApplicationFailure({ _tag: 'DockerError' }, { sessionId: 'sess-9' }),
    );
    expect((error.details?.[0] as Record<string, unknown>).sessionId).toBe('sess-9');
  });

  it('truncates oversized detail strings before they reach event history', () => {
    const error = catchFailure(() =>
      toApplicationFailure({ name: 'CwdError' }, { branch: 'b'.repeat(5_000) }),
    );
    const branch = (error.details?.[0] as Record<string, string>).branch ?? '';
    expect(branch.length).toBeLessThan(1_100);
  });

  // Details are serialized whole, so a token one level down is exactly as
  // exposed as one at the top. A sanitiser that only walks the top level
  // looks correct in every shallow test and leaks on the first nested one.
  it('sanitises NESTED details, not just top-level strings', () => {
    const error = catchFailure(() =>
      toApplicationFailure(
        { name: 'CwdError' },
        { context: { remote: 'https://user:ghp_secret@github.com/o/r.git' } },
      ),
    );
    const details = error.details?.[0] as { context: { remote: string } };
    expect(details.context.remote).not.toContain('ghp_secret');
    expect(details.context.remote).toContain('***');
  });

  it('truncates nested oversized strings too', () => {
    const error = catchFailure(() =>
      toApplicationFailure({ name: 'CwdError' }, { context: { note: 'n'.repeat(5_000) } }),
    );
    const details = error.details?.[0] as { context: { note: string } };
    expect(details.context.note.length).toBeLessThan(1_100);
  });

  it('keeps the credentialed URL out of the message, not just the details', () => {
    const error = catchFailure(() =>
      toApplicationFailure(
        Object.assign(new Error('clone failed: https://x:ghp_secretsecret1234@github.com/o/r'), {
          name: 'RepoError',
        }),
        {},
      ),
    );
    expect(error.message).not.toContain('ghp_secretsecret1234');
  });
});

describe('substitute (prompt templating)', () => {
  it('replaces every occurrence of a placeholder', () => {
    expect(substitute('{{A}} and {{A}} and {{B}}', { A: 'x', B: 'y' })).toBe('x and x and y');
  });

  it('coerces non-string arguments', () => {
    expect(substitute('#{{N}}', { N: 42 })).toBe('#42');
  });

  // Leaving it standing makes a missing argument visible in the rendered
  // prompt; blanking it produces a confidently wrong instruction instead.
  it('leaves an unknown placeholder in place rather than blanking it', () => {
    expect(substitute('{{KNOWN}}/{{MISSING}}', { KNOWN: 'v' })).toBe('v/{{MISSING}}');
  });

  it('does not evaluate anything but the placeholder itself', () => {
    expect(substitute('{{A}}', { A: '$(whoami)' })).toBe('$(whoami)');
  });
});

describe('heartbeat checkpointing (seam 3)', () => {
  it('round-trips a checkpoint into the next attempt', async () => {
    // This is the mechanism behind resume-on-retry: what the dying attempt
    // heartbeats is what the next attempt reads back.
    const checkpoint: AgentCheckpoint = {
      sessionId: 'sess-abc',
      iteration: 2,
      commitCount: 3,
      updatedAt: Date.now(),
    };

    const env = new MockActivityEnvironment({ heartbeatDetails: checkpoint, attempt: 2 });
    const recovered = (await env.run(async () => {
      const info = Context.current().info;
      return info.heartbeatDetails as AgentCheckpoint;
    })) as AgentCheckpoint;

    expect(recovered.sessionId).toBe('sess-abc');
    expect(recovered.iteration).toBe(2);
  });

  it('has no checkpoint on the first attempt', async () => {
    const env = new MockActivityEnvironment({ attempt: 1 });
    const recovered = await env.run(async () => Context.current().info.heartbeatDetails);
    expect(recovered).toBeUndefined();
  });
});

function catchFailure(fn: () => never): ApplicationFailure {
  try {
    fn();
  } catch (error) {
    return error as ApplicationFailure;
  }
  throw new Error('expected a failure to be thrown');
}
