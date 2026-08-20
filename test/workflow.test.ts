/**
 * Workflow logic — no Docker, no Cloud, no real agent.
 *
 * `TestWorkflowEnvironment` runs a local time-skipping test server, so the
 * 7-day approval gate is exercised in milliseconds. Activities are mocked,
 * which is the point: the workflow's decisions (retry, gate, recover) are what
 * we want under test, not sandcastle.
 *
 * One subtlety worth knowing before reading the mocks: `withWorkspace` pins
 * follow-up activities to the queue that `provisionWorkspace` RETURNS. The
 * mock therefore has to return the queue the test worker is actually listening
 * on, or the pinned calls go nowhere and the test hangs.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { ApplicationFailure } from '@temporalio/common';
import { WorkflowFailedError } from '@temporalio/client';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { approveSignal, statusQuery } from '../src/example/workflows.js';
import type { Activities } from '#lib/activities';

const workflowsPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../src/example/workflows.ts',
);

const TASK_QUEUE = 'test';

let env: TestWorkflowEnvironment;

beforeAll(async () => {
  env = await TestWorkflowEnvironment.createTimeSkipping();

  // issueToPr upserts search attributes at every stage transition.
  // Upserting a key the namespace does not know is not a soft failure — it
  // fails the workflow task, which retries forever and hangs the test rather
  // than failing it. The dev server gets these from `npm run temporal:setup`;
  // the test server needs them registered here.
  await env.client.connection.operatorService
    .addSearchAttributes({
      namespace: 'default',
      searchAttributes: {
        SdlcRepo: 2, // KEYWORD
        SdlcBranch: 2,
        SdlcStage: 2,
        SdlcIssueNumber: 3, // INT
      },
    })
    .catch(() => {
      // Already registered, or a server build that ships them. Either is fine.
    });
}, 120_000);

afterAll(async () => {
  await env?.teardown();
});

interface MockOptions {
  /** Exit codes returned by successive `execInSandbox` calls. */
  testExitCodes?: number[];
  /** Fail this many provision attempts with SandboxLostError first. */
  loseSandboxOnce?: boolean;
  /** Branch state at publish time, when it differs from what was approved. */
  publishCommitShas?: string[];
  onPublish?: () => void;
  /** The arguments B1 was asked to render with, per iteration. */
  onRenderPrompt?: (args: Record<string, unknown> | undefined) => void;
}

function mockActivities(options: MockOptions = {}): Activities {
  const exitCodes = [...(options.testExitCodes ?? [0])];
  let provisions = 0;
  let execs = 0;

  return {
    async ping(label: string) {
      return `${label} (mock)`;
    },
    // Provisioning is four activities now. A2 is the one that decides
    // placement, so it is still the mock that must return the queue the test
    // Worker polls — otherwise the pinned calls go nowhere and the test hangs.
    async prepareRepo(input: { repoUrl: string }) {
      provisions++;
      return { repoPath: input.repoUrl, taskQueue: TASK_QUEUE, defaultBranch: 'main' };
    },
    async createWorktree(input: { repoPath: string; branch: string }) {
      return {
        workspaceId: `ws-${provisions}`,
        worktreePath: `/worktrees/ws-${provisions}`,
        branch: input.branch,
        baseRef: 'main',
      };
    },
    async startContainer() {
      return { containerId: 'abc123def456', containerWorkdir: '/home/agent/workspace' };
    },
    async verifyWorkspace() {
      return {
        podmanVersion: 'running',
        gitVersion: 'git version 2.43.0',
        uidGidOk: true,
        containerUser: '1000:1000',
      };
    },
    // Teardown is three activities, split for observability only.
    async stopContainer() {
      return { stopped: true };
    },
    async removeWorktree() {
      return {};
    },
    async unregisterWorkspace() {},
    async execInSandbox() {
      // Simulate the holding worker dying part-way through the first workspace.
      if (options.loseSandboxOnce && provisions === 1) {
        throw ApplicationFailure.create({
          type: 'SandboxLostError',
          message: 'worker gone',
          nonRetryable: true,
        });
      }
      const exitCode = exitCodes[execs++] ?? exitCodes.at(-1) ?? 0;
      return { exitCode, tail: exitCode === 0 ? 'ok' : 'AssertionError: expected 5', logPath: '/tmp/x.log' };
    },
    // B1 + B4. runIteration composes them workflow-side.
    async renderPrompt(input: { iteration: number; promptArgs?: Record<string, unknown> }) {
      options.onRenderPrompt?.(input.promptArgs);
      return {
        promptPath: `/home/agent/workspace/.sdlc/prompt-${input.iteration}.md`,
        promptBytes: 512,
      };
    },
    async invokeAgent() {
      return {
        exitCode: 0,
        completionSignal: '<promise>COMPLETE</promise>',
        sessionId: 'session-1',
        logPath: '/tmp/agent.log',
        linesSeen: 12,
      };
    },
    // B2 / B3 / B5 — the session chain.
    async resolveResumeSession(input: { requestedSessionId?: string }) {
      return input.requestedSessionId
        ? { sessionId: input.requestedSessionId, source: 'input' }
        : { source: 'none' };
    },
    async restoreSession(input: { sessionId: string }) {
      return { sessionFilePath: `/home/agent/.kiro/sessions/${input.sessionId}.json` };
    },
    async captureSession(input: { expectedSessionId?: string }) {
      return input.expectedSessionId
        ? {
            sessionId: input.expectedSessionId,
            sessionFilePath: `/logs/sessions/${input.expectedSessionId}.json`,
          }
        : {};
    },
    // B6 + B7.
    async extractReport() {
      return { output: { summary: 'fixed', filesChanged: ['sum.js'], testsPass: true } };
    },
    async collectCommits() {
      return { commitShas: ['abc1234'], baseRef: 'main' };
    },
    // C1-C4. No remote, so this is the local-mode path — the same shape the old
    // publishBranch mock returned.
    async detectPublishBase() {
      return { baseRef: 'main', commitShas: options.publishCommitShas ?? ['abc1234'] };
    },
    async checkRemote() {
      options.onPublish?.();
      return { hasRemote: false, isGitHub: false };
    },
    async pushBranch() {
      return { pushed: true };
    },
    async openPullRequest() {
      return { prUrl: undefined, prNumber: undefined };
    },
  } as unknown as Activities;
}

async function withWorker<T>(activities: Activities, body: () => Promise<T>): Promise<T> {
  const worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: TASK_QUEUE,
    workflowsPath,
    activities,
  });
  return worker.runUntil(body());
}

const baseInput = {
  repoUrl: '/tmp/demo',
  issueNumber: 1,
  issueTitle: 'sum() subtracts instead of adding',
};

describe('issueToPr', () => {
  it('publishes when tests pass first time and a reviewer approves', async () => {
    let published = false;
    const activities = mockActivities({ testExitCodes: [0], onPublish: () => (published = true) });

    const result = await withWorker(activities, async () => {
      const handle = await env.client.workflow.start('issueToPr', {
        args: [baseInput],
        taskQueue: TASK_QUEUE,
        workflowId: `ok-${Date.now()}`,
      });
      await handle.signal(approveSignal, { approved: true, reviewer: 'alice' });
      return handle.result();
    });

    expect(result.attempts).toBe(1);
    expect(result.publish.mode).toBe('local');
    expect(published).toBe(true);
  }, 60_000);

  /**
   * Both shipped prompts open with "you are working on branch
   * `{{SOURCE_BRANCH}}`", and nothing ever supplied it. `substitute` leaves an
   * unmatched placeholder standing, so every agent run read the literal text —
   * silently, because the worktree is already checked out on the branch. The
   * core supplies it now, which is why this asserts on the core's argument
   * rather than on either pipeline.
   */
  it('tells the agent which branch it is on', async () => {
    const rendered: (Record<string, unknown> | undefined)[] = [];
    const activities = mockActivities({ onRenderPrompt: (args) => rendered.push(args) });

    const workflowId = `branch-${Date.now()}`;
    await withWorker(activities, async () => {
      const handle = await env.client.workflow.start('issueToPr', {
        args: [baseInput],
        taskQueue: TASK_QUEUE,
        workflowId,
      });
      await handle.signal(approveSignal, { approved: true });
      return handle.result();
    });

    expect(rendered).toHaveLength(1);
    expect(rendered[0]?.SOURCE_BRANCH).toBe(`agent/issue-1-${workflowId}`);
  }, 60_000);

  it('feeds the failure back and retries, succeeding on the second attempt', async () => {
    // First test run fails, second passes.
    const activities = mockActivities({ testExitCodes: [1, 0] });

    const result = await withWorker(activities, async () => {
      const handle = await env.client.workflow.start('issueToPr', {
        args: [baseInput],
        taskQueue: TASK_QUEUE,
        workflowId: `retry-${Date.now()}`,
      });
      await handle.signal(approveSignal, { approved: true });
      return handle.result();
    });

    expect(result.attempts).toBe(2);
  }, 60_000);

  it('gives up after maxAttempts rather than looping forever', async () => {
    const activities = mockActivities({ testExitCodes: [1, 1, 1] });

    const error = await withWorker(activities, async () =>
      env.client.workflow
        .execute('issueToPr', {
          args: [{ ...baseInput, maxAttempts: 3 }],
          taskQueue: TASK_QUEUE,
          workflowId: `giveup-${Date.now()}`,
        })
        .catch((e) => e),
    );

    expect(error).toBeInstanceOf(WorkflowFailedError);
    expect(String(error.cause?.message)).toMatch(/still failing after 3 attempts/i);
  }, 60_000);

  it('never publishes when the reviewer rejects', async () => {
    let published = false;
    const activities = mockActivities({ onPublish: () => (published = true) });

    const error = await withWorker(activities, async () => {
      const handle = await env.client.workflow.start('issueToPr', {
        args: [baseInput],
        taskQueue: TASK_QUEUE,
        workflowId: `reject-${Date.now()}`,
      });
      await handle.signal(approveSignal, { approved: false, reviewer: 'bob' });
      return handle.result().catch((e) => e);
    });

    expect(String(error.cause?.message)).toMatch(/rejected by bob/i);
    expect(published).toBe(false);
  }, 60_000);

  it('times out the approval gate — 7 days skipped in milliseconds', async () => {
    // The whole reason for a time-skipping environment: this assertion would
    // otherwise take a week.
    const activities = mockActivities();

    const error = await withWorker(activities, async () =>
      env.client.workflow
        .execute('issueToPr', {
          args: [{ ...baseInput, approvalTimeout: '7 days' }],
          taskQueue: TASK_QUEUE,
          workflowId: `timeout-${Date.now()}`,
        })
        .catch((e) => e),
    );

    expect(String(error.cause?.message)).toMatch(/no reviewer responded/i);
  }, 60_000);

  it('re-provisions on a new worker when the holding worker dies', async () => {
    // The recovery path proven live against real infrastructure, pinned down
    // here as a fast test.
    const activities = mockActivities({ loseSandboxOnce: true, testExitCodes: [0] });

    const result = await withWorker(activities, async () => {
      const handle = await env.client.workflow.start('issueToPr', {
        args: [baseInput],
        taskQueue: TASK_QUEUE,
        workflowId: `recover-${Date.now()}`,
      });
      await handle.signal(approveSignal, { approved: true });
      return handle.result();
    });

    expect(result.branch).toContain('agent/issue-1');
  }, 60_000);

  it('refuses to publish commits the reviewer never approved', async () => {
    // Recovery re-invokes the workspace callback, and the gate
    // lives inside it — so a worker lost after approval re-runs the agent and
    // reaches publish with a branch the reviewer never saw. Here the branch
    // holds different commits at publish time than collectCommits reported.
    let published = false;
    const activities = mockActivities({
      testExitCodes: [0],
      publishCommitShas: ['deadbee'],
      onPublish: () => (published = true),
    });

    const error = await withWorker(activities, async () => {
      const handle = await env.client.workflow.start('issueToPr', {
        args: [baseInput],
        taskQueue: TASK_QUEUE,
        workflowId: `mismatch-${Date.now()}`,
      });
      await handle.signal(approveSignal, { approved: true });
      return handle.result().catch((e) => e);
    });

    expect(error).toBeInstanceOf(WorkflowFailedError);
    expect(String(error.cause?.message)).toMatch(/no longer holds the commits that were approved/i);
    expect(published).toBe(false);
  }, 60_000);

  it('exposes live progress via the status query', async () => {
    const activities = mockActivities({ testExitCodes: [0] });

    await withWorker(activities, async () => {
      const handle = await env.client.workflow.start('issueToPr', {
        args: [baseInput],
        taskQueue: TASK_QUEUE,
        workflowId: `status-${Date.now()}`,
      });

      // Queries read state without appending to history, so polling here is
      // free — unlike signals, which are permanent audit records.
      let status = await handle.query(statusQuery);
      while (status.stage !== 'awaiting-approval') {
        status = await handle.query(statusQuery);
      }
      expect(status.testsPassing).toBe(true);
      // Restored with B6: runIteration extracts the tagged block again.
      expect(status.report?.summary).toBe('fixed');

      await handle.signal(approveSignal, { approved: true });
      await handle.result();
    });
  }, 60_000);
});
