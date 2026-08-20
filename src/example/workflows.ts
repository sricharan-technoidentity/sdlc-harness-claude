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
  upsertSearchAttributes,
  sleep,
  workflowInfo,
} from '@temporalio/workflow';
import { sharedActivities, withWorkspace } from '#lib/workflow';
import { addUsage, type IterationUsage, type PublishResult } from '#lib/types';
import type { ImplementReport } from '#lib/schemas';

// Temporal registers every workflow exported from this entry point, so the
// fleet-remediation pipeline is registered by re-exporting it here.
export * from './cve-workflows.js';

/* ------------------------------------------------------------------ *
 * Smoke pipelines — kept because they are the cheapest way to prove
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
  /**
   * One report per attempt, in order — NOT just the last.
   *
   * Returning only the final attempt's report produced a PR body that
   * contradicted its own diff: attempt 1 fixed the bug, attempt 2 (a fresh
   * agent) fixed an unrelated test-script problem and accurately reported only
   * its own work, which then became the whole run's summary. A confidently
   * wrong narrative is worse than none in an audit record.
   */
  reports: ImplementReport[];
  publish: PublishResult;
  /**
   * What the whole run cost, summed across every attempt.
   *
   * Absent when no attempt reported usage, which is not the same as free —
   * see `IterationUsage`. Summed across attempts rather than reported per
   * attempt because the question this answers is "what did this ticket cost",
   * and a run that needed three tries cost all three.
   */
  usage?: IterationUsage;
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

  /**
   * Stage transitions are recorded twice, on purpose.
   *
   * `status` answers a Query — live, cheap, but only while the workflow is
   * running and only if you know which workflow to ask. The search attributes
   * make the same state queryable across the whole fleet without opening
   * anything: `temporal workflow list --query "SdlcStage = 'awaiting-approval'"`
   * is the review queue.
   */
  const enterStage = (stage: Stage) => {
    status.stage = stage;
    upsertSearchAttributes({ SdlcStage: [stage] });
  };

  upsertSearchAttributes({
    SdlcRepo: [input.repoUrl],
    SdlcBranch: [branch],
    SdlcIssueNumber: [input.issueNumber],
    SdlcStage: ['provisioning'],
  });

  setHandler(statusQuery, () => status);
  setHandler(approveSignal, (payload) => {
    // Signals can arrive before the gate is reached; recording it here means
    // an early approval still counts rather than being dropped.
    decision = payload;
  });

  return withWorkspace({ repoUrl: input.repoUrl, branch }, async (ws) => {
    let failureTail: string | undefined;
    let priorSession: string | undefined;
    // The branch state the reviewer is shown. Carried across the gate so
    // publish can refuse if recovery rebuilt the branch after approval.
    let approvedCommitShas: string[] | undefined;
    let usage: IterationUsage | undefined;
    const reports: ImplementReport[] = [];
    let attempt = 0;

    // The workflow owns the loop rather than passing maxIterations to the
    // agent: sandcastle's resumeSession is incompatible with maxIterations > 1,
    // and one activity per attempt makes each attempt an auditable step in
    // event history.
    for (attempt = 1; attempt <= maxAttempts; attempt++) {
      enterStage('implementing');
      status.attempt = attempt;

      const run = await ws.runIteration({
        promptFile: 'prompts/implement-issue.md',
        promptArgs: {
          ISSUE_NUMBER: input.issueNumber,
          ISSUE_TITLE: input.issueTitle,
          ISSUE_BODY: input.issueBody ?? '',
          PREVIOUS_FAILURE: failureTail ?? '',
        },
        iteration: attempt,
        // Continue the previous attempt's conversation so the agent remembers
        // its own earlier work. Without this each attempt is a cold agent that
        // rediscovers the repo — and reports as if it were the only one.
        // Falls back to a fresh session if the worker changed.
        resumeSession: priorSession,
        output: { tag: 'report', schemaName: 'implementReport' },
      });

      priorSession = run.sessionId;
      approvedCommitShas = run.commitShas;
      if (run.usage) usage = addUsage(usage, run.usage);
      const report = run.output as ImplementReport | undefined;
      if (report) reports.push(report);
      status.report = report;

      enterStage('testing');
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
    enterStage('awaiting-approval');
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

    enterStage('publishing');
    const publish = await ws.publish({
      title: `Fix #${input.issueNumber}: ${input.issueTitle}`,
      body: prBody(input, reports, attempt),
      expectCommitShas: approvedCommitShas,
    });

    enterStage('done');
    return { branch: ws.branch, attempts: attempt, reports, publish, usage };
  });
}

/**
 * Compose the PR description from EVERY attempt.
 *
 * The reviewer is told plainly that these are the agent's own claims and that
 * the diff is the authority. An agent-written summary presented as fact is how
 * a reviewer ends up approving the narrator instead of the change.
 */
function prBody(input: IssueToPrInput, reports: ImplementReport[], attempts: number): string {
  const lines = [`Closes #${input.issueNumber}.`, ''];

  if (reports.length === 0) {
    lines.push('_The agent produced no structured report. Review the diff directly._');
  } else if (reports.length === 1) {
    lines.push(reports[0]!.summary);
  } else {
    lines.push(
      `Completed in ${attempts} attempts. Each attempt's own account follows —`,
      `later attempts may not describe work done by earlier ones.`,
      '',
    );
    reports.forEach((report, index) => {
      lines.push(`**Attempt ${index + 1}** — ${report.summary}`);
      if (report.filesChanged.length) lines.push(`  - touched: ${report.filesChanged.join(', ')}`);
      lines.push('');
    });
  }

  const caveats = reports.flatMap((r) => r.caveats ?? []);
  if (caveats.length) {
    lines.push('', '**Caveats raised by the agent**', ...caveats.map((c) => `- ${c}`));
  }

  lines.push(
    '',
    '---',
    '_Opened by a sandboxed agent orchestrated by Temporal, and approved by a human before',
    'publication. The text above is the agent\'s own account of its work — **the diff is the',
    'authority**. Full run history, including every attempt and the approval, is in the workflow',
    'event log._',
  );
  return lines.join('\n');
}
