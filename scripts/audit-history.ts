/**
 * Invariant 3 audit: prove no source code or secrets reached event history.
 *
 *   npm run audit -- <workflow-id> [extra-forbidden-string ...]
 *
 * This is the check a security reviewer will ask for, so it needs to be
 * repeatable rather than a one-off.
 *
 * IMPORTANT: Temporal encodes payload `data` as base64. Grepping the raw JSON
 * finds nothing and looks like a pass — a false negative that would sail
 * through review. Everything below is decoded first.
 */
import { connectClient, loadTemporalConfig } from '#lib/connection';

const workflowId = process.argv[2];
if (!workflowId) {
  console.error('Usage: npm run audit -- <workflow-id> [extra-forbidden-string ...]');
  process.exit(1);
}

const extraForbidden = process.argv.slice(3);
const config = loadTemporalConfig();
const client = await connectClient(config);

const payloads: string[] = [];
try {
  const handle = client.workflow.getHandle(workflowId);
  const history = await handle.fetchHistory();
  for (const event of history.events ?? []) {
    collectPayloads(event, payloads);
  }
} finally {
  await client.connection.close();
}

const blob = payloads.join('\n');
const totalBytes = Buffer.byteLength(blob);

console.log(`workflow : ${workflowId}`);
console.log(`payloads : ${payloads.length}`);
console.log(`decoded  : ${totalBytes} bytes\n`);

// Secrets must never appear. These are shapes, not values, so the script is
// safe to run and safe to paste output from.
const forbidden: [string, RegExp][] = [
  ['Anthropic key', /sk-ant-api\d{2}-/],
  ['GitHub PAT', /gh[pous]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/],
  ['JWT / Temporal key', /eyJhbGciOi[A-Za-z0-9_-]{10,}/],
  ['AWS key id', /AKIA[0-9A-Z]{16}/],
  // A clone URL that carried credentials. The credential helper keeps tokens
  // out of URLs and redact() is the backstop, but the audit must be able to
  // catch a regression in either rather than trusting them.
  ['Credentialed URL', /https?:\/\/[^\s/@]+:[^\s/@]+@/],
  ['Fenced code block', /```/],
  ['Unified diff hunk', /^@@ -\d+/m],
  ['Multi-line source', /\n\s*(function|class|def|import|export)\s+\w/],
  ...extraForbidden.map((s): [string, RegExp] => [`custom: ${s}`, new RegExp(escape(s))]),
];

let failures = 0;
for (const [label, pattern] of forbidden) {
  const hit = pattern.exec(blob);
  if (hit) {
    failures++;
    console.log(`  [FAIL] ${label}`);
    console.log(`         …${context(blob, hit.index)}…`);
  } else {
    console.log(`  [ok]   ${label}`);
  }
}

console.log(`\nlargest payloads:`);
for (const payload of [...payloads].sort((a, b) => b.length - a.length).slice(0, 3)) {
  console.log(`  ${String(payload.length).padStart(6)} bytes  ${payload.slice(0, 110).replace(/\n/g, ' ')}…`);
}

if (failures === 0) {
  console.log(`\nAUDIT PASSED — event history carries references only.`);
} else {
  console.log(
    `\nAUDIT FAILED — ${failures} check(s) hit.\n` +
      `Activity results must carry references (branch, shas, logPath), not content.\n` +
      `If the hit is inside agent-authored prose, tighten the schema in src/lib/schemas.ts\n` +
      `and the rules in prompts/ — a length bound alone does not constrain what a model writes.`,
  );
  process.exitCode = 1;
}

/** Walk an event and base64-decode every payload it carries. */
function collectPayloads(node: unknown, out: string[]): void {
  if (!node || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'data' && (typeof value === 'string' || value instanceof Uint8Array)) {
      const text =
        typeof value === 'string'
          ? Buffer.from(value, 'base64').toString('utf8')
          : Buffer.from(value).toString('utf8');
      if (text.trim()) out.push(text);
    } else if (key === 'message' && typeof value === 'string') {
      // Failure messages are NOT payloads — they are plain strings hanging off
      // the failure structure — but they land in event history exactly the
      // same way. Decoding only `data` gives a false pass on a leaked URL.
      if (value.trim()) out.push(value);
    } else {
      collectPayloads(value, out);
    }
  }
}

function context(text: string, index: number): string {
  return text.slice(Math.max(0, index - 60), index + 60).replace(/\n/g, ' ');
}

function escape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
