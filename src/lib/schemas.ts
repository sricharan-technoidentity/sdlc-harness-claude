/**
 * Structured-output schemas, registered by name.
 *
 * A Zod schema is a live object with methods — it cannot be serialized into a
 * Temporal payload, so workflow code cannot hand one to an activity. The
 * workflow passes a NAME; the activity resolves it here. That keeps schemas on
 * the activity side (where validation happens anyway) while the workflow still
 * gets a typed result.
 *
 * Every schema must stay reference-shaped and small: whatever it validates
 * becomes an activity return value and therefore lands in Temporal Cloud's
 * event history (invariant 3). Bound the strings and cap the arrays.
 */
import { z } from 'zod';

/**
 * Reject prose that is carrying a code block.
 *
 * A length bound is not enough on its own. `assertPayloadSize` and `tail()`
 * govern what the PLUMBING carries; a free-text field governs nothing — the
 * agent writes whatever it likes, and on a proprietary codebase that could be
 * an algorithm rather than a trivial expression.
 *
 * Verified against a real run: the agent wrote "Changed `a - b` to `a + b` in
 * sum.js", which put source fragments into Temporal Cloud's event history.
 * Short inline quotes are useful context for a reviewer and are allowed; what
 * this blocks is a genuine code block — fenced, or multi-line with syntax.
 */
// Note the ordering: `.max()` must come BEFORE `.refine()`. A refinement
// returns a ZodEffects, which no longer exposes string methods.
const prose = (field: string, maxLength: number) =>
  z
    .string()
    .max(maxLength)
    .refine((value) => !value.includes('```'), {
      message: `${field} must not contain a fenced code block — it is stored in an audit log`,
    })
    .refine((value) => !/\n\s*(function|class|const|let|var|def|import|return)\s/.test(value), {
      message: `${field} must describe the change in prose, not reproduce code`,
    });

/** What the agent reports after an implementation pass. */
export const implementReport = z.object({
  /** One or two sentences of prose. Bounded in length AND shape. */
  summary: prose('summary', 600),
  /** Repo-relative paths. Names only — never contents. */
  filesChanged: z.array(z.string().max(200)).max(50),
  /** The agent's own claim; the workflow verifies it by running the tests. */
  testsPass: z.boolean(),
  /** Anything the agent could not do, for the human reviewing the PR. */
  caveats: z.array(prose('caveats', 300)).max(10).optional(),
});

export type ImplementReport = z.infer<typeof implementReport>;

/** What the agent reports after a dependency-remediation pass. */
export const remediationReport = z.object({
  summary: prose('summary', 600),
  /** Manifests and lockfiles touched. Paths only. */
  filesChanged: z.array(z.string().max(200)).max(50),
  /** What the dependency was moved from and to — the audit-relevant fact. */
  fromVersion: z.string().max(50).optional(),
  toVersion: z.string().max(50).optional(),
  /** True when the bump required source changes, not just a manifest edit. */
  requiredCodeChanges: z.boolean(),
  caveats: z.array(prose('caveats', 300)).max(10).optional(),
});

export type RemediationReport = z.infer<typeof remediationReport>;

export const schemas = { implementReport, remediationReport } as const;

export type SchemaName = keyof typeof schemas;

export function resolveSchema(name: SchemaName) {
  const schema = schemas[name];
  if (!schema) {
    throw Object.assign(new Error(`Unknown output schema "${name}"`), { name: 'ConfigDirError' });
  }
  return schema;
}
