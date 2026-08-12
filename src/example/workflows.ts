/**
 * Example workflows.
 *
 * This file is the bundler entry point (`workflowsPath`), so it also proves the
 * `#lib/*` boundary resolves through Temporal's webpack.
 *
 * `lib/` knows nothing about issues or PRs — all of that lives here. Someone
 * wanting a different pipeline replaces this file and keeps `lib/` untouched.
 */
import {
  ApplicationFailure,
  condition,
  defineQuery,
  defineSignal,
  log,
  setHandler,
  sleep,
  workflowInfo,
} from '@temporalio/workflow';
import { sharedActivities, withWorkspace } from '#lib/workflow';
import type { PublishResult } from '#lib/types';
import type { ImplementReport } from '#lib/schemas';

/* ------------------------------------------------------------------ *
 * Phase 1 / 2 gates — kept because they are the cheapest way to prove
 * connectivity and the sandbox path independently of the agent.
 * ------------------------------------------------------------------ */

export async function ping(label: string): Promise<string> {
  return sharedActivities.ping(label);
}

export interface SandboxSmokeInput {
  /** Git URL or a local path. A local path is used in place, not cloned. */
  repoUrl: string;
  branch: string;
  commands?: string[];
  /**
   * Pause between provisioning and the first exec. Exists so the recovery
   * drill can kill the holding worker in the gap — see README "Recovery drill".
   */
  pauseSeconds?: number;
}

export interface SandboxSmokeResult {
  branch: string;
  taskQueue: string;
  results: { command: string; exitCode: number; tail: string }[];
}

export async function sandboxSmoke(input: SandboxSmokeInput): Promise<SandboxSmokeResult> {
  const commands = input.commands ?? ['pwd', 'git rev-parse --abbrev-ref HEAD', 'node -v'];

  return withWorkspace({ repoUrl: input.repoUrl, branch: input.branch }, async (ws) => {
    if (input.pauseSeconds) {
      // Deliberate window for the recovery drill. `sleep` is durable: the
      // workflow survives worker restarts across it.
      await sleep(`${input.pauseSeconds} seconds`);
    }

    const results = [];
    for (const command of commands) {
      const result = await ws.exec(command);
      results.push({ command, exitCode: result.exitCode, tail: result.tail });
    }
    return { branch: ws.branch, taskQueue: ws.taskQueue, results };
  });
}

/* ------------------------------------------------------------------ *
 * The reference workflow: ticket -> PR, with a durable approval gate.
 * ------------------------------------------------------------------ */

export interface IssueToPrInput {
  repoUrl: string;
  issueNumber: number;
  issueTitle: string;
  issueBody?: string;
  /** Command that must exit 0 before a human is asked to review. */
  testCommand?: string;
  maxAttempts?: number;
  /** How long the approval gate waits before giving up. Default 7 days. */
  approvalTimeout?: string;
}

export interface IssueToPrResult {
  branch: string;
  attempts: number;
  report?: ImplementReport;
  publish: PublishResult;
}

export type Stage =
  | 'provisioning'
  | 'implementing'
  | 'testing'
  | 'awaiting-approval'
  | 'publishing'
  | 'done';

export interface Status {
  stage: Stage;
  attempt: number;
  testsPassing: boolean;
  lastFailureTail?: string;
  report?: ImplementReport;
}

/** Reviewers send this to release or reject the change. */
export const approveSignal = defineSignal<[{ approved: boolean; reviewer?: string }]>('approve');
/** Live progress without polling the workflow's history. */
export const statusQuery = defineQuery<Status>('status');

export async function issueToPr(input: IssueToPrInput): Promise<IssueToPrResult> {
  const maxAttempts = input.maxAttempts ?? 3;
  const testCommand = input.testCommand ?? 'npm test';
  const branch = `agent/issue-${input.issueNumber}-${workflowInfo().workflowId}`;

  const status: Status = { stage: 'provisioning', attempt: 0, testsPassing: false };
  let decision: { approved: boolean; reviewer?: string } | undefined;

  setHandler(statusQuery, () => status);
  setHandler(approveSignal, (payload) => {
    // Signals can arrive before the gate is reached; recording it here means
    // an early approval still counts rather than being dropped.
    decision = payload;
  });

  return withWorkspace({ repoUrl: input.repoUrl, branch }, async (ws) => {
    let failureTail: string | undefined;
    let report: ImplementReport | undefined;
    let attempt = 0;

    // The workflow owns the loop rather than passing maxIterations to the
    // agent: sandcastle's resumeSession is incompatible with maxIterations > 1,
    // and one activity per attempt makes each attempt an auditable step in
    // event history.
    for (attempt = 1; attempt <= maxAttempts; attempt++) {
      status.stage = 'implementing';
      status.attempt = attempt;

      const run = await ws.runAgent({
        promptFile: 'prompts/implement-issue.md',
        promptArgs: {
          ISSUE_NUMBER: input.issueNumber,
          ISSUE_TITLE: input.issueTitle,
          ISSUE_BODY: input.issueBody ?? '',
          PREVIOUS_FAILURE: failureTail ?? '',
        },
        output: { tag: 'report', schemaName: 'implementReport' },
      });

      report = run.output as ImplementReport | undefined;
      status.report = report;

      status.stage = 'testing';
      const tests = await ws.exec(testCommand);

      if (tests.exitCode === 0) {
        status.testsPassing = true;
        break;
      }

      // Capped at 4KB by the activity — this is fed back into the next prompt
      // and also lands in event history, so it must stay small (invariant 3).
      failureTail = tests.tail;
      status.lastFailureTail = failureTail;
      log.warn(`Attempt ${attempt} failed tests`, { exitCode: tests.exitCode });

      if (attempt === maxAttempts) {
        throw ApplicationFailure.create({
          type: 'TestsFailing',
          message: `Tests still failing after ${maxAttempts} attempts.`,
          nonRetryable: true,
          details: [{ branch, logPath: tests.logPath }],
        });
      }
    }

    // The durable gate. This survives worker restarts and deploys — the
    // workflow is not running code while it waits, it is durable state on the
    // server. It can sit here for days at zero cost.
    status.stage = 'awaiting-approval';
    const decided = await condition(() => decision !== undefined, input.approvalTimeout ?? '7 days');

    if (!decided) {
      throw ApplicationFailure.create({
        type: 'ApprovalTimeout',
        message: `No reviewer responded within ${input.approvalTimeout ?? '7 days'}.`,
        nonRetryable: true,
        details: [{ branch }],
      });
    }

    if (!decision!.approved) {
      throw ApplicationFailure.create({
        type: 'ApprovalRejectedError',
        message: `Rejected by ${decision!.reviewer ?? 'reviewer'}.`,
        nonRetryable: true,
        details: [{ branch, reviewer: decision!.reviewer }],
      });
    }

    status.stage = 'publishing';
    const publish = await ws.publish({
      title: `Fix #${input.issueNumber}: ${input.issueTitle}`,
      body: report?.summary,
    });

    status.stage = 'done';
    return { branch: ws.branch, attempts: attempt, report, publish };
  });
}
