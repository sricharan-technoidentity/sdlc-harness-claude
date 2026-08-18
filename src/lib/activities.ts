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
import { bootId, uniqueTaskQueue } from '#lib/affinity';
import { sandboxLost, toApplicationFailure } from '#lib/errors';
import { extractTagged } from '#lib/output';
import * as registry from '#lib/registry';
import { ensureRepo } from '#lib/repo';
import { resolveSchema } from '#lib/schemas';
import * as podman from '#lib/runtime/podman';
import * as worktree from '#lib/runtime/worktree';
import * as provision from '#lib/runtime/provision';
import type { SandboxHandle } from '#lib/runtime/provision';
import { EXEC_TAIL_BYTES, MAX_ACTIVITY_RESULT_BYTES } from '#lib/types';
import type {
  AgentCheckpoint,
  CreateWorktreeInput,
  CreateWorktreeResult,
  ExecInput,
  ExecResult,
  PrepareRepoInput,
  PrepareRepoResult,
  ProvisionWorkspaceInput,
  PublishInput,
  PublishResult,
  RemoveWorktreeInput,
  RemoveWorktreeResult,
  RunAgentInput,
  RunAgentResult,
  StartContainerInput,
  StartContainerResult,
  StopContainerResult,
  VerifyWorkspaceInput,
  VerifyWorkspaceResult,
  WorkspaceHandle,
} from '#lib/types';

export interface ActivityDeps {
  /** Sandbox provider — `docker()` in production, a fake in tests. Legacy agent path only. */
  sandbox: SandboxProvider;
  /** Coding agent — `claudeCode(model)` by default. Legacy agent path only. */
  agent: AgentProvider;
  /** Where host clones live. */
  repoRoot: string;
  /** Where agent logs are written. Full transcripts stay here (invariant 3). */
  logRoot: string;
  /** Where worktrees are cut. Must be a Linux-native filesystem — see runtime/podman.ts. */
  worktreeRoot?: string;
  /** Agent container image. */
  image?: string;
  /** Injected into the container and nowhere else. Never enters a payload. */
  containerEnv?: Record<string, string | undefined>;
  /** Host uid/gid the worktree is owned by. Paired with --userns=keep-id. */
  containerUser?: { uid: number; gid: number };
  network?: string;
  cpus?: string;
}

/**
 * §13 rule 1: one structured start line and one end line per activity.
 *
 * References only — ids, paths, counts, shas. The worker log is not exempt from
 * invariant 3 by courtesy; it is merely not in event history.
 */
async function traced<T>(
  name: string,
  fields: Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  const started = Date.now();
  const rendered = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
  console.log(`[${name}] ${rendered}`);
  try {
    const result = await fn();
    console.log(`[${name}] ok durationMs=${Date.now() - started}`);
    return result;
  } catch (error) {
    console.log(`[${name}] fail durationMs=${Date.now() - started}`);
    throw error;
  }
}

/** Pinned activities all start the same way: find the workspace or declare it lost. */
function requireWorkspace(workspaceId: string) {
  const entry = registry.lookup(workspaceId);
  if (!entry) throw sandboxLost(workspaceId, uniqueTaskQueue());
  return entry;
}

export function createActivities(deps: ActivityDeps) {
  const worktreeRoot = deps.worktreeRoot ?? path.join(deps.repoRoot, '.worktrees');
  const image = deps.image ?? process.env.AGENT_IMAGE ?? process.env.SANDCASTLE_IMAGE ?? 'sdlc-agent:latest';

  /**
   * Run a shell command in a workspace, whichever runtime owns it.
   *
   * During phases 1-3 both exist: workspaces built by A3/A4 run on our podman
   * runtime, and workspaces built by the legacy `provisionWorkspace` still run
   * on Sandcastle. Callers should not care, so the difference is resolved here
   * rather than at each call site. Phase 4 deletes the second branch.
   *
   * Shell form is used deliberately: these commands come from pipeline authors
   * (`npm test`, `git push … 2>&1`) and rely on redirection.
   */
  const workspaceExec = async (
    entry: { handle: SandboxHandle; legacySandbox?: { exec: Function } },
    command: string,
    options: { logPath?: string; onLine?: (line: string) => void; signal?: AbortSignal } = {},
  ): Promise<{ exitCode: number; stdout: string }> => {
    if (entry.legacySandbox) {
      const lines: string[] = [];
      const result = await entry.legacySandbox.exec(command, {
        onLine: (line: string) => {
          lines.push(line);
          options.onLine?.(line);
        },
      });
      const combined = lines.length > 0 ? lines.join('\n') : (result.stdout ?? '');
      if (options.logPath) await writeLog(options.logPath, combined);
      return { exitCode: result.exitCode, stdout: combined };
    }

    const result = await provision.execInWorkspace(entry.handle, command, {
      shell: true,
      logPath: options.logPath,
      onLine: options.onLine,
      signal: options.signal,
    });
    return { exitCode: result.exitCode, stdout: result.tail };
  };

  return {
    /** Round-trip probe. Reports which worker served it — the thing affinity pins. */
    async ping(label: string): Promise<string> {
      const { taskQueue, attempt } = Context.current().info;
      return `${label} from ${uniqueTaskQueue()} (queue: ${taskQueue}, attempt ${attempt})`;
    },

    /* ------------------------------------------------------------------ *
     * A2-A5 — the granular provisioning chain (§6.1).
     *
     * Four events in history instead of one opaque provisionWorkspace, so a
     * failure names the step that failed: clone, worktree, container, verify.
     * ------------------------------------------------------------------ */

    /**
     * A2. SHARED queue: any live worker may serve it. That is precisely how a
     * workflow finds a healthy host after losing the previous one — whichever
     * worker wins this owns everything downstream, and says so by returning its
     * own pinned queue.
     */
    async prepareRepo(input: PrepareRepoInput): Promise<PrepareRepoResult> {
      const ctx = Context.current();
      return traced('prepareRepo', { repoUrl: input.repoUrl }, async () => {
        try {
          const repoPath = await ensureRepo({
            repoUrl: input.repoUrl,
            repoRoot: deps.repoRoot,
            onProgress: (stage) => ctx.heartbeat({ stage }),
          });
          const defaultBranch = await worktree.detectBaseRef(repoPath);

          const payload: PrepareRepoResult = {
            repoPath,
            taskQueue: uniqueTaskQueue(),
            defaultBranch,
          };
          assertPayloadSize(payload, 'prepareRepo');
          return payload;
        } catch (error) {
          toApplicationFailure(error, { repoUrl: input.repoUrl });
        }
      });
    },

    /** A3. Cut the worktree on a named branch — where invariant 1 is established. */
    async createWorktree(input: CreateWorktreeInput): Promise<CreateWorktreeResult> {
      const ctx = Context.current();
      const workspaceId = randomUUID();
      return traced('createWorktree', { workspaceId, branch: input.branch }, async () => {
        try {
          ctx.heartbeat({ stage: 'worktree' });
          const info = await worktree.createWorktree({
            repoPath: input.repoPath,
            worktreeRoot,
            workspaceId,
            branch: input.branch,
            baseRef: input.baseRef,
          });

          const handle: SandboxHandle = {
            workspaceId,
            branch: info.branch,
            baseRef: info.baseRef,
            repoPath: input.repoPath,
            worktreePath: info.worktreePath,
          };
          // Registered in `provisioning` state: it exists but is not usable
          // until A4/A5, and the idle sweeper must not collect it meanwhile.
          registry.register(handle);

          const payload: CreateWorktreeResult = {
            workspaceId,
            worktreePath: info.worktreePath,
            branch: info.branch,
            baseRef: info.baseRef,
          };
          assertPayloadSize(payload, 'createWorktree');
          return payload;
        } catch (error) {
          toApplicationFailure(error, { workspaceId, branch: input.branch });
        }
      });
    },

    /** A4. Create then start the container. Pinned — the worktree is on this disk. */
    async startContainer(input: StartContainerInput): Promise<StartContainerResult> {
      const ctx = Context.current();
      const entry = requireWorkspace(input.workspaceId);
      return traced('startContainer', { workspaceId: input.workspaceId, image }, async () => {
        try {
          ctx.heartbeat({ stage: 'create' });
          const result = await provision.startContainer(entry.handle, {
            image,
            ownerId: bootId(),
            env: deps.containerEnv,
            user: deps.containerUser,
            network: deps.network,
            cpus: deps.cpus,
          });
          ctx.heartbeat({ stage: 'wait-ready' });

          assertPayloadSize(result, 'startContainer');
          return result;
        } catch (error) {
          toApplicationFailure(error, { workspaceId: input.workspaceId, branch: entry.handle.branch });
        }
      });
    },

    /**
     * A5. The explicit "ready" marker in history.
     *
     * Any failure here is a host or image defect, so all of them are
     * non-retryable: three attempts against a broken image produce the same
     * answer three times.
     */
    async verifyWorkspace(input: VerifyWorkspaceInput): Promise<VerifyWorkspaceResult> {
      const entry = requireWorkspace(input.workspaceId);
      return traced('verifyWorkspace', { workspaceId: input.workspaceId }, async () => {
        try {
          const result = await provision.verifyWorkspace(entry.handle);
          registry.setState(input.workspaceId, 'ready');
          assertPayloadSize(result, 'verifyWorkspace');
          return result;
        } catch (error) {
          toApplicationFailure(error, { workspaceId: input.workspaceId, branch: entry.handle.branch });
        }
      });
    },

    /* ------------------------------------------------------------------ *
     * D1-D3 — teardown (§6.4).
     *
     * Semantics are unchanged and must stay so: these run in a non-cancellable
     * scope and NEVER fail the workflow. The three-way split exists purely so a
     * teardown that half-ran shows which third it reached.
     * ------------------------------------------------------------------ */

    /** D1. Idempotent; already-gone is success. */
    async stopContainer(workspaceId: string): Promise<StopContainerResult> {
      return traced('stopContainer', { workspaceId }, async () => {
        const entry = registry.lookup(workspaceId);
        if (!entry?.handle.containerId) return { stopped: false };
        registry.setState(workspaceId, 'closing');
        try {
          await podman.removeContainer(entry.handle.containerId);
          return { stopped: true };
        } catch (error) {
          console.error(`[stopContainer] ${workspaceId} failed:`, error);
          return { stopped: false };
        }
      });
    },

    /** D2. Dirty-worktree preservation is the point — see runtime/worktree.ts. */
    async removeWorktree(input: RemoveWorktreeInput): Promise<RemoveWorktreeResult> {
      return traced('removeWorktree', { workspaceId: input.workspaceId }, async () => {
        const entry = registry.lookup(input.workspaceId);
        if (!entry) return {};
        try {
          const result = await worktree.removeWorktree(
            entry.handle.repoPath,
            entry.handle.worktreePath,
            { preserveDirty: input.preserveDirty ?? true },
          );
          if (result.preservedWorktreePath) {
            // Uncommitted changes survived; worth knowing when debugging.
            console.warn(
              `[removeWorktree] ${input.workspaceId} preserved worktree at ${result.preservedWorktreePath}`,
            );
          }
          assertPayloadSize(result, 'removeWorktree');
          return result;
        } catch (error) {
          console.error(`[removeWorktree] ${input.workspaceId} failed:`, error);
          return {};
        }
      });
    },

    /** D3. Registry removal as its own event — closes the trace A3 opened. */
    async unregisterWorkspace(workspaceId: string): Promise<void> {
      await traced('unregisterWorkspace', { workspaceId }, async () => {
        registry.unregister(workspaceId);
      });
    },

    /**
     * Runs on the SHARED queue: any live worker may serve it. That is precisely
     * how a workflow finds a healthy host after losing the previous one.
     *
     * Returns the unique queue of whichever worker won, and the workflow pins
     * everything downstream to it.
     *
     * SUPERSEDED by A2-A5 above, which `withWorkspace` now uses. Kept for the
     * un-migrated agent path and as the Phase 1-3 rollback (migration doc §12);
     * Phase 4 deletes it with the Sandcastle dependency.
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
        registry.register(
          {
            workspaceId,
            branch: sandbox.branch,
            baseRef: input.baseRef ?? 'HEAD',
            repoPath,
            worktreePath: sandbox.worktreePath,
          },
          sandbox,
        );
        registry.setState(workspaceId, 'ready');

        console.log(`[provision] ${workspaceId} on ${sandbox.branch} (${sandbox.worktreePath})`);

        return { workspaceId, taskQueue: uniqueTaskQueue(), branch: sandbox.branch };
      } catch (error) {
        toApplicationFailure(error, { repoUrl: input.repoUrl, branch: input.branch });
      }
    },

    /** Pinned. Idempotent: tearing down an unknown workspace is a no-op, not an error. */
    async teardownWorkspace(workspaceId: string): Promise<void> {
      try {
        const { preservedWorktreePath } = await registry.teardown(workspaceId);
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
        let seen = 0;
        const result = await workspaceExec(entry, input.command, {
          logPath,
          signal: ctx.cancellationSignal,
          onLine: () => {
            seen += 1;
            ctx.heartbeat({ stage: 'exec', lines: seen });
          },
        });

        return {
          exitCode: result.exitCode,
          tail: tail(result.stdout, EXEC_TAIL_BYTES),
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

      // Phase 1 migrated provisioning and teardown, not the agent (migration
      // doc §12). A workspace built by A3/A4 has no Sandcastle sandbox to run
      // an agent in, and shimming one would provision a second worktree behind
      // the workflow's back. Fail loudly instead — Phase 2 replaces this whole
      // activity with B1/B4 on the first-party runtime.
      if (!entry.legacySandbox) {
        throw Object.assign(
          new Error(
            `Workspace ${input.workspaceId} runs on the first-party runtime, which has no agent ` +
              `yet (migration phase 2). Use provisionWorkspace for agent runs until then.`,
          ),
          { name: 'ConfigDirError' }, // non-retryable: retrying cannot supply an agent
        );
      }

      try {
        const result = await entry.legacySandbox.run({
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
          branch: entry.handle.branch,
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
        const base = await detectBaseRef((cmd) => workspaceExec(entry, cmd));
        const log = await workspaceExec(entry, `git log --format=%H ${base}..HEAD`);
        const commitShas = log.stdout
          .split('\n')
          .map((s) => s.trim())
          .filter((s) => /^[0-9a-f]{7,40}$/.test(s));

        // Check for a remote BEFORE trying to use one. Bind-mounted worktrees
        // share the parent repo's .git, so in local mode the commits are
        // already in the repo the operator is looking at — there is nothing to
        // push, and attempting it fails with "'origin' does not appear to be a
        // git repository".
        const origin = await workspaceExec(entry, 'git remote get-url origin 2>/dev/null');
        if (origin.exitCode !== 0) {
          console.log(
            `[publish] no remote — ${commitShas.length} commit(s) already on ${entry.handle.branch} in the local repo`,
          );
          return { branch: entry.handle.branch, mode: 'local', commitShas };
        }

        ctx.heartbeat({ stage: 'pushing' });
        const push = await workspaceExec(entry, `git push -u origin ${entry.handle.branch} 2>&1`);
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
        const remote = await workspaceExec(entry, 'gh repo view --json nameWithOwner 2>/dev/null');
        if (remote.exitCode !== 0) {
          console.log(`[publish] remote is not GitHub — branch ${entry.handle.branch} pushed, PR skipped`);
          return { branch: entry.handle.branch, mode: 'local', commitShas };
        }

        ctx.heartbeat({ stage: 'opening-pr' });
        const created = await workspaceExec(
          entry,
          `gh pr create --title ${shellQuote(input.title)} ` +
            `--body ${shellQuote(input.body ?? 'Opened by a sandboxed agent via Temporal.')} ` +
            `--head ${entry.handle.branch} 2>&1`,
        );
        if (created.exitCode !== 0) {
          throw Object.assign(new Error(`gh pr create failed: ${tail(created.stdout, 500)}`), {
            name: 'PullRequestError',
          });
        }

        const prUrl = created.stdout.trim().split('\n').find((l) => l.startsWith('http'));
        const prNumber = prUrl ? Number(prUrl.split('/').pop()) : undefined;

        const payload: PublishResult = {
          branch: entry.handle.branch,
          mode: 'github',
          prUrl,
          prNumber: Number.isFinite(prNumber) ? prNumber : undefined,
          commitShas,
        };
        assertPayloadSize(payload, 'publishBranch');
        return payload;
      } catch (error) {
        toApplicationFailure(error, { workspaceId: input.workspaceId, branch: entry.handle.branch });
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
async function detectBaseRef(
  exec: (cmd: string) => Promise<{ exitCode: number; stdout: string }>,
): Promise<string> {
  const candidates = ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'];
  for (const ref of candidates) {
    const { exitCode } = await exec(`git rev-parse --verify --quiet ${ref}`);
    if (exitCode === 0) return ref;
  }
  // Nothing recognisable: diff against the repo's first commit so we still
  // report only this branch's work rather than an arbitrary window.
  return 'HEAD~1';
}
