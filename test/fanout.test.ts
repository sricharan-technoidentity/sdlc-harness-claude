/**
 * Fleet remediation: fan-out, the cheap pre-check, and partial failure.
 *
 * Child workflows are registered in the same bundle, so the parent really does
 * spawn children here — only the activities are mocked.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Activities } from '#lib/activities';
import type { ExecInput } from '#lib/types';

const workflowsPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../src/example/workflows.ts',
);
const TASK_QUEUE = 'fleet-test';

let env: TestWorkflowEnvironment;
beforeAll(async () => {
  env = await TestWorkflowEnvironment.createTimeSkipping();
}, 180_000);
afterAll(async () => {
  await env?.teardown();
});

const advisory = {
  id: 'GHSA-TEST-0001',
  package: 'lodash',
  vulnerableRange: '< 4.17.21',
  fixedVersion: '4.17.21',
};

interface FleetMockOptions {
  /** Repos whose manifests mention the package. Others report not-affected. */
  affected: string[];
  /** Repos whose test suite never goes green. */
  brokenTests?: string[];
  requiredCodeChanges?: boolean;
}

function mockActivities(options: FleetMockOptions): Activities {
  let agentRuns = 0;
  const workspaceRepo = new Map<string, string>();

  return {
    async ping(label: string) {
      return label;
    },
    // §6.1: A2 carries the repo identity and decides placement; A3 is where a
    // workspace id first exists, so the repo mapping is completed there.
    async prepareRepo(input: { repoUrl: string }) {
      return { repoPath: input.repoUrl, taskQueue: TASK_QUEUE, defaultBranch: 'main' };
    },
    async createWorktree(input: { repoPath: string; branch: string }) {
      const workspaceId = `ws-${workspaceRepo.size}`;
      workspaceRepo.set(workspaceId, input.repoPath);
      return {
        workspaceId,
        worktreePath: `/worktrees/${workspaceId}`,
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
    async stopContainer() {
      return { stopped: true };
    },
    async removeWorktree() {
      return {};
    },
    async unregisterWorkspace() {},
    async execInSandbox(input: ExecInput) {
      const repo = workspaceRepo.get(input.workspaceId) ?? '';

      // The advisory pre-check: grep the manifests.
      if (input.command.includes('grep')) {
        const affected = options.affected.includes(repo);
        return {
          exitCode: affected ? 0 : 1,
          tail: affected ? 'package.json:3: "lodash": "4.17.20"' : '',
          logPath: '/tmp/x.log',
        };
      }

      // Otherwise it is the test suite.
      const broken = options.brokenTests?.includes(repo) ?? false;
      return {
        exitCode: broken ? 1 : 0,
        tail: broken ? 'AssertionError' : 'ok',
        logPath: '/tmp/x.log',
      };
    },
    // B1 + B4. The agent-run counter lives here because invokeAgent is the step
    // that actually costs something — the whole point of the pre-check is to
    // avoid reaching it.
    async renderPrompt(input: { iteration: number }) {
      return {
        promptPath: `/home/agent/workspace/.sdlc/prompt-${input.iteration}.md`,
        promptBytes: 512,
      };
    },
    async invokeAgent() {
      agentRuns++;
      return {
        exitCode: 0,
        completionSignal: '<promise>COMPLETE</promise>',
        sessionId: `session-${agentRuns}`,
        logPath: '/tmp/agent.log',
        linesSeen: 9,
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
      return {
        output: {
          summary: 'Bumped lodash to the fixed version.',
          filesChanged: ['package.json'],
          fromVersion: '4.17.20',
          toVersion: '4.17.21',
          requiredCodeChanges: options.requiredCodeChanges ?? false,
        },
      };
    },
    async collectCommits() {
      return { commitShas: ['abc1234'], baseRef: 'main' };
    },
    // C1-C4, local mode.
    async detectPublishBase() {
      return { baseRef: 'main', commitShas: ['abc1234'] };
    },
    async checkRemote() {
      return { hasRemote: false, isGitHub: false };
    },
    async pushBranch() {
      return { pushed: true };
    },
    async openPullRequest() {
      return { prUrl: undefined, prNumber: undefined };
    },
    // Exposed so tests can assert on agent invocations.
    __agentRuns: () => agentRuns,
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

const A = '/repos/svc-payments';
const B = '/repos/svc-notifications';
const C = '/repos/svc-ledger';

describe('remediateFleet', () => {
  it('patches affected repos and skips the rest', async () => {
    const activities = mockActivities({ affected: [A, C] });

    const result = await withWorker(activities, () =>
      env.client.workflow.execute('remediateFleet', {
        args: [{ repos: [A, B, C], advisory, autoApproveManifestOnly: true }],
        taskQueue: TASK_QUEUE,
        workflowId: `fleet-ok-${Date.now()}`,
      }),
    );

    expect(result.patched.sort()).toEqual([A, C].sort());
    expect(result.notAffected).toEqual([B]);
    expect(result.needsAttention).toEqual([]);
  }, 120_000);

  it('does not invoke an agent for unaffected repos', async () => {
    // The whole point of the cheap pre-check: in a real fleet most repos are
    // not affected, and an agent run costs orders of magnitude more than a grep.
    const activities = mockActivities({ affected: [A] });

    await withWorker(activities, () =>
      env.client.workflow.execute('remediateFleet', {
        args: [{ repos: [A, B, C], advisory, autoApproveManifestOnly: true }],
        taskQueue: TASK_QUEUE,
        workflowId: `fleet-cheap-${Date.now()}`,
      }),
    );

    expect((activities as unknown as { __agentRuns: () => number }).__agentRuns()).toBe(1);
  }, 120_000);

  it('reports partial failure instead of losing the batch', async () => {
    // One repo whose tests never pass. The other two must still be reported.
    const activities = mockActivities({ affected: [A, C], brokenTests: [C] });

    const result = await withWorker(activities, () =>
      env.client.workflow.execute('remediateFleet', {
        args: [{ repos: [A, B, C], advisory, autoApproveManifestOnly: true }],
        taskQueue: TASK_QUEUE,
        workflowId: `fleet-partial-${Date.now()}`,
      }),
    );

    expect(result.patched).toEqual([A]);
    expect(result.notAffected).toEqual([B]);
    expect(result.needsAttention).toHaveLength(1);
    expect(result.needsAttention[0]!.repoUrl).toBe(C);
    expect(result.summary.succeeded).toBe(2);
    expect(result.summary.failed).toBe(1);
  }, 120_000);

  it('gates on approval when the bump required source changes', async () => {
    // Risk-proportionate: a manifest-only bump auto-approves, but anything
    // touching source must wait for a human.
    const activities = mockActivities({ affected: [A], requiredCodeChanges: true });

    const result = await withWorker(activities, () =>
      env.client.workflow.execute('remediateFleet', {
        args: [
          {
            repos: [A],
            advisory,
            autoApproveManifestOnly: true,
            // Short timeout so the test proves gating without waiting.
          },
        ],
        taskQueue: TASK_QUEUE,
        workflowId: `fleet-gate-${Date.now()}`,
      }),
    );

    expect(result.patched).toEqual([]);
    expect(result.needsAttention).toHaveLength(1);
    expect(result.needsAttention[0]!.reason).toMatch(/no reviewer responded/i);
  }, 120_000);

  it('handles an empty fleet without spawning anything', async () => {
    const activities = mockActivities({ affected: [] });

    const result = await withWorker(activities, () =>
      env.client.workflow.execute('remediateFleet', {
        args: [{ repos: [], advisory }],
        taskQueue: TASK_QUEUE,
        workflowId: `fleet-empty-${Date.now()}`,
      }),
    );

    expect(result.summary.total).toBe(0);
    expect(result.patched).toEqual([]);
  }, 120_000);
});
