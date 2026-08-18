/**
 * Kiro session store: locate, capture, restore.
 *
 * WHAT IS MEASURED AND WHAT IS ASSUMED — read this before trusting the file.
 *
 * Measured in Phase 0 against the real CLI (2.18.1):
 *   - the state directory is `~/.kiro`
 *   - `chat --list-sessions` is scoped to the CURRENT DIRECTORY, so sessions are
 *     path-keyed and §11 item 4's rewrite concern is real
 *   - `--format json` exists for that listing, which is what discovery should
 *     use rather than diffing human output
 *   - there are TWO stores, selected by `--session-source v1|v2`
 *
 * ASSUMED, because no authenticated run has ever been captured (§4.2 item 2):
 *   - the on-disk layout below — one JSON file per session under
 *     `~/.kiro/sessions/`, containing a `cwd` field
 *
 * Everything path-shaped is funnelled through `SESSION_DIR` and
 * `rewriteStoredCwd` so replacing the assumption is a change to this file
 * alone. When real fixtures land under `test/fixtures/kiro/`, they should be
 * pointed at these two functions first.
 *
 * A NOTE ON THE REWRITE. In this topology the worktree is always mounted at the
 * same container path (`CONTAINER_WORKDIR`), so a store recording the CONTAINER
 * cwd needs no rewriting — the value is identical across workspaces by
 * construction. The rewrite exists for the case where the store records
 * something host-shaped instead, which is exactly the case that would otherwise
 * fail silently: resume is ignored, the agent starts fresh, and every other
 * signal still says success (§11 item 4).
 */
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as podman from '#lib/runtime/podman';
import { CONTAINER_HOME, CONTAINER_WORKDIR } from '#lib/runtime/podman';
import { strippedContent } from '#lib/runtime/exec';

/** Assumed store location inside the container. See the header and CONTAINER_HOME. */
export const SESSION_DIR = `${CONTAINER_HOME}/.kiro/sessions`;

export class SessionNotFoundError extends Error {
  override readonly name = 'SessionNotFoundError';
}

/**
 * Session ids visible from the workspace directory.
 *
 * Tries the CLI first because it is the supported interface and knows about
 * both stores; falls back to reading the directory, which keeps discovery
 * working if the listing format changes under us.
 */
export async function listSessions(containerId: string): Promise<string[]> {
  const listed = await podman.exec(
    containerId,
    ['kiro-cli', 'chat', '--list-sessions', '--format', 'json'],
    { idleTimeoutMs: 60_000 },
  ).catch(() => undefined);

  if (listed?.exitCode === 0) {
    const ids = parseSessionList(listed.tail);
    if (ids.length > 0) return ids;
  }

  const listing = await podman.exec(
    containerId,
    ['sh', '-c', `ls -1 ${SESSION_DIR} 2>/dev/null || true`],
    { idleTimeoutMs: 60_000 },
  ).catch(() => undefined);

  return (listing?.tail ?? '')
    .split('\n')
    .map((line) => strippedContent(line))
    .filter((line) => line.endsWith('.json'))
    .map((line) => line.replace(/\.json$/, ''));
}

/**
 * Tolerant of both shapes the listing might take: an array of objects with an
 * id field, or plain lines. Unknown output yields nothing rather than throwing —
 * a failed lookup costs continuity, never work.
 */
export function parseSessionList(output: string): string[] {
  const text = output.trim();
  try {
    const parsed: unknown = JSON.parse(text.slice(text.indexOf('[')));
    if (Array.isArray(parsed)) {
      return parsed
        .map((entry) =>
          typeof entry === 'string'
            ? entry
            : ((entry as { sessionId?: string; id?: string })?.sessionId ??
              (entry as { id?: string })?.id),
        )
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
    }
  } catch {
    // Not JSON — fall through to the line form.
  }
  return text
    .split('\n')
    .map((line) => strippedContent(line).split(/\s+/)[0] ?? '')
    .filter((id) => /^[0-9a-zA-Z-]{8,}$/.test(id));
}

/**
 * B2's question: is this session actually usable on this worker?
 *
 * Asks the HOST, not the container — and the distinction is the whole point.
 * A fresh container cannot have the store yet; that is B3's job. What decides
 * whether resume is possible is whether some earlier run's B5 left a capture on
 * THIS machine's disk. Asking the container instead always answers "no" and
 * silently downgrades every run to a fresh conversation.
 *
 * After a re-provision onto a different worker the capture will not be there,
 * which is a true answer: the commits are on the branch either way (invariant
 * 1), so continuity is a bonus, not a requirement.
 */
export async function findSessionOnHost(logRoot: string, sessionId: string): Promise<boolean> {
  try {
    await access(hostSessionPath(logRoot, sessionId));
    return true;
  } catch {
    return false;
  }
}

/** Where a captured store lives on the worker between containers. */
export function hostSessionPath(logRoot: string, sessionId: string): string {
  return path.join(logRoot, 'sessions', `${sessionId}.json`);
}

/**
 * B5: copy the store container -> host so a later container can resume it.
 *
 * The container is destroyed at teardown, so without this every workspace
 * starts a cold conversation. Returns undefined when there is nothing to
 * capture, which is a warning-level fact rather than a failure.
 */
export async function captureSession(
  containerId: string,
  sessionId: string,
  logRoot: string,
): Promise<string | undefined> {
  const read = await podman.exec(
    containerId,
    ['sh', '-c', `cat ${SESSION_DIR}/${sessionId}.json 2>/dev/null || true`],
    { idleTimeoutMs: 60_000, tailBytes: 1024 * 1024 },
  ).catch(() => undefined);

  const contents = read?.tail?.trim();
  if (!contents || read?.exitCode !== 0) return undefined;
  // A truncation marker means the store is larger than the retained tail, and a
  // partial store is worse than none: it would restore as corrupt JSON.
  if (contents.startsWith('…[truncated')) return undefined;

  const destination = hostSessionPath(logRoot, sessionId);
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, contents, 'utf8');
  return destination;
}

/**
 * Rewrite whatever the store thinks its working directory was.
 *
 * Returns the text unchanged when there is no `cwd` to fix, so a store shape
 * without one costs nothing.
 */
export function rewriteStoredCwd(contents: string, cwd: string): string {
  try {
    const parsed = JSON.parse(contents) as Record<string, unknown>;
    if (typeof parsed.cwd !== 'string' || parsed.cwd === cwd) return contents;
    parsed.cwd = cwd;
    return JSON.stringify(parsed);
  } catch {
    return contents;
  }
}

/**
 * B3: copy the store host -> container, rewriting the recorded cwd.
 *
 * Written through the container's own shell rather than `podman cp` so the file
 * lands owned by the container user; a store the agent cannot read is the same
 * as no store, only harder to notice.
 */
export async function restoreSession(
  containerId: string,
  sessionId: string,
  logRoot: string,
): Promise<string> {
  const source = hostSessionPath(logRoot, sessionId);

  let contents: string;
  try {
    contents = await readFile(source, 'utf8');
  } catch {
    throw new SessionNotFoundError(
      `No captured session ${sessionId} on this worker (looked in ${source}). ` +
        `The run that created it finished on a different host, so its conversation ` +
        `cannot be continued here.`,
    );
  }

  const rewritten = rewriteStoredCwd(contents, CONTAINER_WORKDIR);
  const encoded = Buffer.from(rewritten, 'utf8').toString('base64');

  const written = await podman.exec(
    containerId,
    [
      'sh',
      '-c',
      `mkdir -p ${SESSION_DIR} && echo ${encoded} | base64 -d > ${SESSION_DIR}/${sessionId}.json`,
    ],
    { idleTimeoutMs: 60_000 },
  );

  if (written.exitCode !== 0) {
    throw new SessionNotFoundError(
      `Could not write session ${sessionId} into the container: ${strippedContent(written.tail).slice(0, 200)}`,
    );
  }

  return `${SESSION_DIR}/${sessionId}.json`;
}
