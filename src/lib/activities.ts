/**
 * Activity implementations — the ONLY side of the boundary that may import
 * sandcastle, touch the filesystem, or start containers.
 *
 * Exposed as a factory so the sandbox provider and paths are injectable: tests
 * substitute a fake provider without Docker, and swapping `docker()` for
 * `vercel()` is a call-site change rather than an edit here.
 */
import { Context } from '@temporalio/activity';
import {
  createSandbox,
  findClaudeSessionOnHost,
  type AgentProvider,
  type SandboxProvider,
} from '@ai-hero/sandcastle';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { uniqueTaskQueue } from '#lib/affinity';
import { sandboxLost, toApplicationFailure } from '#lib/errors';
import { extractTagged } from '#lib/output';
import * as registry from '#lib/registry';
import { ensureRepo } from '#lib/repo';
import { resolveSchema } from '#lib/schemas';
import { EXEC_TAIL_BYTES, MAX_ACTIVITY_RESULT_BYTES } from '#lib/types';
import type {
  AgentCheckpoint,
  ExecInput,
  ExecResult,
  ProvisionWorkspaceInput,
  PublishInput,
  PublishResult,
  RunAgentInput,
  RunAgentResult,
  WorkspaceHandle,
} from '#lib/types';

export interface ActivityDeps {
  /** Sandbox provider — `docker()` in production, a fake in tests. */
  sandbox: SandboxProvider;
  /** Coding agent — `claudeCode(model)` by default. */
  agent: AgentProvider;
  /** Where host clones live. Worktrees are cut under each clone's .sandcastle/. */
  repoRoot: string;
  /** Where agent logs are written. Full transcripts stay here (invariant 3). */
  logRoot: string;
}

export function createActivities(deps: ActivityDeps) {
  return {
    /** Round-trip probe. Reports which worker served it — the thing affinity pins. */
    async ping(label: string): Promise<string> {
      const { taskQueue, attempt } = Context.current().info;
      return `${label} from ${uniqueTaskQueue()} (queue: ${taskQueue}, attempt ${attempt})`;
    },

    /**
     * Runs on the SHARED queue: any live worker may serve it. That is precisely
     * how a workflow finds a healthy host after losing the previous one.
     *
     * Returns the unique queue of whichever worker won, and the workflow pins
     * everything downstream to it.
     */
    async provisionWorkspace(input: ProvisionWorkspaceInput): Promise<WorkspaceHandle> {
      const ctx = Context.current();
      try {
        // Sandcastle's createSandbox() takes a local repo dir, not a URL, so
        // cloning is ours to own (see docs/sandcastle-api-notes.md).
        const repoPath = await ensureRepo({
          repoUrl: input.repoUrl,
          repoRoot: deps.repoRoot,
          onProgress: (stage) => ctx.heartbeat({ stage }),
        });

        ctx.heartbeat({ stage: 'creating-sandbox' });

        const sandbox = await createSandbox({
          cwd: repoPath,
          branch: input.branch,
          baseBranch: input.baseRef,
          sandbox: deps.sandbox,
        });

        const workspaceId = randomUUID();
        registry.register(workspaceId, { sandbox, branch: sandbox.branch, repoPath });

        console.log(`[provision] ${workspaceId} on ${sandbox.branch} (${sandbox.worktreePath})`);

        return { workspaceId, taskQueue: uniqueTaskQueue(), branch: sandbox.branch };
      } catch (error) {
        toApplicationFailure(error, { repoUrl: input.repoUrl, branch: input.branch });
      }
    },

    /** Pinned. Idempotent: tearing down an unknown workspace is a no-op, not an error. */
    async teardownWorkspace(workspaceId: string): Promise<void> {
      try {
        const { preservedWorktreePath } = await registry.remove(workspaceId);
        if (preservedWorktreePath) {
          // Uncommitted changes survived; worth knowing when debugging a failure.
          console.warn(`[teardown] ${workspaceId} preserved worktree at ${preservedWorktreePath}`);
        }
      } catch (error) {
        // Never fail a workflow on cleanup — the container is already orphaned
        // at worst, and the reaper will collect it.
        console.error(`[teardown] ${workspaceId} failed:`, error);
      }
    },

    /**
     * Pinned. Runs a command in the live sandbox.
     *
     * Returns a capped tail plus a log path, never full output (invariant 3).
     * Sandcastle surfaces non-zero exit codes rather than throwing, and we
     * preserve that: a failing test suite is data the workflow branches on, not
     * an activity failure to retry.
     */
    async execInSandbox(input: ExecInput): Promise<ExecResult> {
      const entry = registry.lookup(input.workspaceId);
      if (!entry) throw sandboxLost(input.workspaceId, uniqueTaskQueue());

      const ctx = Context.current();
      const logPath = path.join(deps.logRoot, `${input.workspaceId}-exec-${Date.now()}.log`);
      await mkdir(deps.logRoot, { recursive: true });

      try {
        const lines: string[] = [];
        const result = await entry.sandbox.exec(input.command, {
          onLine: (line) => {
            lines.push(line);
            ctx.heartbeat({ stage: 'exec', lines: lines.length });
          },
        });

        const combined = lines.join('\n');
        await writeLog(logPath, combined);

        return {
          exitCode: result.exitCode,
          tail: tail(combined, EXEC_TAIL_BYTES),
          logPath,
        };
      } catch (error) {
        toApplicationFailure(error, { workspaceId: input.workspaceId, logPath });
      }
    },

    /**
     * Pinned. Runs a coding agent in the live sandbox.
     *
     * This is where the four seams between Sandcastle and Temporal meet:
     *
     *  1. CANCELLATION — Temporal's `cancellationSignal` IS an AbortSignal and
     *     Sandcastle's `run()` takes one, so it passes straight through. A
     *     cancelled workflow kills the agent process and its hooks.
     *
     *  2. LIVENESS — `onAgentStreamEvent` fires per token; each one heartbeats.
     *     The SDK throttles to 80% of heartbeatTimeout, so calling at token
     *     frequency is safe. A hung agent now fails in minutes rather than
     *     holding a slot until startToClose.
     *
     *  3. RESUME-ON-RETRY — the heartbeat payload carries the agent's
     *     sessionId. On retry we read it back from `info.heartbeatDetails` and
     *     hand it to `resumeSession`, so the agent CONTINUES its conversation
     *     instead of restarting from the prompt.
     *
     *  4. TYPED RESULTS — the caller's schema is applied to the tagged block,
     *     and only the parsed object is returned.
     */
    async runAgent(input: RunAgentInput): Promise<RunAgentResult> {
      const entry = registry.lookup(input.workspaceId);
      if (!entry) throw sandboxLost(input.workspaceId, uniqueTaskQueue());

      const ctx = Context.current();
      await mkdir(deps.logRoot, { recursive: true });
      const logPath = path.join(
        deps.logRoot,
        `${input.workspaceId}-agent-${ctx.info.attempt}.log`,
      );

      // Seam 3. Two sources, in priority order:
      //   - input.resumeSession: the WORKFLOW threading context across loop
      //     iterations, so a second attempt knows what the first one did
      //   - heartbeatDetails: an activity RETRY picking up where it died
      const previous = ctx.info.heartbeatDetails as AgentCheckpoint | undefined;
      const requestedSession = input.resumeSession ?? previous?.sessionId;

      // Resume requires the session JSONL on THIS host. After a re-provision
      // onto a different worker it will not be there, and passing a missing id
      // fails the run. Degrade to a fresh conversation instead: the commits are
      // on the branch either way (invariant 1), so continuity is a bonus, not a
      // requirement.
      let resumeSession: string | undefined;
      if (requestedSession) {
        const found = await findClaudeSessionOnHost(requestedSession).catch(() => undefined);
        if (found?.path) {
          resumeSession = requestedSession;
          console.log(
            `[runAgent] attempt ${ctx.info.attempt}: resuming session ${resumeSession} ` +
              `(prior attempt reached iteration ${previous?.iteration ?? '?'})`,
          );
        } else {
          console.warn(
            `[runAgent] session ${requestedSession} is not on this host — ` +
              `starting a fresh conversation. Prior commits remain on the branch.`,
          );
        }
      }

      const checkpoint: AgentCheckpoint = {
        sessionId: resumeSession,
        iteration: previous?.iteration ?? 0,
        commitCount: previous?.commitCount ?? 0,
        updatedAt: Date.now(),
      };

      try {
        const result = await entry.sandbox.run({
          agent: deps.agent,
          promptFile: input.promptFile,
          promptArgs: input.promptArgs,
          // resumeSession is incompatible with maxIterations > 1, so the
          // WORKFLOW owns the iteration loop. Each iteration is then its own
          // activity and lands in event history as an auditable step.
          maxIterations: 1,
          resumeSession,
          signal: ctx.cancellationSignal, // Seam 1.
          idleTimeoutSeconds: input.idleTimeoutSeconds ?? 600,
          logging: {
            type: 'file',
            path: logPath, // Full transcript stays here (invariant 3).
            onAgentStreamEvent: (event) => {
              // Seam 2.
              checkpoint.iteration = event.iteration;
              checkpoint.updatedAt = Date.now();
              ctx.heartbeat(checkpoint);
            },
          },
        });

        // Capture the session id as soon as it exists so the NEXT attempt can
        // resume even if this one dies before returning.
        const sessionId = result.iterations.at(-1)?.sessionId ?? resumeSession;
        const commitShas = result.commits.map((commit) => commit.sha);
        checkpoint.sessionId = sessionId;
        checkpoint.commitCount = commitShas.length;
        ctx.heartbeat(checkpoint);

        const output = input.output
          ? await extractTagged(result.stdout, {
              tag: input.output.tag,
              schema: resolveSchema(input.output.schemaName),
            })
          : undefined;

        const payload: RunAgentResult = {
          commitShas,
          sessionId,
          logPath: result.logFilePath ?? logPath,
          completionSignal: result.completionSignal,
          output,
        };

        // Invariant 3, enforced rather than assumed.
        assertPayloadSize(payload, 'runAgent');
        return payload;
      } catch (error) {
        toApplicationFailure(error, {
          workspaceId: input.workspaceId,
          branch: entry.branch,
          logPath,
          // Carried so the retry can resume even though this attempt failed.
          sessionId: checkpoint.sessionId,
        });
      }
    },

    /**
     * Pinned. Pushes the branch and opens a PR.
     *
     * Runs `gh` INSIDE the sandbox, so GH_TOKEN only ever exists in the
     * container's environment — it is never needed on the host and never
     * touches a Temporal payload.
     *
     * Falls back to local mode when the repo has no GitHub remote, which is the
     * normal path for the demo fixture. The branch is still pushed and
     * reviewable; only the PR step is skipped.
     */
    async publishBranch(input: PublishInput): Promise<PublishResult> {
      const entry = registry.lookup(input.workspaceId);
      if (!entry) throw sandboxLost(input.workspaceId, uniqueTaskQueue());

      const ctx = Context.current();
      try {
        ctx.heartbeat({ stage: 'collecting-commits' });

        // Commits the agent added on top of the branch point. Falls back to the
        // repo's default branch when there is no remote to compare against.
        const base = await detectBaseRef(entry.sandbox);
        const log = await entry.sandbox.exec(`git log --format=%H ${base}..HEAD`);
        const commitShas = log.stdout
          .split('\n')
          .map((s) => s.trim())
          .filter((s) => /^[0-9a-f]{7,40}$/.test(s));

        // Check for a remote BEFORE trying to use one. Bind-mounted worktrees
        // share the parent repo's .git, so in local mode the commits are
        // already in the repo the operator is looking at — there is nothing to
        // push, and attempting it fails with "'origin' does not appear to be a
        // git repository".
        const origin = await entry.sandbox.exec('git remote get-url origin 2>/dev/null');
        if (origin.exitCode !== 0) {
          console.log(
            `[publish] no remote — ${commitShas.length} commit(s) already on ${entry.branch} in the local repo`,
          );
          return { branch: entry.branch, mode: 'local', commitShas };
        }

        ctx.heartbeat({ stage: 'pushing' });
        const push = await entry.sandbox.exec(`git push -u origin ${entry.branch} 2>&1`);
        if (push.exitCode !== 0) {
          const output = tail(push.stdout, 500);
          // A push can fail transiently (network, remote hiccup) or permanently
          // (the token cannot write here). Retrying the second kind burns three
          // container round-trips to be told "403" three times, and buries the
          // real cause — a credential scope problem — under retry noise.
          const denied =
            /403|not granted|permission denied|authentication failed|could not read Username/i.test(
              output,
            );
          throw Object.assign(new Error(`git push failed: ${output}`), {
            name: denied ? 'PushDeniedError' : 'PushError',
          });
        }

        // A remote is not necessarily GitHub — it may be GitLab, CodeCommit, or
        // a bare repo on disk. Only open a PR when `gh` can resolve it.
        const remote = await entry.sandbox.exec('gh repo view --json nameWithOwner 2>/dev/null');
        if (remote.exitCode !== 0) {
          console.log(`[publish] remote is not GitHub — branch ${entry.branch} pushed, PR skipped`);
          return { branch: entry.branch, mode: 'local', commitShas };
        }

        ctx.heartbeat({ stage: 'opening-pr' });
        const created = await entry.sandbox.exec(
          `gh pr create --title ${shellQuote(input.title)} ` +
            `--body ${shellQuote(input.body ?? 'Opened by a sandboxed agent via Temporal.')} ` +
            `--head ${entry.branch} 2>&1`,
        );
        if (created.exitCode !== 0) {
          throw Object.assign(new Error(`gh pr create failed: ${tail(created.stdout, 500)}`), {
            name: 'PullRequestError',
          });
        }

        const prUrl = created.stdout.trim().split('\n').find((l) => l.startsWith('http'));
        const prNumber = prUrl ? Number(prUrl.split('/').pop()) : undefined;

        const payload: PublishResult = {
          branch: entry.branch,
          mode: 'github',
          prUrl,
          prNumber: Number.isFinite(prNumber) ? prNumber : undefined,
          commitShas,
        };
        assertPayloadSize(payload, 'publishBranch');
        return payload;
      } catch (error) {
        toApplicationFailure(error, { workspaceId: input.workspaceId, branch: entry.branch });
      }
    },
  };
}

export type Activities = ReturnType<typeof createActivities>;

/** Keep the last `bytes` of a string, on a line boundary where possible. */
export function tail(text: string, bytes: number): string {
  if (Buffer.byteLength(text) <= bytes) return text;
  const sliced = Buffer.from(text).subarray(-bytes).toString('utf8');
  const newline = sliced.indexOf('\n');
  const trimmed = newline >= 0 ? sliced.slice(newline + 1) : sliced;
  return `…[truncated, full output at logPath]\n${trimmed}`;
}

/**
 * Dev-time enforcement of invariant 3. Returning source code or raw agent
 * output would ship it into Temporal Cloud's event history, so fail loudly
 * here rather than discover it in an audit.
 */
export function assertPayloadSize(value: unknown, label: string): void {
  const size = Buffer.byteLength(JSON.stringify(value ?? null));
  if (size > MAX_ACTIVITY_RESULT_BYTES) {
    throw new Error(
      `${label} returned ${size} bytes, over the ${MAX_ACTIVITY_RESULT_BYTES}-byte limit. ` +
        `Activity results must carry references (branch, shas, logPath), not content.`,
    );
  }
}

async function writeLog(logPath: string, contents: string): Promise<void> {
  await writeFile(logPath, contents, 'utf8');
}

/**
 * Single-quote for POSIX sh. Issue titles are attacker-adjacent input — they
 * come from a tracker anyone can file against — and this string is interpolated
 * into a shell command.
 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * What to diff the agent's commits against.
 *
 * `origin/HEAD` is right when there is a remote, but a bind-mounted local repo
 * has none — so fall back to whichever default branch actually exists. Without
 * this, commit collection silently degrades to "the last 20 commits", which
 * includes history the agent never touched.
 */
async function detectBaseRef(sandbox: { exec: (cmd: string) => Promise<{ exitCode: number; stdout: string }> }): Promise<string> {
  const candidates = ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'];
  for (const ref of candidates) {
    const { exitCode } = await sandbox.exec(`git rev-parse --verify --quiet ${ref}`);
    if (exitCode === 0) return ref;
  }
  // Nothing recognisable: diff against the repo's first commit so we still
  // report only this branch's work rather than an arbitrary window.
  return 'HEAD~1';
}
