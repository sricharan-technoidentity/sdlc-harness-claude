/**
 * Seam 3: does resume actually continue the agent's conversation?
 *
 * This is the POC's most novel claim, so it needs a decisive test rather than
 * "the code path ran". The design:
 *
 *   run 1 — tell the agent a random number, capture its sessionId (B5)
 *   run 2 — resolve + restore that session (B2/B3) and ask what the number was
 *
 * If run 2 recalls a number nothing in its prompt contains, the conversation
 * genuinely continued. If it says NONE, resume silently started a fresh
 * conversation — which would look like success in every other respect.
 *
 * The two runs use SEPARATE containers, which is the part that matters. A
 * session that survives only because the container never went away proves
 * nothing; B5 has to get the store out and B3 has to put it back.
 *
 *   npm run drill:resume -- <repo-path>
 *
 * WHAT THIS PROVES, AND WHAT IT DOES NOT. Against the real Kiro CLI it proves
 * resume works. Against scripts/dummy-kiro.mjs (AGENT_BIN_MOUNT) it proves the
 * capture/restore PLUMBING works against the store contract in
 * runtime/session.ts — a contract that is assumed, not measured, because no
 * authenticated Kiro run has ever been captured. Read a green result here
 * accordingly.
 */
import { MockActivityEnvironment } from '@temporalio/testing';
import path from 'node:path';
import { createActivities } from '#lib/activities';
import { kiro } from '#lib/runtime/agents/kiro';
import * as registry from '#lib/registry';
import type { ImplementReport } from '#lib/schemas';

const repoUrl = process.argv[2];
if (!repoUrl) {
  console.error('Usage: npm run drill:resume -- <repo-path>');
  process.exit(1);
}

const agentBinMount = process.env.AGENT_BIN_MOUNT?.trim();

const activities = createActivities({
  agentRunner: kiro({ effort: process.env.AGENT_EFFORT, model: process.env.AGENT_MODEL }),
  repoRoot: path.resolve(process.env.WORKTREE_ROOT ?? './worktrees'),
  logRoot: path.resolve(process.env.AGENT_LOG_ROOT ?? './logs'),
  image: process.env.AGENT_IMAGE ?? 'sdlc-agent:latest',
  containerEnv: { KIRO_API_KEY: process.env.KIRO_API_KEY, GH_TOKEN: process.env.GH_TOKEN },
  containerMounts: agentBinMount
    ? [{ source: agentBinMount, target: '/usr/local/bin/kiro-cli', readOnly: true }]
    : undefined,
  containerUser:
    process.getuid && process.getgid ? { uid: process.getuid(), gid: process.getgid() } : undefined,
});

async function runActivity<T>(fn: () => Promise<T>, heartbeatDetails?: unknown, attempt = 1): Promise<T> {
  const env = new MockActivityEnvironment({ heartbeatDetails, attempt });
  return (await env.run(fn)) as T;
}

/** Provision a fresh workspace: A2 -> A5. */
async function provision(branch: string) {
  const repo = await runActivity(() => activities.prepareRepo({ repoUrl: repoUrl! }));
  const worktree = await runActivity(() =>
    activities.createWorktree({ repoPath: repo.repoPath, branch }),
  );
  await runActivity(() => activities.startContainer({ workspaceId: worktree.workspaceId }));
  await runActivity(() => activities.verifyWorkspace({ workspaceId: worktree.workspaceId }));
  return worktree.workspaceId;
}

async function teardown(workspaceId: string) {
  await activities.stopContainer(workspaceId).catch(() => {});
  await activities.removeWorktree({ workspaceId }).catch(() => {});
  await activities.unregisterWorkspace(workspaceId).catch(() => {});
}

// A number the model cannot plausibly produce by chance or infer from context.
const secret = String(Math.floor(100_000 + Math.random() * 899_999));
const branch = `agent/resume-drill-${Date.now()}`;

console.log(`secret : ${secret}`);
console.log(`branch : ${branch}`);
console.log(`agent  : ${agentBinMount ? `mounted from ${agentBinMount}` : 'from the image'}\n`);

let first: string | undefined;
let second: string | undefined;
try {
  // ---- run 1: tell it the number -------------------------------------------
  console.log('[1/4] run 1 — provisioning and telling the agent the number…');
  first = await provision(branch);

  const prompt1 = await runActivity(() =>
    activities.renderPrompt({
      workspaceId: first!,
      promptFile: 'prompts/drill-remember.md',
      promptArgs: { SECRET_NUMBER: secret },
      iteration: 1,
    }),
  );
  const run1 = await runActivity(() =>
    activities.invokeAgent({ workspaceId: first!, promptPath: prompt1.promptPath, iteration: 1 }),
  );
  console.log(`      sessionId : ${run1.sessionId ?? '(NONE — resume cannot work)'}`);

  // ---- B5: get the store out before the container dies ----------------------
  console.log('[2/4] capturing the session store (B5)…');
  const captured = await runActivity(() =>
    activities.captureSession({ workspaceId: first!, expectedSessionId: run1.sessionId }),
  );
  console.log(`      captured  : ${captured.sessionFilePath ?? '(nothing)'}`);

  // Destroy the container. Anything that survives now survived on purpose.
  await teardown(first);
  const firstWorkspace = first;
  first = undefined;
  console.log(`      workspace ${firstWorkspace} torn down\n`);

  if (!captured.sessionId) {
    console.log('DRILL FAILED — no session captured, so there is nothing to restore.');
    process.exitCode = 1;
  } else {
    // ---- run 2: a NEW container, resuming that session ----------------------
    console.log('[3/4] run 2 — fresh container, resolving + restoring the session (B2/B3)…');
    second = await provision(`${branch}-b`);

    const resolved = await runActivity(() =>
      activities.resolveResumeSession({
        workspaceId: second!,
        requestedSessionId: captured.sessionId,
      }),
    );
    console.log(`      B2 source : ${resolved.source}`);

    if (resolved.sessionId) {
      const restored = await runActivity(() =>
        activities.restoreSession({ workspaceId: second!, sessionId: resolved.sessionId! }),
      );
      console.log(`      B3 wrote  : ${restored.sessionFilePath}`);
    }

    const prompt2 = await runActivity(() =>
      activities.renderPrompt({
        workspaceId: second!,
        promptFile: 'prompts/drill-recall.md',
        iteration: 2,
      }),
    );
    const run2 = await runActivity(
      () =>
        activities.invokeAgent({
          workspaceId: second!,
          promptPath: prompt2.promptPath,
          sessionId: resolved.sessionId,
          iteration: 2,
        }),
      // Exactly how a retry receives it: through heartbeat details, not an argument.
      { sessionId: captured.sessionId, iteration: 1, commitCount: 0, updatedAt: Date.now() },
      2, // attempt 2 — the retry path
    );

    const report = await runActivity(() =>
      activities.extractReport({
        logPath: run2.logPath,
        tag: 'report',
        schemaName: 'implementReport',
      }),
    ).catch(() => undefined);

    const recalled = (report?.output as ImplementReport | undefined)?.summary ?? '';
    console.log(`      recalled  : ${recalled}\n`);

    console.log('[4/4] verdict');
    const remembered = recalled.includes(secret);
    console.log(`      secret told in run 1      : ${secret}`);
    console.log(`      present in run 2's answer : ${remembered}`);
    console.log(`      run 2 prompt contained it : false (prompts/drill-recall.md has no number)`);
    console.log(`      separate containers       : true`);
    console.log(
      `\n${remembered ? 'DRILL PASSED — the conversation continued across two containers.' : 'DRILL FAILED — resume started a fresh conversation.'}`,
    );
    process.exitCode = remembered ? 0 : 1;
  }
} finally {
  if (first) await teardown(first);
  if (second) await teardown(second);
  await registry.closeAll().catch(() => {});
}
