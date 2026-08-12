/**
 * Structured-output extraction.
 *
 * This replaces sandcastle's `Output.object()`, which is unavailable on
 * `sandbox.run()`, so it needs to match the documented behaviour closely —
 * including the fence-unwrapping quirk that exists because agents wrap JSON in
 * markdown fences whether or not you ask them to.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { extractTagged, OutputExtractionError } from '#lib/output';

const schema = z.object({ summary: z.string(), filesChanged: z.array(z.string()) });

const wrap = (body: string) => `chatty preamble\n<report>${body}</report>\ntrailing noise`;

describe('extractTagged', () => {
  it('extracts and validates a tagged JSON block', async () => {
    const result = await extractTagged(
      wrap('{"summary":"fixed it","filesChanged":["sum.js"]}'),
      { tag: 'report', schema },
    );
    expect(result).toEqual({ summary: 'fixed it', filesChanged: ['sum.js'] });
  });

  it('unwraps a markdown fence, which agents add unprompted', async () => {
    const result = await extractTagged(
      wrap('\n```json\n{"summary":"fenced","filesChanged":[]}\n```\n'),
      { tag: 'report', schema },
    );
    expect(result.summary).toBe('fenced');
  });

  it('takes the LAST block when the agent corrects itself', async () => {
    // An agent that revises its answer emits the tag twice. Taking the first
    // would silently use a draft it already replaced.
    const stdout =
      '<report>{"summary":"draft","filesChanged":[]}</report>\n' +
      'wait, let me redo that\n' +
      '<report>{"summary":"final","filesChanged":[]}</report>';
    const result = await extractTagged(stdout, { tag: 'report', schema });
    expect(result.summary).toBe('final');
  });

  it('handles multi-line JSON inside the tag', async () => {
    const result = await extractTagged(
      wrap('\n{\n  "summary": "multi\\nline",\n  "filesChanged": ["a.js", "b.js"]\n}\n'),
      { tag: 'report', schema },
    );
    expect(result.filesChanged).toEqual(['a.js', 'b.js']);
  });

  it('reports a missing tag rather than returning undefined', async () => {
    await expect(
      extractTagged('the agent forgot to emit anything', { tag: 'report', schema }),
    ).rejects.toThrow(OutputExtractionError);
  });

  it('reports malformed JSON distinctly from a schema failure', async () => {
    await expect(
      extractTagged(wrap('{not json at all}'), { tag: 'report', schema }),
    ).rejects.toThrow(/not valid JSON/);
  });

  it('reports schema violations with the offending field', async () => {
    await expect(
      extractTagged(wrap('{"summary":"ok"}'), { tag: 'report', schema }),
    ).rejects.toThrow(/failed schema validation/);
  });

  it('surfaces as StructuredOutputError so the error table can classify it', async () => {
    // lib/errors.ts matches on `name`, not instanceof — sandcastle's own errors
    // are Effect TaggedErrors and mostly unexported, so name-matching is the
    // only mechanism that works uniformly.
    const error = await extractTagged('nothing', { tag: 'report', schema }).catch((e) => e);
    expect(error.name).toBe('StructuredOutputError');
  });
});
