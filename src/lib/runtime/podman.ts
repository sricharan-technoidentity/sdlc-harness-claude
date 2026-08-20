/**
 * Container lifecycle via the Podman CLI.
 *
 * Replaces Sandcastle's `docker()` provider. Podman is daemonless and rootless
 * by default, which matches this design: the worker process owns its
 * containers, and a compromised agent container does not imply root on the
 * host.
 *
 * LABELS ARE THE AUTHORITY. Sandcastle exposed no container id and accepted no
 * labels, so the old reaper had to match containers by bind-mount source and
 * keep pid-keyed ownership files on disk. Creating the
 * containers ourselves makes that indirection unnecessary: every container
 * carries `sdlc.owner=<bootId>`, and a label query is the single source of
 * truth. Names are cosmetic and are never matched on.
 *
 * `create` then `start`, not `run`: creating first gives us the container id
 * before anything executes, so a start that hangs is still attributable and
 * still reapable.
 */
import { randomUUID } from 'node:crypto';
import { execChecked, execStream, type ExecOptions, type ExecOutcome } from '#lib/runtime/exec';

/** Where the worktree is mounted inside every agent container. */
export const CONTAINER_WORKDIR = '/home/agent/workspace';

/**
 * The agent's home inside the container, set explicitly.
 *
 * `--userns=keep-id` injects a passwd entry for the HOST uid, and that entry
 * displaces the image's `ENV HOME`. Measured result: `printenv HOME` comes back
 * EMPTY. Anything that writes to `~` then fails — and Kiro's session store is
 * `~/.kiro`, so resume would break with no obvious cause. Setting HOME at
 * creation is the fix; nothing may rely on the image's default.
 */
export const CONTAINER_HOME = '/home/agent';

/** Bounded wait for a created container to report running. */
const START_TIMEOUT_MS = 60_000;
const START_POLL_MS = 500;

/** Where an exec drops its pid so a later abort can find the process tree. */
const EXEC_PID_DIR = '/tmp';

/**
 * Record the pid, then BECOME the command.
 *
 * `exec "$@"` replaces the shell image in place, so the pid written a moment
 * earlier is the pid of the real command — no bookkeeping, no race, nothing to
 * clean up. The redirection is allowed to fail: a container with an unwritable
 * /tmp should still run its command, and the only thing lost is kill precision
 * (abort falls back to stopping the container).
 */
const PID_WRAPPER = 'echo $$ > "$1" 2>/dev/null; shift; exec "$@"';

/**
 * Kill the recorded process GROUP, then the bare pid if the group is gone.
 *
 * Exits 0 whenever the kill could be attempted, INCLUDING when there was
 * nothing to kill: an abort that arrives before the command started has
 * succeeded by definition. A non-zero exit means the shell never ran, which is
 * the only signal that should escalate to killing the container.
 */
const KILL_TREE =
  'p=$(cat "$1" 2>/dev/null); [ -n "$p" ] || exit 0; ' +
  'kill -KILL -"$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null; exit 0';

export class ContainerStartTimeoutError extends Error {
  override readonly name = 'ContainerStartTimeoutError';
}
export class ImageNotFoundError extends Error {
  override readonly name = 'ImageNotFoundError';
}
export class CwdError extends Error {
  override readonly name = 'CwdError';
}

export interface ContainerLabels {
  /** Per-boot owner id. What the reaper queries. */
  owner: string;
  workspace: string;
  repo: string;
  branch: string;
  /**
   * The owner's pinned task queue. The reaper asks Temporal whether that queue
   * still has a poller before touching a foreign container — a live sibling's
   * containers are not orphans, and only the server knows which workers are
   * actually polling.
   */
  queue: string;
}

export interface CreateContainerOptions {
  workspaceId: string;
  image: string;
  worktreePath: string;
  /**
   * The parent clone's `.git` directory, mounted at its own host path.
   *
   * A linked worktree's `.git` is a FILE containing
   * `gitdir: <repoPath>/.git/worktrees/<id>` — an absolute HOST path. Mount only
   * the worktree and every git command inside the container fails with
   * "fatal: not a git repository", because the directory that pointer names is
   * not there. Since the pointer is absolute and git resolves it verbatim, the
   * mount has to land at the SAME path inside the container rather than
   * somewhere tidier.
   *
   * Read-write, and it has to be: a commit writes objects into the parent
   * `.git/objects` and refs under `.git/worktrees/<id>`. Without this, invariant
   * 1 ("git is the durable store") cannot hold — the agent can edit files but
   * cannot commit them.
   */
  gitDir?: string;
  /** Additional bind mounts, e.g. a tool the image does not ship. */
  extraMounts?: { source: string; target: string; readOnly?: boolean }[];
  labels: ContainerLabels;
  env?: Record<string, string | undefined>;
  /** Host uid:gid the mount is owned by. Paired with --userns=keep-id; see below. */
  user?: { uid: number; gid: number };
  network?: string;
  cpus?: string;
  /**
   * SELinux relabelling for every bind mount.
   *
   * `'z'` (the default) relabels shared, so more than one container may read
   * the mount; `'Z'` relabels private to this container; `false` disables
   * relabelling entirely.
   *
   * The default is not neutral, and that is deliberate. On a host with SELinux
   * enforcing — RHEL, CentOS Stream, Fedora, which is most of what an
   * enterprise runs — a bind mount without a relabel option is mounted with the
   * host's label and the container is denied access to it. The failure is a
   * permission-denied inside the container at the first write, long after
   * anything points at the mount. A host without SELinux ignores the suffix, so
   * defaulting to `'z'` costs nothing where it does not apply.
   *
   * `'Z'` is the tighter setting and is wrong here: the parent clone's `.git`
   * is shared by every worktree container on the host, and a private relabel
   * makes the SECOND container's git fail on a directory the first one
   * relabelled out from under it.
   */
  selinuxLabel?: 'z' | 'Z' | false;
}

export function containerBin(): string {
  return process.env.CONTAINER_BIN?.trim() || 'podman';
}

/**
 * `:z` / `:Z` / nothing, appended to a `--volume` argument.
 *
 * `SELINUX_LABEL` is the deployment knob, the same shape as `CONTAINER_BIN`: a
 * host that needs something other than the default sets it once rather than
 * every pipeline passing an option. An unrecognised value fails loudly instead
 * of quietly falling back — a typo here produces exactly the
 * permission-denied-much-later failure the default exists to prevent.
 */
export function selinuxSuffix(label?: 'z' | 'Z' | false): string {
  const resolved = label ?? envSelinuxLabel();
  return resolved === false ? '' : `:${resolved}`;
}

function envSelinuxLabel(): 'z' | 'Z' | false {
  const raw = process.env.SELINUX_LABEL?.trim();
  if (!raw) return 'z';
  if (raw === 'z' || raw === 'Z') return raw;
  if (['false', 'off', 'none', 'disabled'].includes(raw.toLowerCase())) return false;
  throw new CwdError(
    `SELINUX_LABEL="${raw.slice(0, 32)}" is not a valid mount relabel option. ` +
      `Use "z" (shared, the default), "Z" (private), or "false" to disable relabelling.`,
  );
}

/**
 * Reject worktree paths that live on a Windows filesystem.
 *
 * A `C:\...` path was expected to fail to mount or mount the wrong thing, and
 * the check began as a fail-fast guard against that. Measurement on Podman
 * 5.8.3 says otherwise: `C:\...` paths translate fine and mount the right
 * directory. The check is kept, for a DIFFERENT and worse reason found by the
 * same drill:
 *
 *   a Windows path reaches the container through WSL's drvfs, which synthesizes
 *   permissions (everything reports 0:0 mode 0777) and refuses `chmod` from a
 *   non-root uid. `git init` then fails with "could not set 'core.filemode'",
 *   so the agent cannot commit — and invariant 1 says the commit IS the durable
 *   state. It works only if the container runs as root, which throws away the
 *   rootless isolation Podman was chosen for.
 *
 * So this rejects both spellings of the same mistake: a `C:\...` path and the
 * `/mnt/<drive>/...` path it translates to. Non-retryable: a misconfigured
 * worker should fail loudly on the first attempt, not three times.
 */
export function assertMountablePath(worktreePath: string): void {
  const windowsDrive = /^[A-Za-z]:[\\/]/.test(worktreePath);
  const wslDriveMount = /^\/mnt\/[a-z](\/|$)/.test(worktreePath);
  if (!windowsDrive && !wslDriveMount) return;

  throw new CwdError(
    `WORKTREE_ROOT resolves to "${worktreePath}", which is on a Windows filesystem. ` +
      `Bind-mounting it works, but drvfs does not support chmod for a non-root user, so ` +
      `git cannot write inside the container and no commit can land. ` +
      `Move WORKTREE_ROOT onto a Linux-native filesystem (for example /home/<user>/worktrees ` +
      `inside the WSL2 distro) and run the worker there.`,
  );
}

function labelArgs(labels: ContainerLabels): string[] {
  return [
    '--label', `sdlc.owner=${labels.owner}`,
    '--label', `sdlc.workspace=${labels.workspace}`,
    '--label', `sdlc.repo=${labels.repo}`,
    '--label', `sdlc.branch=${labels.branch}`,
    '--label', `sdlc.queue=${labels.queue}`,
  ];
}

/**
 * Create and start a container for a workspace.
 *
 * On uid/gid: `--user` alone is wrong under rootless Podman. The container's
 * uid maps through a user namespace, so `--user 1000:1000` lands on subuid
 * 100999 on the host, which owns nothing in the bind mount — every write is
 * denied and the failure surfaces much later as a permission error at commit
 * time. `--userns=keep-id` maps the invoking user through unchanged, which is
 * what makes the mount writable.
 */
export async function createContainer(options: CreateContainerOptions): Promise<string> {
  assertMountablePath(options.worktreePath);

  // Cosmetic. Labels are the authority — but the name also makes a retried
  // create detect its own half-completed predecessor (below).
  const name = `sdlc-agent-${options.workspaceId}`;
  const relabel = selinuxSuffix(options.selinuxLabel);
  const args = [
    'create',
    '--name', name,
    ...labelArgs(options.labels),
    '--volume', `${options.worktreePath}:${CONTAINER_WORKDIR}${relabel}`,
    '--workdir', CONTAINER_WORKDIR,
  ];

  if (options.gitDir) {
    assertMountablePath(options.gitDir);
    // Same path inside as outside — see the field comment. Not negotiable.
    args.push('--volume', `${options.gitDir}:${options.gitDir}${relabel}`);
  }

  for (const mount of options.extraMounts ?? []) {
    assertMountablePath(mount.source);
    args.push(
      '--volume',
      `${mount.source}:${mount.target}${mount.readOnly ? ':ro' : ''}${relabel}`,
    );
  }

  if (options.user) {
    args.push('--userns=keep-id', '--user', `${options.user.uid}:${options.user.gid}`);
  }
  if (options.network) args.push('--network', options.network);
  if (options.cpus) args.push('--cpus', options.cpus);

  // See CONTAINER_HOME: keep-id leaves HOME empty, which breaks every tool that
  // writes to `~`. Set before the caller's env so an explicit override wins.
  args.push('--env', `HOME=${CONTAINER_HOME}`);

  // Secrets exist in the container environment and nowhere else — never in a
  // prompt, never in an activity result, never in a Temporal payload.
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value) args.push('--env', `${key}=${value}`);
  }

  args.push(options.image, 'sleep', 'infinity');

  let created: ExecOutcome;
  try {
    created = await execChecked(containerBin(), args, { idleTimeoutMs: START_TIMEOUT_MS });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A missing image is a deployment mistake; retrying pulls the same nothing.
    if (/no such image|image not known|unable to find image|manifest unknown/i.test(message)) {
      throw new ImageNotFoundError(
        `Image "${options.image}" is not available to ${containerBin()}. Build it with npm run image:build.`,
      );
    }
    // The name encodes the workspace id, so a conflict can only be a previous
    // attempt of THIS activity that created the container and then died before
    // the id was recorded. Remove the half-recorded attempt and create afresh —
    // without this the retry fails on the name and a recoverable blip becomes
    // a failed run.
    if (/already in use|container name .* already exists/i.test(message)) {
      await removeContainer(name);
      created = await execChecked(containerBin(), args, { idleTimeoutMs: START_TIMEOUT_MS });
    } else {
      throw error;
    }
  }

  const containerId = created.tail.trim().split('\n').pop()?.trim() ?? '';
  if (!/^[0-9a-f]{12,64}$/.test(containerId)) {
    throw new ContainerStartTimeoutError(
      `${containerBin()} create did not return a container id (got "${containerId.slice(0, 64)}").`,
    );
  }

  await execChecked(containerBin(), ['start', containerId], { idleTimeoutMs: START_TIMEOUT_MS });
  await waitUntilRunning(containerId);
  return containerId;
}

async function waitUntilRunning(containerId: string): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const state = await inspect(containerId);
    if (state?.running) return;
    if (Date.now() > deadline) {
      throw new ContainerStartTimeoutError(
        `Container ${containerId.slice(0, 12)} did not reach running within ${START_TIMEOUT_MS / 1000}s ` +
          `(last state: ${state?.status ?? 'unknown'}).`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, START_POLL_MS));
  }
}

export interface ContainerState {
  id: string;
  running: boolean;
  status: string;
}

export async function inspect(containerId: string): Promise<ContainerState | undefined> {
  const result = await execStream(
    containerBin(),
    ['inspect', containerId, '--format', '{{.Id}}\t{{.State.Running}}\t{{.State.Status}}'],
    { idleTimeoutMs: 30_000 },
  );
  if (result.exitCode !== 0) return undefined;

  const [id, running, status] = result.tail.trim().split('\n').pop()?.split('\t') ?? [];
  if (!id) return undefined;
  return { id, running: running === 'true', status: status ?? 'unknown' };
}

export interface ExecInContainerOptions extends Omit<ExecOptions, 'shell'> {
  /**
   * Run the command through `sh -c` inside the container. Off by default —
   * argv form is preferred and is what every internal caller
   * uses. Only callers that genuinely need pipes or redirection set this.
   */
  shell?: boolean;
}

/**
 * Run a command inside a container.
 *
 * NO `--` separator, and this is not an oversight. `docker exec` tolerates one;
 * podman does not — it forwards `--` to the OCI runtime as the executable name
 * and the exec dies with "executable file `--` not found in $PATH" (measured on
 * podman 4.9.3). Podman stops parsing its own flags at the container argument,
 * so everything after it is already the command.
 */
export async function exec(
  containerId: string,
  command: string[] | string,
  options: ExecInContainerOptions = {},
): Promise<ExecOutcome> {
  const inner = options.shell || typeof command === 'string'
    ? ['sh', '-c', typeof command === 'string' ? command : command.join(' ')]
    : command;

  const { shell: _shell, onAbort, ...rest } = options;

  // Every exec records its in-container pid, so an abort can kill THAT process
  // tree instead of the container. Killing the container was the old
  // behaviour and it was wrong in both directions: an idle timeout is
  // classified retryable, and the retry then ran against a container the
  // timeout itself had destroyed; and a single cancelled step took the whole
  // sandbox with it, so every later activity failed with "container state
  // improper" — which is why "worker lost mid-run -> run completes" failed.
  const pidFile = `${EXEC_PID_DIR}/${randomUUID()}.pid`;

  return execStream(containerBin(), execArgv(containerId, inner, pidFile), {
    ...rest,
    // Killing the local `podman exec` client leaves the in-container process
    // running. Signal the work itself, and fall back to the container only if
    // we could not reach the process at all — stopping the work is the
    // guarantee, and a sandbox that outlives a cancelled step is a bonus, not
    // a licence to leave the agent running.
    onAbort: async () => {
      await onAbort?.();
      if (!(await killExecTree(containerId, pidFile))) await killOnCancel(containerId);
    },
  });
}

/**
 * The full `podman exec` argv, pid wrapper included.
 *
 * Separated from `exec` so the shape can be asserted without a container: this
 * is the layer where an interpolated value would stop being data, and where the
 * HOME flag and the wrapper's positional arguments have to line up exactly.
 *
 * HOME has to be set on the EXEC too, not just at creation. Measured: with
 * `--userns=keep-id`, `podman exec` re-derives the environment from the
 * injected passwd entry and the container's own HOME does not survive —
 * `printenv HOME` comes back empty even when `podman run --env HOME=...` was
 * given. Every tool writing to `~` fails, silently and much later.
 */
export function execArgv(containerId: string, inner: string[], pidFile: string): string[] {
  return [
    'exec',
    '--env',
    `HOME=${CONTAINER_HOME}`,
    containerId,
    // `sh -c <script> <$0> <$1...>`: the script is fixed text and every caller
    // value arrives as a positional parameter, so nothing the caller supplies
    // is ever parsed as script.
    'sh',
    '-c',
    PID_WRAPPER,
    'sh',
    pidFile,
    ...inner,
  ];
}

/**
 * Kill one exec'd process tree, leaving the container running.
 *
 * `podman exec` gives the exec'd process its own process group and session
 * (measured: pid == pgid == sid), so a negative-pid signal reaches the command
 * AND everything it spawned — `npm test` and its children, the agent and its
 * subprocesses. That property is what makes process-scoped cancellation
 * possible at all; without it there is no handle on the tree.
 *
 * Returns whether the kill could be ATTEMPTED. A pid file that is missing or
 * empty means nothing had started yet, which is success — there is nothing
 * running to stop. Only an unreachable container or a shell that will not run
 * returns false, and that is the one case worth escalating to a container kill.
 */
export async function killExecTree(containerId: string, pidFile: string): Promise<boolean> {
  try {
    const result = await execStream(
      containerBin(),
      ['exec', containerId, 'sh', '-c', KILL_TREE, 'sh', pidFile],
      { idleTimeoutMs: 30_000 },
    );
    return result.exitCode === 0;
  } catch (error) {
    console.warn(`[podman] exec-tree kill in ${containerId.slice(0, 12)} failed:`, error);
    return false;
  }
}

/** Stop the work where it runs. Best-effort: the caller is already cancelling. */
export async function killOnCancel(containerId: string): Promise<void> {
  try {
    await execStream(containerBin(), ['kill', '--signal', 'SIGKILL', containerId], {
      idleTimeoutMs: 30_000,
    });
  } catch (error) {
    console.warn(`[podman] kill ${containerId.slice(0, 12)} failed:`, error);
  }
}

/**
 * Did this exec fail because the CONTAINER is gone, rather than because the
 * command failed?
 *
 * The distinction is load-bearing: a command's non-zero exit is data the
 * workflow branches on (a failing test suite), but a dead container means the
 * sandbox is lost and the workspace must be re-provisioned. Misreading the
 * second as the first feeds "container state improper" back to the agent as if
 * it were test output.
 *
 * Matched on podman's own error text, not the exit code alone — an exec'd
 * command can itself exit 125, so the phrase is what carries the signal.
 */
export function isContainerGone(outcome: { exitCode: number; tail: string }): boolean {
  return (
    outcome.exitCode !== 0 &&
    /can only create exec sessions for running containers|container state improper|no such container/i.test(
      outcome.tail,
    )
  );
}

/** Idempotent. A container that is already gone is a success, not an error. */
export async function removeContainer(containerId: string): Promise<void> {
  const result = await execStream(containerBin(), ['rm', '-f', containerId], {
    idleTimeoutMs: 60_000,
  });
  if (result.exitCode === 0) return;
  if (/no such container|no container with name/i.test(result.tail)) return;
  throw Object.assign(
    new Error(`${containerBin()} rm -f ${containerId.slice(0, 12)} failed: ${result.tail.trim()}`),
    { name: 'ExecError' },
  );
}

export interface OwnedContainer {
  id: string;
  owner: string;
  workspaceId?: string;
  branch?: string;
  /** The owning worker's pinned task queue — its liveness is the reaper's test. */
  queue?: string;
}

/**
 * Containers carrying an sdlc owner label, optionally narrowed to one owner.
 *
 * Uses `--format json`, NOT a Go template over `{{.Labels}}`. That template
 * renders a Go map — `map[sdlc.owner:abc sdlc.branch:x]`, space-separated with
 * colons — and the first version of this parser split on commas and `=`, so it
 * matched nothing. The reaper therefore listed containers, found no owner on any
 * of them, and silently reaped zero: label-based ownership looked fixed while
 * the mechanism was inert. `{{.Label "k"}}` is not available on podman 4.9.3
 * either.
 *
 * The `--filter` is server-side and was always correct; only the parsing was
 * wrong, and that was measured against a real podman rather than reasoned about.
 */
export async function listOwned(bootId?: string): Promise<OwnedContainer[]> {
  const filter = bootId ? `label=sdlc.owner=${bootId}` : 'label=sdlc.owner';
  const result = await execStream(
    containerBin(),
    ['ps', '-a', '--filter', filter, '--format', 'json'],
    { idleTimeoutMs: 60_000, tailBytes: 4 * 1024 * 1024 },
  );
  if (result.exitCode !== 0) {
    console.warn(`[podman] could not list containers: ${result.tail.trim().slice(0, 200)}`);
    return [];
  }

  return parseContainerList(result.tail);
}

/** Exported for testing: the JSON shape podman actually emits. */
export function parseContainerList(json: string): OwnedContainer[] {
  const start = json.indexOf('[');
  if (start < 0) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(json.slice(start));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const out: OwnedContainer[] = [];
  for (const entry of parsed) {
    const row = entry as { Id?: string; ID?: string; Labels?: Record<string, string> };
    const id = row.Id ?? row.ID;
    const owner = row.Labels?.['sdlc.owner'];
    if (!id || !owner) continue;
    out.push({
      id,
      owner,
      workspaceId: row.Labels?.['sdlc.workspace'],
      branch: row.Labels?.['sdlc.branch'],
      queue: row.Labels?.['sdlc.queue'],
    });
  }
  return out;
}

