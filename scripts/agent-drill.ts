/**
 * End-to-end drill for the agent path, WITHOUT a Temporal server.
 *
 * `MockActivityEnvironment` provides a real `Context.current()` — heartbeat,
 * cancellationSignal, info.heartbeatDetails — while running the actual activity
 * code against real Podman and a real agent binary. So this exercises the seams
 * and the workspace lifecycle even when the Temporal server is unreachable.
 *
 *   npm run drill:agent -- /path/to/repo
 *
 * Requires: podman, sdlc-agent:latest built, WORKTREE_ROOT on a Linux-native
 * filesystem (see docs/phase0-findings.md).
 *
 * NOTE ON IMPORTS: this file imports nothing from @ai-hero/sandcastle, and that
 * is the phase 2 gate rather than an accident. The drill exercises A2-A5, B1, B4
 * and D1-D3 — the whole run path — so if any of it still reached for Sandcastle,
 * this file could not compile without it.
 *
 * AGENT_BIN_MOUNT lets the drill supply an agent binary the image does not ship
 * (scripts/dummy-kiro.mjs while real Kiro credentials are unavailable). Point it
 * at an executable and it is mounted as /usr/local/bin/kiro-cli.
 */
import { MockActivityEnvironment } from '@temporalio/testing';
import path from 'node:path';
import { createActivities } from '#lib/activities';
import { kiro } from '#lib/runtime/agents/kiro';
import * as registry from '#lib/registry';

const repoUrl = process.argv[2];
if (!repoUrl) {
  console.error('Usage: npm run drill:agent -- <repo-path>');
  process.exit(1);
}

const agentBinMount = process.env.AGENT_BIN_MOUNT?.trim();

const activities = createActivities({
  agentRunner: kiro({
    effort: process.env.AGENT_EFFORT,
    model: process.env.AGENT_MODEL,
  }),
  repoRoot: path.resolve(process.env.WORKTREE_ROOT ?? './worktrees'),
  logRoot: path.resolve(process.env.AGENT_LOG_ROOT ?? './logs'),
  image: process.env.AGENT_IMAGE ?? 'sdlc-agent:latest',
  containerEnv: {
    KIRO_API_KEY: process.env.KIRO_API_KEY,
    GH_TOKEN: process.env.GH_TOKEN,
  },
  containerMounts: agentBinMount
    ? [{ source: agentBinMount, target: '/usr/local/bin/kiro-cli', readOnly: true }]
    : undefined,
  containerUser:
    process.getuid && process.getgid ? { uid: process.getuid(), gid: process.getgid() } : undefined,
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
console.log(`branch : ${branch}`);
console.log(`agent  : ${agentBinMount ? `mounted from ${agentBinMount}` : 'from the image'}\n`);

let workspaceId: string | undefined;
try {
  // ---- provision (A2-A5) ---------------------------------------------------
  console.log('[1/6] preparing repo + worktree + container…');
  const repo = await runActivity(() => activities.prepareRepo({ repoUrl }));
  const worktree = await runActivity(() =>
    activities.createWorktree({ repoPath: repo.repoPath, branch }),
  );
  workspaceId = worktree.workspaceId;
  await runActivity(() => activities.startContainer({ workspaceId: worktree.workspaceId }));
  const verified = await runActivity(() =>
    activities.verifyWorkspace({ workspaceId: worktree.workspaceId }),
  );
  console.log(`      workspace ${worktree.workspaceId} on ${worktree.branch}`);
  console.log(`      pinned queue ${repo.taskQueue}`);
  console.log(`      ${verified.gitVersion}, container user ${verified.containerUser}\n`);

  // ---- confirm the failing test --------------------------------------------
  console.log('[2/6] running tests BEFORE the agent (expected: fail)…');
  const before = await runActivity(() =>
    activities.execInSandbox({ workspaceId: worktree.workspaceId, command: 'npm test' }),
  );
  console.log(
    `      exit ${before.exitCode} — ${before.exitCode === 0 ? 'PASSED (unexpected)' : 'failed as expected'}\n`,
  );

  // ---- B1: render the prompt -----------------------------------------------
  console.log('[3/6] rendering the prompt…');
  const prompt = await runActivity(() =>
    activities.renderPrompt({
      workspaceId: worktree.workspaceId,
      promptFile: 'prompts/implement-issue.md',
      promptArgs: {
        ISSUE_NUMBER: 1,
        ISSUE_TITLE: 'sum() subtracts instead of adding',
        ISSUE_BODY: 'sum(2,3) should return 5 but returns -1. Fix sum() in sum.js.',
        PREVIOUS_FAILURE: '',
      },
      iteration: 1,
    }),
  );
  console.log(`      ${prompt.promptPath} (${prompt.promptBytes} bytes)\n`);

  // ---- B4: the agent -------------------------------------------------------
  console.log('[4/6] running the agent (this is the slow part)…');
  const started = Date.now();
  const run = await runActivity(() =>
    activities.invokeAgent({
      workspaceId: worktree.workspaceId,
      promptPath: prompt.promptPath,
      iteration: 1,
    }),
  );
  const elapsed = Math.round((Date.now() - started) / 1000);

  console.log(`      done in ${elapsed}s`);
  console.log(`      exit      : ${run.exitCode}`);
  console.log(`      sessionId : ${run.sessionId ?? '(none)'}`);
  console.log(`      signal    : ${run.completionSignal ?? '(none)'}`);
  console.log(`      lines     : ${run.linesSeen}`);
  console.log(`      log       : ${run.logPath}\n`);

  // ---- verify --------------------------------------------------------------
  console.log('[5/6] running tests AFTER the agent…');
  const after = await runActivity(() =>
    activities.execInSandbox({ workspaceId: worktree.workspaceId, command: 'npm test' }),
  );
  console.log(`      exit ${after.exitCode} — ${after.exitCode === 0 ? 'PASSED' : 'still failing'}\n`);

  // ---- seam report ---------------------------------------------------------
  console.log('[6/6] seam verification');
  console.log(`      liveness   : ${heartbeats} heartbeats emitted`);
  console.log(`      checkpoint : ${JSON.stringify(lastCheckpoint)}`);
  console.log(`      resume     : sessionId ${run.sessionId ? 'captured' : 'MISSING'}`);
  console.log(`      completion : ${run.completionSignal ? 'token seen' : 'MISSING'}`);
  console.log(
    `      invariant 3: result payload ${Buffer.byteLength(JSON.stringify(run))} bytes (limit 65536)`,
  );

  const ok = run.exitCode === 0 && heartbeats > 0 && !!run.completionSignal;
  console.log(`\n${ok ? 'DRILL PASSED' : 'DRILL INCOMPLETE — see above'}`);
  process.exitCode = ok ? 0 : 1;
} finally {
  if (workspaceId) {
    console.log('\ncleaning up…');
    await activities.stopContainer(workspaceId).catch(() => {});
    await activities.removeWorktree({ workspaceId }).catch(() => {});
    await activities.unregisterWorkspace(workspaceId).catch(() => {});
  }
  await registry.closeAll().catch(() => {});
}
