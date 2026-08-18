#!/usr/bin/env tsx
import { spawnSync } from 'node:child_process';

// One-time bootstrap for the local dev server (migration doc §2.2-2.3).
// Idempotent by design: this is run again after every `.temporal/temporal.db`
// wipe, and re-running it must not be a decision the operator has to think
// about. Both underlying commands fail loudly when the object already exists,
// so "already exists" is translated to success here rather than suppressed
// with `|| true`, which would also swallow a real connection failure.
const namespace = process.env.TEMPORAL_NAMESPACE?.trim() || 'sdlc';

// Retention must exceed the 7-day approval gate — the gate can park a workflow
// that long, and the audit argument needs history to outlive the run.
const RETENTION = '720h';

const SEARCH_ATTRIBUTES: ReadonlyArray<readonly [name: string, type: string]> = [
  ['SdlcRepo', 'Keyword'],
  ['SdlcBranch', 'Keyword'],
  ['SdlcStage', 'Keyword'],
  ['SdlcIssueNumber', 'Int'],
];

function temporal(args: string[]): { ok: boolean; output: string } {
  const result = spawnSync('temporal', args, { encoding: 'utf8', shell: false });
  if (result.error) {
    throw new Error(
      `Could not run the temporal CLI: ${result.error.message}. ` +
        `Install it from https://docs.temporal.io/cli and re-run.`,
    );
  }
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  return { ok: result.status === 0, output };
}

/** Already-registered is the steady state, not a failure. */
function alreadyExists(output: string): boolean {
  return /already exists|already registered/i.test(output);
}

console.log(`namespace : ${namespace}`);

const created = temporal([
  'operator', 'namespace', 'create',
  '--namespace', namespace,
  '--retention', RETENTION,
]);
if (created.ok) {
  console.log(`[ok]   namespace created (retention ${RETENTION})`);
} else if (alreadyExists(created.output)) {
  console.log(`[skip] namespace already exists`);
} else {
  console.error(created.output);
  process.exit(1);
}

for (const [name, type] of SEARCH_ATTRIBUTES) {
  const attribute = temporal([
    'operator', 'search-attribute', 'create',
    '--namespace', namespace,
    '--name', name,
    '--type', type,
  ]);
  if (attribute.ok) {
    console.log(`[ok]   search attribute ${name} (${type})`);
  } else if (alreadyExists(attribute.output)) {
    console.log(`[skip] search attribute ${name} already exists`);
  } else {
    console.error(attribute.output);
    process.exit(1);
  }
}

console.log(`\nReady. Verify with: temporal operator namespace describe --namespace ${namespace}`);
