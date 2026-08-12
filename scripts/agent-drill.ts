/**
 * End-to-end drill for the agent path, WITHOUT Temporal Cloud.
 *
 * `MockActivityEnvironment` provides a real `Context.current()` — heartbeat,
 * cancellationSignal, info.heartbeatDetails — while running the actual activity
 * code against real Docker and a real agent. So this exercises all four seams
 * and the sandbox lifecycle even when the Temporal server is unreachable.
 *
 *   npm run drill:agent -- /path/to/repo
 *
 * Requires: Docker running, ANTHROPIC_API_KEY set, sdlc-agent:latest built.
 */
import { MockActivityEnvironment } from '@temporalio/testing';
import { docker } from '@ai-hero/sandcastle/sandboxes/docker';
import { claudeCode } from '@ai-hero/sandcastle';
import path from 'node:path';
import { createActivities } from '#lib/activities';
import * as registry from '#lib/registry';
import { initOwnership } from '#lib/reaper';
import type { ImplementReport } from '#lib/schemas';

const repoUrl = process.argv[2];
if (!repoUrl) {
  console.error('Usage: npm run drill:agent -- <repo-path>');
  process.exit(1);
}

initOwnership(path.resolve('./logs'));

const activities = createActivities({
  agent: claudeCode(process.env.AGENT_MODEL ?? 'claude-sonnet-4-6', {
    permissionMode: 'bypassPermissions',
  }),
  sandbox: docker({
    imageName: process.env.SANDCASTLE_IMAGE ?? 'sdlc-agent:latest',
    env: {
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? '',
      GH_TOKEN: process.env.GH_TOKEN ?? '',
    },
  }),
  repoRoot: path.resolve('./worktrees'),
  logRoot: path.resolve('./logs'),
});

const branch = `agent/drill-${Date.now()}`;
let heartbeats = 0;
let lastCheckpoint: unknown;

/**
 * Run one activity in a fresh mock context, capturing its heartbeats.
 * `MockActivityEnvironment.run()` is untyped, so the generic is applied here
 * once rather than casting at every call site.
 */
async function runActivity<T>(fn: () => Promise<T>): Promise<T> {
  const e = new MockActivityEnvironment();
  e.on('heartbeat', (details) => {
    heartbeats++;
    lastCheckpoint = details;
  });
  return (await e.run(fn)) as T;
}

console.log(`repo   : ${repoUrl}`);
console.log(`branch : ${branch}\n`);

let workspaceId: string | undefined;
try {
  // ---- provision -----------------------------------------------------------
  console.log('[1/5] provisioning sandbox…');
  const handle = await runActivity(() => activities.provisionWorkspace({ repoUrl, branch }));
  workspaceId = handle.workspaceId;
  console.log(`      workspace ${handle.workspaceId} on ${handle.branch}`);
  console.log(`      pinned queue ${handle.taskQueue}\n`);

  // ---- confirm the failing test --------------------------------------------
  console.log('[2/5] running tests BEFORE the agent (expected: fail)…');
  const before = await runActivity(() =>
    activities.execInSandbox({ workspaceId: handle.workspaceId, command: 'npm test' }),
  );
  console.log(`      exit ${before.exitCode} — ${before.exitCode === 0 ? 'PASSED (unexpected)' : 'failed as expected'}\n`);

  // ---- the agent -----------------------------------------------------------
  console.log('[3/5] running the agent (this is the slow part)…');
  const started = Date.now();
  const run = await runActivity(() =>
    activities.runAgent({
      workspaceId: handle.workspaceId,
      promptFile: 'prompts/implement-issue.md',
      promptArgs: {
        ISSUE_NUMBER: 1,
        ISSUE_TITLE: 'sum() subtracts instead of adding',
        ISSUE_BODY: 'sum(2,3) should return 5 but returns -1. Fix sum() in sum.js.',
        PREVIOUS_FAILURE: '',
      },
      output: { tag: 'report', schemaName: 'implementReport' },
    }),
  );
  const elapsed = Math.round((Date.now() - started) / 1000);

  console.log(`      done in ${elapsed}s`);
  console.log(`      commits   : ${run.commitShas.join(', ') || '(none)'}`);
  console.log(`      sessionId : ${run.sessionId ?? '(none)'}`);
  console.log(`      signal    : ${run.completionSignal ?? '(none)'}`);
  console.log(`      log       : ${run.logPath}`);

  const report = run.output as ImplementReport | undefined;
  console.log(`      report    : ${report ? JSON.stringify(report, null, 8) : '(none)'}\n`);

  // ---- verify --------------------------------------------------------------
  console.log('[4/5] running tests AFTER the agent…');
  const after = await runActivity(() =>
    activities.execInSandbox({ workspaceId: handle.workspaceId, command: 'npm test' }),
  );
  console.log(`      exit ${after.exitCode} — ${after.exitCode === 0 ? 'PASSED' : 'still failing'}\n`);

  // ---- seam report ---------------------------------------------------------
  console.log('[5/5] seam verification');
  console.log(`      seam 2 (liveness) : ${heartbeats} heartbeats emitted`);
  console.log(`      last checkpoint   : ${JSON.stringify(lastCheckpoint)}`);
  console.log(`      seam 3 (resume)   : sessionId ${run.sessionId ? 'captured' : 'MISSING'}`);
  console.log(`      seam 4 (typed)    : report ${report ? 'extracted + validated' : 'MISSING'}`);
  console.log(`      invariant 1       : ${run.commitShas.length} commit(s) on ${branch}`);
  console.log(
    `      invariant 3       : result payload ${Buffer.byteLength(JSON.stringify(run))} bytes (limit 65536)`,
  );

  const ok = after.exitCode === 0 && run.commitShas.length > 0 && !!report;
  console.log(`\n${ok ? 'DRILL PASSED' : 'DRILL INCOMPLETE — see above'}`);
  process.exitCode = ok ? 0 : 1;
} finally {
  if (workspaceId) {
    console.log('\ncleaning up…');
    await registry.remove(workspaceId).catch(() => {});
  }
  await registry.closeAll().catch(() => {});
}
