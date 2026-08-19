/**
 * Composes a worktree and a container into a SandboxHandle.
 *
 * This is the replacement for Sandcastle's `createSandbox()`, split so that the
 * activity layer can schedule each step separately. Nothing
 * here is durable: the handle lives in one process's memory, and losing it
 * costs a re-provision, not the work (invariant 1).
 */
import { join } from 'node:path';
import * as podman from '#lib/runtime/podman';
import { CONTAINER_WORKDIR } from '#lib/runtime/podman';
import { SANDBOX_LOST } from '#lib/errors';
import { execStream, type ExecOutcome } from '#lib/runtime/exec';

/**
 * A live workspace on THIS host.
 *
 * Deliberately not serializable — it names a container and a directory that
 * exist on one machine, which is exactly why worker affinity exists.
 */
export interface SandboxHandle {
  workspaceId: string;
  branch: string;
  baseRef: string;
  /** Host clone the worktree was cut from. Needed to remove the worktree later. */
  repoPath: string;
  worktreePath: string;
  containerId?: string;
}

export interface VerifyResult {
  podmanVersion: string;
  gitVersion: string;
  agentVersion?: string;
  uidGidOk: boolean;
  /** Numeric uid:gid observed inside the container. Reference, not content. */
  containerUser: string;
}

/**
 * Run a command in the workspace container. Argv form preferred.
 *
 * A dead container is NOT a non-zero exit. Callers treat non-zero as data —
 * a failing test suite, a missing remote — and a dead container masquerading
 * as one poisons that decision (the publish chain read it as "no remote").
 * So it throws sandbox-lost here, where the workspace handle is known, and the
 * workflow re-provisions from the branch instead.
 */
export async function execInWorkspace(
  handle: SandboxHandle,
  command: string[] | string,
  options: Parameters<typeof podman.exec>[2] = {},
): Promise<ExecOutcome> {
  if (!handle.containerId) {
    throw Object.assign(
      new Error(`Workspace ${handle.workspaceId} has no container; startContainer has not run.`),
      { name: 'CwdError' },
    );
  }
  const result = await podman.exec(handle.containerId, command, options);
  if (podman.isContainerGone(result)) {
    throw Object.assign(
      new Error(
        `Container ${handle.containerId.slice(0, 12)} for workspace ${handle.workspaceId} is gone ` +
          `(exit ${result.exitCode}). The workspace must be re-provisioned from the branch.`,
      ),
      { name: SANDBOX_LOST },
    );
  }
  return result;
}

async function capture(handle: SandboxHandle, command: string[]): Promise<string> {
  const result = await execInWorkspace(handle, command, { idleTimeoutMs: 60_000 });
  return result.exitCode === 0 ? result.tail.trim().split('\n').pop()?.trim() ?? '' : '';
}

/**
 * The explicit "ready" marker (activity A5).
 *
 * Every check here is one that otherwise fails much later and much less
 * legibly. The uid/gid assertion is the important one: under rootless Podman a
 * container uid maps through a user namespace, so a mismatch does not announce
 * itself at start — it surfaces as a permission-denied at COMMIT time, after
 * the agent has done all its work. Asserting here turns that into a fast,
 * non-retryable failure with a cause attached.
 *
 * `safe.directory` and the git identity stay baked into the image rather than
 * being configured per run; this only verifies them.
 */
export async function verifyWorkspace(handle: SandboxHandle): Promise<VerifyResult> {
  const gitVersion = await capture(handle, ['git', '--version']);
  if (!gitVersion) {
    throw Object.assign(new Error(`git is not available inside the workspace container.`), {
      name: 'ImageNotFoundError',
    });
  }

  // git being INSTALLED is not the same as git being able to READ this
  // workspace. A linked worktree points at the parent clone by absolute host
  // path, so a missing `.git` mount produces a container where `git --version`
  // succeeds and every other git command fails. Resolving HEAD is the cheapest
  // question that distinguishes the two, and it is the one that matters:
  // invariant 1 needs commits, and commits need a resolvable repository.
  const head = await execInWorkspace(handle, ['git', 'rev-parse', '--abbrev-ref', 'HEAD'], {
    idleTimeoutMs: 60_000,
  });
  if (head.exitCode !== 0) {
    throw Object.assign(
      new Error(
        `git cannot resolve the worktree inside the container: ${head.tail.trim()}. ` +
          `A linked worktree's .git points at the parent clone by absolute path, so that path ` +
          `must be mounted at the same location inside the container.`,
      ),
      { name: 'CwdError' },
    );
  }

  const containerUser = await capture(handle, ['id', '-u']);
  const containerGroup = await capture(handle, ['id', '-g']);

  // Write-and-remove is the only assertion that actually proves the mount is
  // usable. Ownership numbers can look right while the filesystem refuses the
  // chmod git needs (the drvfs case), so probe the behaviour, not the metadata.
  const probe = await execInWorkspace(
    handle,
    ['sh', '-c', 'touch .sdlc-write-probe && chmod 600 .sdlc-write-probe && rm -f .sdlc-write-probe'],
    { idleTimeoutMs: 60_000 },
  );
  const uidGidOk = probe.exitCode === 0;
  if (!uidGidOk) {
    throw Object.assign(
      new Error(
        `The worktree mount is not writable by the container user (${containerUser}:${containerGroup}). ` +
          `Under rootless Podman a bare --user maps through a user namespace and owns nothing in the ` +
          `mount; --userns=keep-id is required. A Windows/drvfs worktree fails the same probe because ` +
          `chmod is unsupported there.`,
      ),
      { name: 'CwdError' },
    );
  }

  // The real engine version, not the container's status string — a provenance
  // field that records "running" answers the wrong question.
  const podmanVersion = await hostVersion();
  return { podmanVersion, gitVersion, uidGidOk, containerUser: `${containerUser}:${containerGroup}` };
}

/** `podman version 4.9.3` -> `4.9.3`. Best effort; provenance, never a gate. */
async function hostVersion(): Promise<string> {
  const result = await execStream(podman.containerBin(), ['--version'], { idleTimeoutMs: 30_000 });
  if (result.exitCode !== 0) return 'unknown';
  return result.tail.trim().replace(/^.*?\bversion\b\s*/i, '') || 'unknown';
}

export interface StartContainerOptions {
  image: string;
  ownerId: string;
  /** This worker's pinned queue — labelled on the container so the reaper can ask about liveness. */
  taskQueue: string;
  env?: Record<string, string | undefined>;
  user?: { uid: number; gid: number };
  network?: string;
  cpus?: string;
  extraMounts?: { source: string; target: string; readOnly?: boolean }[];
}

/** Activity A4's guts: create + start, returning the id and the in-container workdir. */
export async function startContainer(
  handle: SandboxHandle,
  options: StartContainerOptions,
): Promise<{ containerId: string; containerWorkdir: string }> {
  const containerId = await podman.createContainer({
    workspaceId: handle.workspaceId,
    image: options.image,
    worktreePath: handle.worktreePath,
    // Without the parent .git the worktree is a directory of files that git
    // refuses to touch — see the field comment in runtime/podman.ts.
    gitDir: join(handle.repoPath, '.git'),
    labels: {
      owner: options.ownerId,
      workspace: handle.workspaceId,
      repo: handle.repoPath,
      branch: handle.branch,
      queue: options.taskQueue,
    },
    env: options.env,
    user: options.user,
    network: options.network,
    cpus: options.cpus,
    extraMounts: options.extraMounts,
  });

  handle.containerId = containerId;
  return { containerId, containerWorkdir: CONTAINER_WORKDIR };
}
