/**
 * Seam 3: does `resumeSession` actually continue the agent's conversation?
 *
 * This is the POC's most novel claim, so it needs a decisive test rather than
 * "the code path ran". The design:
 *
 *   run 1 — tell the agent a random number, capture its sessionId
 *   run 2 — resume that session and ask what the number was
 *
 * If run 2 recalls a number nothing in its prompt contains, the conversation
 * genuinely continued. If it says NONE, resume silently started a fresh
 * conversation — which would look like success in every other respect.
 *
 *   npm run drill:resume -- <repo-path>
 */
import { MockActivityEnvironment } from '@temporalio/testing';
import { docker } from '@ai-hero/sandcastle/sandboxes/docker';
import { claudeCode } from '@ai-hero/sandcastle';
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


// This drill still exercises the SUPERSEDED Sandcastle path on purpose. Session
// capture, restore and locate-by-id are B2/B3/B5, which land in phase 3; until
// then Sandcastle is the only thing here that can resume a conversation, and
// pointing this at the first-party runner would test a resume that does not
// exist yet. Ported with the rest of the session work.
const activities = createActivities({
  agent: claudeCode(process.env.AGENT_MODEL ?? 'claude-sonnet-4-6', {
    permissionMode: 'bypassPermissions',
  }),
  sandbox: docker({
    imageName: process.env.SANDCASTLE_IMAGE ?? 'sdlc-agent:latest',
    env: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? '' },
  }),
  agentRunner: kiro(),
  repoRoot: path.resolve('./worktrees'),
  logRoot: path.resolve('./logs'),
});

async function runActivity<T>(fn: () => Promise<T>, heartbeatDetails?: unknown, attempt = 1): Promise<T> {
  const env = new MockActivityEnvironment({ heartbeatDetails, attempt });
  return (await env.run(fn)) as T;
}

// A number the model cannot plausibly produce by chance or infer from context.
const secret = String(Math.floor(100_000 + Math.random() * 899_999));
const branch = `agent/resume-drill-${Date.now()}`;

console.log(`secret : ${secret}`);
console.log(`branch : ${branch}\n`);

let workspaceId: string | undefined;
try {
  console.log('[1/3] provisioning…');
  const handle = await runActivity(() => activities.provisionWorkspace({ repoUrl, branch }));
  workspaceId = handle.workspaceId;

  console.log('[2/3] run 1 — telling the agent the number…');
  const first = await runActivity(() =>
    activities.runAgent({
      workspaceId: handle.workspaceId,
      promptFile: 'prompts/drill-remember.md',
      promptArgs: { SECRET_NUMBER: secret },
      output: { tag: 'report', schemaName: 'implementReport' },
    }),
  );
  console.log(`      sessionId : ${first.sessionId ?? '(NONE — resume cannot work)'}`);
  console.log(`      said      : ${(first.output as ImplementReport | undefined)?.summary}\n`);

  if (!first.sessionId) {
    console.log('DRILL FAILED — no sessionId captured, so there is nothing to resume.');
    process.exitCode = 1;
  } else {
    // Exactly how a retry receives it: through heartbeat details, not an argument.
    console.log('[3/3] run 2 — resuming that session via heartbeatDetails (as a retry would)…');
    const second = await runActivity(
      () =>
        activities.runAgent({
          workspaceId: handle.workspaceId,
          promptFile: 'prompts/drill-recall.md',
          output: { tag: 'report', schemaName: 'implementReport' },
        }),
      { sessionId: first.sessionId, iteration: 1, commitCount: 0, updatedAt: Date.now() },
      2, // attempt 2 — the retry path
    );

    const recalled = (second.output as ImplementReport | undefined)?.summary ?? '';
    console.log(`      sessionId : ${second.sessionId}`);
    console.log(`      recalled  : ${recalled}\n`);

    const remembered = recalled.includes(secret);
    console.log('verdict');
    console.log(`  secret told in run 1        : ${secret}`);
    console.log(`  present in run 2's answer   : ${remembered}`);
    console.log(`  run 2 prompt contained it   : false (prompts/drill-recall.md has no number)`);
    console.log(
      `\n${remembered ? 'DRILL PASSED — the conversation genuinely continued across runs.' : 'DRILL FAILED — resume started a fresh conversation.'}`,
    );
    process.exitCode = remembered ? 0 : 1;
  }
} finally {
  if (workspaceId) await registry.teardown(workspaceId).catch(() => {});
  await registry.closeAll().catch(() => {});
}
