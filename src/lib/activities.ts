/**
 * Activity implementations — the ONLY side of the boundary that may touch the
 * filesystem or start containers.
 *
 * Exposed as a factory so the runtime and paths are injectable: tests substitute
 * fakes without Podman, and the drills point it at a stand-in agent binary
 * without editing anything here.
 */
import { Context } from '@temporalio/activity';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { bootId, uniqueTaskQueue } from '#lib/affinity';
import { sandboxLost, toApplicationFailure } from '#lib/errors';
import { extractTagged } from '#lib/output';
import * as registry from '#lib/registry';
import { ensureRepo } from '#lib/repo';
import { resolveSchema } from '#lib/schemas';
import * as podman from '#lib/runtime/podman';
import { CONTAINER_WORKDIR } from '#lib/runtime/podman';
import * as worktree from '#lib/runtime/worktree';
import * as provision from '#lib/runtime/provision';
import * as session from '#lib/runtime/session';
import type { SandboxHandle } from '#lib/runtime/provision';
import type { AgentRunner } from '#lib/runtime/agent';
import { EXEC_TAIL_BYTES, MAX_ACTIVITY_RESULT_BYTES } from '#lib/types';
import type {
  AgentCheckpoint,
  CaptureSessionInput,
  CaptureSessionResult,
  CheckRemoteResult,
  CollectCommitsInput,
  CollectCommitsResult,
  ResolveResumeSessionInput,
  ResolveResumeSessionResult,
  RestoreSessionInput,
  RestoreSessionResult,
  CreateWorktreeInput,
  CreateWorktreeResult,
  DetectPublishBaseResult,
  ExtractReportInput,
  ExtractReportResult,
  InvokeAgentInput,
  InvokeAgentResult,
  OpenPullRequestInput,
  OpenPullRequestResult,
  PushBranchResult,
  RenderPromptInput,
  RenderPromptResult,
  ExecInput,
  ExecResult,
  PrepareRepoInput,
  PrepareRepoResult,
  PublishResult,
  RemoveWorktreeInput,
  RemoveWorktreeResult,
  StartContainerInput,
  StartContainerResult,
  StopContainerResult,
  VerifyWorkspaceInput,
  VerifyWorkspaceResult,
} from '#lib/types';

export interface ActivityDeps {
  /** The agent. What B4 invokes. */
  agentRunner: AgentRunner;
  /** Extra bind mounts for every workspace container. */
  containerMounts?: { source: string; target: string; readOnly?: boolean }[];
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
 * One structured start line and one end line per activity.
 *
 * References only — ids, paths, counts, shas. The worker log is not exempt from
 * invariant 3 by courtesy; it is merely not in event history.
 *
 * Every line carries the workflow id: correlating a log line to a run should
 * not require fetching event history.
 */
async function traced<T>(
  name: string,
  fields: Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  const { workflowExecution, attempt } = Context.current().info;
  const started = Date.now();
  const render = (extra: Record<string, unknown>) =>
    Object.entries({ workflow: workflowExecution?.workflowId, ...extra })
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key}=${value}`)
      .join(' ');
  console.log(`[${name}] ${render({ attempt, ...fields })}`);
  try {
    const result = await fn();
    console.log(`[${name}] ok ${render({ durationMs: Date.now() - started })}`);
    return result;
  } catch (error) {
    console.log(`[${name}] fail ${render({ durationMs: Date.now() - started })}`);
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
  const image = deps.image ?? process.env.AGENT_IMAGE ?? 'sdlc-agent:latest';

  /**
   * Run a command in a workspace.
   *
   * Two forms: a string runs through `sh -c` (pipeline authors rely on pipes
   * and redirection — `npm test`, `git push … 2>&1`); an array runs as argv
   * with no shell, which is the form to use whenever a value is interpolated —
   * scanner- and tracker-supplied data is attacker-adjacent.
   */
  const workspaceExec = async (
    entry: { handle: SandboxHandle },
    command: string | string[],
    options: { logPath?: string; onLine?: (line: string) => void; signal?: AbortSignal } = {},
  ): Promise<{ exitCode: number; stdout: string }> => {
    const result = await provision.execInWorkspace(entry.handle, command, {
      logPath: options.logPath,
      onLine: options.onLine,
      signal: options.signal,
    });
    return { exitCode: result.exitCode, stdout: result.tail };
  };

  return {
    /**
     * Round-trip probe. Reports which worker served it — the thing affinity pins.
     *
     * The label is a workflow INPUT echoed straight back, so it crosses the
     * payload boundary twice unbounded. Cap it: the probe's job is routing
     * evidence, not cargo.
     */
    async ping(label: string): Promise<string> {
      const { taskQueue, attempt } = Context.current().info;
      return `${label.slice(0, 200)} from ${uniqueTaskQueue()} (queue: ${taskQueue}, attempt ${attempt})`;
    },

    /* ------------------------------------------------------------------ *
     * A2-A5 — the granular provisioning chain.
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
        // A clone heartbeats once at start and then not again until it
        // finishes — longer than heartbeatTimeout on any sizable repo, and the
        // activity would be killed mid-clone. The timer keeps liveness honest
        // for the duration of the transfer.
        const ticker = setInterval(() => {
          try {
            ctx.heartbeat({ stage: 'transferring' });
          } catch {
            // Cancellation reaches the clone through the abort path; a
            // heartbeat that lands after it must not crash the worker.
          }
        }, 15_000);
        ticker.unref?.();

        try {
          const repoPath = await ensureRepo({
            repoUrl: input.repoUrl,
            repoRoot: deps.repoRoot,
            onProgress: (stage) => ctx.heartbeat({ stage }),
          });

          const payload: PrepareRepoResult = {
            repoPath,
            taskQueue: uniqueTaskQueue(),
            defaultBranch: await worktree.detectBaseRef(repoPath),
          };
          assertPayloadSize(payload, 'prepareRepo');
          return payload;
        } catch (error) {
          toApplicationFailure(error, { repoUrl: input.repoUrl });
        } finally {
          clearInterval(ticker);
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

          if (info.adopted) {
            console.warn(
              `[createWorktree] adopted the existing worktree at ${info.worktreePath} for ` +
                `${info.branch} — a previous worker left it behind and its uncommitted work is kept.`,
            );
          }

          const payload: CreateWorktreeResult = {
            workspaceId,
            worktreePath: info.worktreePath,
            branch: info.branch,
            baseRef: info.baseRef,
            adopted: info.adopted,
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
            taskQueue: uniqueTaskQueue(),
            env: deps.containerEnv,
            user: deps.containerUser,
            network: deps.network,
            cpus: deps.cpus,
            extraMounts: deps.containerMounts,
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
          // Provenance: which agent build actually ran. Best effort — a runner
          // that cannot answer must not fail the ready marker.
          const agentVersion = await deps.agentRunner
            .version(entry.handle.containerId!)
            .catch(() => undefined);
          registry.setState(input.workspaceId, 'ready');
          const payload: VerifyWorkspaceResult = { ...result, agentVersion };
          assertPayloadSize(payload, 'verifyWorkspace');
          return payload;
        } catch (error) {
          toApplicationFailure(error, { workspaceId: input.workspaceId, branch: entry.handle.branch });
        }
      });
    },

    /* ------------------------------------------------------------------ *
     * B1 / B4 — the per-iteration chain.
     * ------------------------------------------------------------------ */

    /**
     * B1. Render the prompt to a file in the worktree.
     *
     * Two reasons this is its own activity rather than a step inside the agent
     * run. It makes prompt construction auditable — previously it happened
     * inside Sandcastle and left no trace of what the agent was actually asked.
     * And it keeps the prompt out of argv: a single argument is capped at
     * 128 KB, and prompts carry issue bodies and prior failure output, so a
     * large ticket would otherwise fail at exec time.
     *
     * Returns the path and a byte count. Never the text (invariant 3).
     */
    async renderPrompt(input: RenderPromptInput): Promise<RenderPromptResult> {
      const entry = requireWorkspace(input.workspaceId);
      return traced(
        'renderPrompt',
        { workspaceId: input.workspaceId, promptFile: input.promptFile, iteration: input.iteration },
        async () => {
          try {
            const template = await readFile(path.resolve(input.promptFile), 'utf8').catch(() => {
              throw Object.assign(
                new Error(`Prompt template ${input.promptFile} not found on this worker.`),
                { name: 'PromptError' }, // non-retryable: the file will not appear
              );
            });

            const rendered = substitute(template, input.promptArgs ?? {});

            // `.sdlc/` is scratch: the agent's own working notes, not part of
            // the change under review. Ignoring it inside the worktree keeps it
            // out of the diff a human is asked to approve.
            const scratchDir = path.join(entry.handle.worktreePath, '.sdlc');
            await mkdir(scratchDir, { recursive: true });
            await writeFile(path.join(scratchDir, '.gitignore'), '*\n', 'utf8');

            const fileName = `prompt-${input.iteration}.md`;
            await writeFile(path.join(scratchDir, fileName), rendered, 'utf8');

            const payload: RenderPromptResult = {
              // The path the CONTAINER will use, since that is who reads it.
              promptPath: `${CONTAINER_WORKDIR}/.sdlc/${fileName}`,
              promptBytes: Buffer.byteLength(rendered),
            };
            assertPayloadSize(payload, 'renderPrompt');
            return payload;
          } catch (error) {
            toApplicationFailure(error, {
              workspaceId: input.workspaceId,
              promptFile: input.promptFile,
            });
          }
        },
      );
    },

    /**
     * B4. Run the agent.
     *
     * This is where the seams between the runtime and Temporal meet, and each
     * one is a behaviour the migration had to keep:
     *
     *  CANCELLATION — the abort signal reaches the in-container process, not
     *  just the host-side `podman exec` client, which would otherwise leave the
     *  agent running (handled in runtime/podman.ts).
     *
     *  LIVENESS — heartbeats fire per output line AND on a 15s timer. The timer
     *  is not redundant: whether Kiro streams or buffers until exit is still
     *  unverified, and if it buffers, a purely line-driven loop
     *  heartbeats nothing and the activity dies at heartbeatTimeout looking
     *  hung.
     *
     *  RESUME-ON-RETRY — the checkpoint carries the session id, so a retry
     *  continues the conversation instead of restarting from the prompt. The id
     *  is heartbeated the moment it exists, before the run finishes, so it
     *  survives an attempt that dies mid-flight (item 6).
     */
    async invokeAgent(input: InvokeAgentInput): Promise<InvokeAgentResult> {
      const entry = requireWorkspace(input.workspaceId);
      const ctx = Context.current();
      await mkdir(deps.logRoot, { recursive: true });
      const logPath = path.join(
        deps.logRoot,
        `${input.workspaceId}-agent-${input.iteration ?? 0}-${ctx.info.attempt}.log`,
      );

      const previous = ctx.info.heartbeatDetails as AgentCheckpoint | undefined;
      const checkpoint: AgentCheckpoint = {
        sessionId: input.sessionId ?? previous?.sessionId,
        iteration: input.iteration ?? previous?.iteration ?? 0,
        commitCount: previous?.commitCount ?? 0,
        updatedAt: Date.now(),
        linesSeen: 0,
      };

      return traced(
        'invokeAgent',
        { workspaceId: input.workspaceId, iteration: checkpoint.iteration, attempt: ctx.info.attempt },
        async () => {
          if (!entry.handle.containerId) {
            throw sandboxLost(input.workspaceId, uniqueTaskQueue());
          }

          // Timer-driven liveness. Runs alongside the per-line heartbeats so a
          // buffered agent still reports in. The touch keeps the idle sweeper
          // from reading a four-hour run as a one-hour-idle workspace.
          const ticker = setInterval(() => {
            checkpoint.updatedAt = Date.now();
            try {
              ctx.heartbeat(checkpoint);
            } catch {
              // heartbeat() throws once cancellation is requested; the abort
              // path owns that transition, so a late tick must not crash the
              // worker as an unhandled error.
            }
            registry.touch(input.workspaceId);
          }, 15_000);
          ticker.unref?.();

          try {
            await deps.agentRunner.preflight(entry.handle.containerId);

            const result = await deps.agentRunner.run({
              containerId: entry.handle.containerId,
              promptPath: input.promptPath,
              sessionId: checkpoint.sessionId,
              idleTimeoutMs: (input.idleTimeoutSeconds ?? 600) * 1000,
              logPath,
              signal: ctx.cancellationSignal,
              onEvent: (event) => {
                if (event.type === 'line') {
                  checkpoint.linesSeen = (checkpoint.linesSeen ?? 0) + 1;
                  checkpoint.updatedAt = Date.now();
                  ctx.heartbeat(checkpoint);
                  return;
                }
                if (event.type === 'session') {
                  // Item 6: capture, heartbeat, continue — in that order.
                  checkpoint.sessionId = event.sessionId;
                  ctx.heartbeat(checkpoint);
                }
              },
            });

            checkpoint.sessionId = result.sessionId ?? checkpoint.sessionId;
            checkpoint.linesSeen = result.linesSeen;
            ctx.heartbeat(checkpoint);

            const payload: InvokeAgentResult = {
              exitCode: result.exitCode,
              completionSignal: result.completionSignal,
              sessionId: result.sessionId,
              logPath: result.logPath,
              linesSeen: result.linesSeen,
            };
            assertPayloadSize(payload, 'invokeAgent');
            return payload;
          } catch (error) {
            toApplicationFailure(error, {
              workspaceId: input.workspaceId,
              branch: entry.handle.branch,
              logPath,
              // Carried so the retry can resume even though this attempt failed.
              sessionId: checkpoint.sessionId,
            });
          } finally {
            clearInterval(ticker);
          }
        },
      );
    },

    /**
     * B2. Can this conversation be continued here?
     *
     * Never throws. Resume requires the captured store on THIS worker, and after
     * a re-provision onto a different host it will not be there; handing a
     * missing id to the agent fails the run for no reason. Degrading to a fresh
     * conversation costs continuity, never work — the commits are on the branch
     * (invariant 1).
     *
     * The decision used to be a log line inside runAgent. It is an event now,
     * so "why did the agent forget?" is answerable from history alone.
     */
    async resolveResumeSession(
      input: ResolveResumeSessionInput,
    ): Promise<ResolveResumeSessionResult> {
      const entry = requireWorkspace(input.workspaceId);
      return traced(
        'resolveResumeSession',
        { workspaceId: input.workspaceId, requested: input.requestedSessionId },
        async () => {
          if (!input.requestedSessionId) return { source: 'none' as const };

          const usable = await session
            .findSessionOnHost(deps.logRoot, input.requestedSessionId)
            .catch(() => false);

          if (usable) {
            return { sessionId: input.requestedSessionId, source: 'input' as const };
          }

          // Not an error. The next line in history will be a fresh run.
          console.warn(
            `[resolveResumeSession] session ${input.requestedSessionId} is not on this host — ` +
              `starting a fresh conversation. Prior commits remain on the branch.`,
          );
          return { source: 'none' as const };
        },
      );
    },

    /**
     * B3. Put a captured store back into this container.
     *
     * Only scheduled when B2 found something. `SessionNotFoundError` is
     * non-retryable: the file is either on this worker or it is not, and asking
     * three times does not change the answer. The workflow catches it and takes
     * the fresh path instead.
     */
    async restoreSession(input: RestoreSessionInput): Promise<RestoreSessionResult> {
      const entry = requireWorkspace(input.workspaceId);
      return traced(
        'restoreSession',
        { workspaceId: input.workspaceId, sessionId: input.sessionId },
        async () => {
          if (!entry.handle.containerId) throw sandboxLost(input.workspaceId, uniqueTaskQueue());
          try {
            const sessionFilePath = await session.restoreSession(
              entry.handle.containerId,
              input.sessionId,
              deps.logRoot,
            );
            const payload: RestoreSessionResult = { sessionFilePath };
            assertPayloadSize(payload, 'restoreSession');
            return payload;
          } catch (error) {
            toApplicationFailure(error, {
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
            });
          }
        },
      );
    },

    /**
     * B5. Take the store out before the container is destroyed.
     *
     * A missing store after a SUCCESSFUL run is a warning, not a failure. The
     * work is already committed to the branch; losing the conversation costs
     * the next attempt some context and nothing else. Failing the activity here
     * would turn a completed run into a retried one for no gain.
     */
    async captureSession(input: CaptureSessionInput): Promise<CaptureSessionResult> {
      const entry = requireWorkspace(input.workspaceId);
      return traced(
        'captureSession',
        { workspaceId: input.workspaceId, sessionId: input.expectedSessionId },
        async () => {
          if (!input.expectedSessionId || !entry.handle.containerId) return {};

          const sessionFilePath = await session
            .captureSession(entry.handle.containerId, input.expectedSessionId, deps.logRoot)
            .catch((error: unknown) => {
              console.warn(`[captureSession] ${input.expectedSessionId} could not be read:`, error);
              return undefined;
            });

          if (!sessionFilePath) {
            console.warn(
              `[captureSession] no store for ${input.expectedSessionId}; the next attempt starts fresh. ` +
                `Commits are on the branch regardless.`,
            );
          }

          const payload: CaptureSessionResult = {
            sessionId: sessionFilePath ? input.expectedSessionId : undefined,
            sessionFilePath,
          };
          assertPayloadSize(payload, 'captureSession');
          return payload;
        },
      );
    },

    /**
     * B6. Extract the agent's structured report from the transcript.
     *
     * Reads the log from disk rather than taking stdout as an argument: the
     * transcript can be megabytes, and it must never cross the activity
     * boundary (invariant 3). Only the parsed, schema-bounded object comes back.
     *
     * `StructuredOutputError` is deliberately NOT retried by Temporal. Running
     * the same extraction against the same file three times produces the same
     * failure three times. The useful retry is the workflow's attempt loop,
     * which runs the agent again with the failure fed back into the prompt —
     * a different input, and therefore a real chance of a different answer.
     */
    async extractReport(input: ExtractReportInput): Promise<ExtractReportResult> {
      return traced('extractReport', { logPath: input.logPath, tag: input.tag }, async () => {
        try {
          const transcript = await readFile(input.logPath, 'utf8');
          const output = await extractTagged(transcript, {
            tag: input.tag,
            schema: resolveSchema(input.schemaName),
          });

          const payload: ExtractReportResult = { output };
          assertPayloadSize(payload, 'extractReport');
          return payload;
        } catch (error) {
          toApplicationFailure(error, { logPath: input.logPath, tag: input.tag });
        }
      });
    },

    /** B7. What the agent actually committed, as shas. */
    async collectCommits(input: CollectCommitsInput): Promise<CollectCommitsResult> {
      const entry = requireWorkspace(input.workspaceId);
      return traced('collectCommits', { workspaceId: input.workspaceId }, async () => {
        try {
          const baseRef =
            input.baseRef ?? entry.handle.baseRef ?? (await worktree.detectBaseRef(entry.handle.worktreePath));
          const commitShas = await worktree.collectCommits(entry.handle.worktreePath, baseRef);

          const payload: CollectCommitsResult = { commitShas, baseRef };
          assertPayloadSize(payload, 'collectCommits');
          return payload;
        } catch (error) {
          toApplicationFailure(error, { workspaceId: input.workspaceId });
        }
      });
    },

    /* ------------------------------------------------------------------ *
     * C1-C4 — the publish chain.
     *
     * Split so that "what did the agent do" (C1) is a separate question from
     * "did the push work" (C3). A failed publish used to be one event that
     * could mean either.
     *
     * C2-C4 run git and gh INSIDE the container, which is not incidental:
     * GH_TOKEN exists only in the container's environment, so it is never on
     * the host and can never reach a Temporal payload.
     * ------------------------------------------------------------------ */

    /** C1. Reuses the same base detection as B7 — the diff base is one idea, not two. */
    async detectPublishBase(workspaceId: string): Promise<DetectPublishBaseResult> {
      const entry = requireWorkspace(workspaceId);
      return traced('detectPublishBase', { workspaceId }, async () => {
        try {
          const baseRef =
            entry.handle.baseRef ?? (await worktree.detectBaseRef(entry.handle.worktreePath));
          const commitShas = await worktree.collectCommits(entry.handle.worktreePath, baseRef);

          const payload: DetectPublishBaseResult = { baseRef, commitShas };
          assertPayloadSize(payload, 'detectPublishBase');
          return payload;
        } catch (error) {
          toApplicationFailure(error, { workspaceId });
        }
      });
    },

    /**
     * C2. Is there a remote, and is it GitHub?
     *
     * Both questions are asked BEFORE anything tries to use the answer. A
     * bind-mounted local repo has no remote at all, so the commits are already
     * in the repo the operator is looking at — there is nothing to push, and
     * attempting it fails with "'origin' does not appear to be a git
     * repository". And a remote is not necessarily GitHub; it may be GitLab,
     * CodeCommit, or a bare repo on disk, in which case the branch is still
     * worth pushing but there is no PR to open.
     */
    async checkRemote(workspaceId: string): Promise<CheckRemoteResult> {
      const entry = requireWorkspace(workspaceId);
      return traced('checkRemote', { workspaceId }, async () => {
        const origin = await provision.execInWorkspace(
          entry.handle,
          ['git', 'remote', 'get-url', 'origin'],
          { idleTimeoutMs: 60_000 },
        );
        if (origin.exitCode !== 0) {
          return { hasRemote: false, isGitHub: false };
        }

        const gh = await provision.execInWorkspace(
          entry.handle,
          ['gh', 'repo', 'view', '--json', 'nameWithOwner'],
          { idleTimeoutMs: 120_000 },
        );

        const payload: CheckRemoteResult = { hasRemote: true, isGitHub: gh.exitCode === 0 };
        assertPayloadSize(payload, 'checkRemote');
        return payload;
      });
    },

    /** C3. Push. Argv form — no shell, so a branch name cannot be reinterpreted. */
    async pushBranch(workspaceId: string): Promise<PushBranchResult> {
      const entry = requireWorkspace(workspaceId);
      const ctx = Context.current();
      return traced('pushBranch', { workspaceId, branch: entry.handle.branch }, async () => {
        ctx.heartbeat({ stage: 'pushing' });
        const push = await provision.execInWorkspace(
          entry.handle,
          ['git', 'push', '-u', 'origin', entry.handle.branch],
          { idleTimeoutMs: 300_000 },
        );

        if (push.exitCode !== 0) {
          const output = tail(push.tail, 500);
          // A push fails transiently (network, remote hiccup) or permanently
          // (the token cannot write here). Retrying the second kind burns three
          // container round-trips to be told 403 three times, and buries the
          // real cause — a credential scope problem — under retry noise.
          const denied =
            /403|not granted|permission denied|authentication failed|could not read Username/i.test(
              output,
            );
          toApplicationFailure(
            Object.assign(new Error(`git push failed: ${output}`), {
              name: denied ? 'PushDeniedError' : 'PushError',
            }),
            { workspaceId, branch: entry.handle.branch },
          );
        }

        const payload: PushBranchResult = { pushed: true };
        assertPayloadSize(payload, 'pushBranch');
        return payload;
      });
    },

    /**
     * C4. Open the PR. Argv form — the title is untrusted input.
     *
     * Idempotent by construction: a create whose response was lost (worker
     * died after `gh` succeeded) is retried, and `gh pr create` on an existing
     * branch PR errors — so the PR for the branch is looked up FIRST, and an
     * "already exists" failure is resolved by looking it up again. A retried
     * C4 therefore adopts the PR it already opened instead of failing the run
     * or opening a duplicate.
     */
    async openPullRequest(input: OpenPullRequestInput): Promise<OpenPullRequestResult> {
      const entry = requireWorkspace(input.workspaceId);
      const ctx = Context.current();
      return traced('openPullRequest', { workspaceId: input.workspaceId }, async () => {
        ctx.heartbeat({ stage: 'opening-pr' });

        const existing = await findPullRequest(entry.handle, entry.handle.branch);
        if (existing) return existing;

        const created = await provision.execInWorkspace(
          entry.handle,
          [
            'gh', 'pr', 'create',
            '--title', input.title,
            '--body', input.body ?? 'Opened by a sandboxed agent via Temporal.',
            '--head', entry.handle.branch,
          ],
          { idleTimeoutMs: 300_000 },
        );

        if (created.exitCode !== 0) {
          // A lost create response lands here on retry: the PR exists by now.
          if (/already exists/i.test(created.tail)) {
            const adopted = await findPullRequest(entry.handle, entry.handle.branch);
            if (adopted) return adopted;
          }
          toApplicationFailure(
            Object.assign(new Error(`gh pr create failed: ${tail(created.tail, 500)}`), {
              name: 'PullRequestError',
            }),
            { workspaceId: input.workspaceId, branch: entry.handle.branch },
          );
        }

        const prUrl = created.tail.trim().split('\n').find((line) => line.startsWith('http'));
        const prNumber = prUrl ? Number(prUrl.split('/').pop()) : undefined;

        const payload: OpenPullRequestResult = {
          prUrl,
          prNumber: Number.isFinite(prNumber) ? prNumber : undefined,
        };
        assertPayloadSize(payload, 'openPullRequest');
        return payload;
      });
    },

    /* ------------------------------------------------------------------ *
     * D1-D3 — teardown.
     *
     * Semantics are unchanged and must stay so: these run in a non-cancellable
     * scope and NEVER fail the workflow. The three-way split exists purely so a
     * teardown that half-ran shows which third it reached.
     * ------------------------------------------------------------------ */

    /** D1. Idempotent; already-gone is success. */
    async stopContainer(workspaceId: string): Promise<StopContainerResult> {
      return traced('stopContainer', { workspaceId }, async () => {
        const entry = registry.lookup(workspaceId);
        const payload: StopContainerResult = { stopped: false };
        if (!entry?.handle.containerId) return payload;
        registry.setState(workspaceId, 'closing');
        try {
          await podman.removeContainer(entry.handle.containerId);
          payload.stopped = true;
        } catch (error) {
          console.error(`[stopContainer] ${workspaceId} failed:`, error);
        }
        assertPayloadSize(payload, 'stopContainer');
        return payload;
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
     * Pinned. Runs a command in the live sandbox.
     *
     * Returns a capped tail plus a log path, never full output (invariant 3).
     * Non-zero exit codes come back as data rather than throwing: a failing
     * test suite is something the workflow branches on, not an activity
     * failure to retry.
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
            registry.touch(input.workspaceId);
          },
        });

        const payload: ExecResult = {
          exitCode: result.exitCode,
          tail: tail(result.stdout, EXEC_TAIL_BYTES),
          logPath,
        };
        assertPayloadSize(payload, 'execInSandbox');
        return payload;
      } catch (error) {
        toApplicationFailure(error, { workspaceId: input.workspaceId, logPath });
      }
    },


  };
}

export type Activities = ReturnType<typeof createActivities>;

/**
 * The PR open for a branch, if there is one. Backs C4's idempotency: the
 * lookup is `gh pr view`, which exits non-zero when no PR exists — an expected
 * answer, not a failure.
 */
async function findPullRequest(
  handle: SandboxHandle,
  branch: string,
): Promise<OpenPullRequestResult | undefined> {
  const found = await provision.execInWorkspace(
    handle,
    ['gh', 'pr', 'view', branch, '--json', 'url,number'],
    { idleTimeoutMs: 120_000 },
  );
  if (found.exitCode !== 0) return undefined;

  try {
    const parsed = JSON.parse(found.tail.trim()) as { url?: string; number?: number };
    if (!parsed.url) return undefined;
    const payload: OpenPullRequestResult = {
      prUrl: parsed.url,
      prNumber: Number.isFinite(parsed.number) ? parsed.number : undefined,
    };
    assertPayloadSize(payload, 'findPullRequest');
    return payload;
  } catch {
    return undefined; // Unparseable answer: fall through to `gh pr create`.
  }
}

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

/**
 * `{{KEY}}` substitution for prompt templates.
 *
 * Deliberately the whole feature — a prompt is data, and evaluating shell out
 * of it inside the worker is a capability nothing here needs.
 *
 * An unreplaced placeholder is left standing rather than blanked, so a missing
 * argument is visible in the rendered prompt instead of silently becoming an
 * empty instruction.
 */
export function substitute(
  template: string,
  args: Record<string, string | number | boolean>,
): string {
  return template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key: string) =>
    key in args ? String(args[key]) : match,
  );
}
