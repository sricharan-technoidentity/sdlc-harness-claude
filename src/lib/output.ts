/**
 * Structured output extraction.
 *
 * Sandcastle shipped `Output.object({ tag, schema })`, but only on the top-level
 * `run()` — `SandboxRunOptions` had no `output` field (verified in 0.12.0; the
 * Sandcastle API notes were removed at cutover). We need the long-lived `Sandbox` handle for
 * worker affinity and for `exec`-ing tests against the same worktree, so we
 * keep `sandbox.run()` and do the extraction here.
 *
 * Deliberately mirrors Sandcastle's documented semantics — "the tag contents
 * are JSON-parsed (with fence-aware unwrapping) and validated against the
 * provided Standard Schema validator" — so swapping back to the built-in later
 * is behaviour-preserving.
 *
 * The parsed object is small and reference-shaped; the stdout it came from
 * never leaves the worker (invariant 3).
 */
import type { StandardSchemaV1 } from '@standard-schema/spec';

export class OutputExtractionError extends Error {
  override readonly name = 'StructuredOutputError';
  constructor(
    message: string,
    readonly tag: string,
    readonly issues?: readonly { message: string; path?: readonly unknown[] }[],
  ) {
    super(message);
  }
}

/**
 * Pull `<tag>…</tag>` out of agent stdout and validate it.
 *
 * Takes the LAST match, not the first: an agent that corrects itself emits the
 * tag more than once, and the final one is the answer. Taking the first would
 * silently use a draft the agent already replaced.
 */
export async function extractTagged<Schema extends StandardSchemaV1>(
  stdout: string,
  options: { tag: string; schema: Schema },
): Promise<StandardSchemaV1.InferOutput<Schema>> {
  const { tag, schema } = options;
  const raw = lastTagContents(stdout, tag);

  if (raw === undefined) {
    throw new OutputExtractionError(
      `No <${tag}>…</${tag}> block found in agent output. ` +
        `Ensure the prompt instructs the agent to emit one.`,
      tag,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFence(raw));
  } catch (error) {
    throw new OutputExtractionError(
      `<${tag}> contents were not valid JSON: ${(error as Error).message}`,
      tag,
    );
  }

  // Standard Schema: works with Zod, Valibot, ArkType alike.
  const result = await schema['~standard'].validate(parsed);
  if (result.issues) {
    throw new OutputExtractionError(
      `<${tag}> failed schema validation: ${result.issues.map((i) => i.message).join('; ')}`,
      tag,
      result.issues,
    );
  }
  return result.value as StandardSchemaV1.InferOutput<Schema>;
}

/** Contents of the last `<tag>…</tag>` pair, or undefined. */
function lastTagContents(text: string, tag: string): string | undefined {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`<${escaped}>([\\s\\S]*?)</${escaped}>`, 'g');
  let last: string | undefined;
  for (const match of text.matchAll(pattern)) last = match[1];
  return last?.trim();
}

/**
 * Agents habitually wrap JSON in a markdown fence even when told not to.
 * Sandcastle calls this "fence-aware unwrapping"; without it, perfectly good
 * output fails to parse for cosmetic reasons.
 */
function stripFence(text: string): string {
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/.exec(text.trim());
  return fenced?.[1]?.trim() ?? text;
}
