/**
 * Spawn-and-stream: the one place this runtime runs a child process.
 *
 * Everything else in `runtime/` composes this. Four behaviours here are
 * load-bearing and each exists because its absence produced a real failure
 * mode:
 *
 *  1. ARGV FORM IS PREFERRED. A shell string interpolating
 *     caller data is an injection surface; issue titles and branch names are
 *     attacker-adjacent. `shell: true` is retained only for callers that
 *     genuinely need pipes or redirection, and they say so explicitly.
 *
 *  2. OUTPUT IS BOUNDED IN PROCESS MEMORY. Keeping the whole
 *     stream to slice a tail off the end is the bug — a chatty build can be
 *     hundreds of megabytes. `RollingTail` retains a fixed byte budget and
 *     discards the rest as it arrives; the full stream goes to disk, never to
 *     a payload (invariant 3).
 *
 *  3. THE IDLE WATCHDOG RESETS ON MEANINGFUL OUTPUT. The obvious rule is "any
 *     output line, parseable or not", and that is right for the case it was
 *     written for: a process that is talking is alive even when nothing it
 *     says is understood.
 *
 *     Measurement found a case it was not written for. An unauthenticated Kiro
 *     CLI does not fail — it opens an interactive SSO login and spins forever,
 *     emitting a continuous progress line. Under "any output resets the timer"
 *     that hang reads as perfect health and burns invokeAgent's four-hour
 *     ceiling. So a line only counts as progress if it still says something
 *     after spinner glyphs and ANSI control sequences are stripped, and if it
 *     is not a verbatim repeat of the line before it. Both refinements are
 *     conservative: real work produces varied output.
 *
 *  4. `onLine` ERRORS ARE SWALLOWED. The callback is
 *     usually a Temporal heartbeat. A throwing heartbeat must not kill the
 *     stream reader and turn a healthy run into a truncated one.
 */
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { EXEC_TAIL_BYTES } from '#lib/types';

/** Default silence before a command is declared stalled. */
const DEFAULT_IDLE_TIMEOUT_MS = 600_000;

/**
 * Spinner and progress glyphs: braille cycles, block elements, geometric shapes.
 * Stripping these is what turns "▰▰▰▱▱▱▱ Logging in..." into "Logging in...",
 * which the repeat check then recognises as one thing said over and over.
 */
const PROGRESS_GLYPHS = /[─-▟■-◿⠀-⣿]/g;
const ANSI_ESCAPES = /\x1b\[[0-9;?]*[A-Za-z]/g;

/** The visible content of a line, with decoration removed. */
export function strippedContent(line: string): string {
  return line
    .replace(ANSI_ESCAPES, '')
    .replace(/\r/g, '')
    .replace(PROGRESS_GLYPHS, '')
    .trim();
}

export interface ExecOptions {
  /**
   * Run through a shell. Off by default — see behaviour 1 above. Only set this
   * when the command genuinely needs pipes, redirection, or `$(...)`.
   */
  shell?: boolean;
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Called per output line, stdout and stderr interleaved in arrival order. */
  onLine?: (line: string) => void;
  /** Silence budget. Resets on every MEANINGFUL line (behaviour 3). 0 disables it. */
  idleTimeoutMs?: number;
  /**
   * Does this line count as progress? Defaults to "it has content once
   * decoration is stripped, and it is not a verbatim repeat". Override for a
   * command whose legitimate output really is repetitive.
   */
  isProgress?: (line: string, previous: string | undefined) => boolean;
  /** Cancellation. On abort, `onAbort` runs first so a container-side kill can land. */
  signal?: AbortSignal;
  /**
   * Soft abort — the caller considers the work DONE and wants the stream ended,
   * not the work killed.
   *
   * Unlike `signal`, this kills only the local client process and RESOLVES with
   * what was captured. Nothing is signalled inside the container: the agent
   * already declared completion (that is the only state a caller arms this
   * from), and the container belongs to the workspace lifecycle, not to this
   * stream. Killing the container here would turn a completed run into a lost
   * sandbox.
   */
  softSignal?: AbortSignal;
  /**
   * Kill the work where it actually runs. A `podman exec` client dies without
   * taking the in-container process with it, so the
   * caller supplies the real kill here.
   */
  onAbort?: () => void | Promise<void>;
  /** Full stream destination. Absent means the output is only tailed. */
  logPath?: string;
  /** Retained tail budget. Defaults to the 4 KB payload cap. */
  tailBytes?: number;
}

export interface ExecOutcome {
  exitCode: number;
  /** Last `tailBytes` of interleaved output — the only part that may reach a payload. */
  tail: string;
  /** Lines seen. A count, not the content. */
  lines: number;
  logPath?: string;
}

export class ExecError extends Error {
  override readonly name: string = 'ExecError';
}

/** Silence beyond the idle budget. Retryable — a stall may not recur. */
export class AgentIdleTimeoutError extends Error {
  override readonly name = 'AgentIdleTimeoutError';
  constructor(idleMs: number, readonly lines: number) {
    super(`No output for ${Math.round(idleMs / 1000)}s (${lines} line(s) seen before the stall).`);
  }
}

/**
 * Fixed-budget tail.
 *
 * Holds at most `limit` bytes regardless of how much is written through it,
 * which is the difference between bounding the RESULT and bounding MEMORY.
 * Missing the latter while the former looks correct is the easy mistake here.
 */
export class RollingTail {
  private chunks: Buffer[] = [];
  private bytes = 0;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    while (this.bytes > this.limit && this.chunks.length > 1) {
      this.bytes -= this.chunks.shift()!.length;
    }
    // A single chunk larger than the budget is trimmed in place rather than
    // kept whole; otherwise one enormous line defeats the bound.
    if (this.bytes > this.limit && this.chunks.length === 1) {
      const only = this.chunks[0]!;
      this.chunks[0] = only.subarray(only.length - this.limit);
      this.bytes = this.limit;
    }
  }

  toString(truncated: boolean): string {
    const text = Buffer.concat(this.chunks).toString('utf8');
    if (!truncated) return text;
    const newline = text.indexOf('\n');
    const trimmed = newline >= 0 ? text.slice(newline + 1) : text;
    return `…[truncated, full output at logPath]\n${trimmed}`;
  }
}

/**
 * Run a command, streaming its output.
 *
 * Resolves with a non-zero `exitCode` rather than throwing: a failing test
 * suite is data the workflow branches on, not an activity failure to retry.
 * Only the watchdog and spawn failures throw.
 */
export async function execStream(
  command: string,
  args: string[],
  options: ExecOptions = {},
): Promise<ExecOutcome> {
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const tail = new RollingTail(options.tailBytes ?? EXEC_TAIL_BYTES);
  let totalBytes = 0;
  let lines = 0;

  if (options.logPath) await mkdir(path.dirname(options.logPath), { recursive: true });
  const logStream = options.logPath ? createWriteStream(options.logPath, { flags: 'a' }) : undefined;

  const child = spawn(command, args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    shell: options.shell ?? false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  return await new Promise<ExecOutcome>((resolve, reject) => {
    let settled = false;
    let idleTimer: NodeJS.Timeout | undefined;
    let pending = '';
    let lastMeaningful: string | undefined;

    const outcome = (exitCode: number): ExecOutcome => ({
      exitCode,
      tail: tail.toString(totalBytes > (options.tailBytes ?? EXEC_TAIL_BYTES)),
      lines,
      logPath: options.logPath,
    });

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      options.signal?.removeEventListener('abort', onAbort);
      options.softSignal?.removeEventListener('abort', onSoftAbort);
      logStream?.end();
      fn();
    };

    const armWatchdog = () => {
      if (idleTimeoutMs <= 0) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        void abortWork();
        child.kill('SIGKILL');
        finish(() => reject(new AgentIdleTimeoutError(idleTimeoutMs, lines)));
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const abortWork = async () => {
      // Behaviour: kill the real process first. The local client dying does not
      // stop work running inside a container.
      try {
        await options.onAbort?.();
      } catch (error) {
        console.warn('[exec] onAbort failed:', error);
      }
    };

    function onAbort() {
      void abortWork();
      child.kill('SIGKILL');
      finish(() => reject(new ExecError(`Cancelled: ${command}`)));
    }

    // Soft abort: the work is done, only the pipe is still open. Kill the local
    // client and resolve as a completed run — the container is left running.
    function onSoftAbort() {
      child.kill('SIGKILL');
      finish(() => resolve(outcome(0)));
    }

    const emit = (line: string) => {
      lines += 1;

      // Behaviour 3. The watchdog resets only for a line that says something
      // new; a spinner repeating itself is not evidence of progress.
      const content = strippedContent(line);
      const progress = options.isProgress
        ? options.isProgress(line, lastMeaningful)
        : content.length > 0 && content !== lastMeaningful;
      if (progress) {
        lastMeaningful = content;
        armWatchdog();
      }

      // Behaviour 4. The callback is a heartbeat; its failure is not this
      // stream's problem and must not truncate the run.
      try {
        options.onLine?.(line);
      } catch (error) {
        console.warn('[exec] onLine callback threw (ignored):', error);
      }
    };

    const consume = (chunk: Buffer) => {
      totalBytes += chunk.length;
      tail.push(chunk);
      logStream?.write(chunk);

      pending += chunk.toString('utf8');
      const parts = pending.split('\n');
      pending = parts.pop() ?? '';
      for (const line of parts) emit(line);
    };

    child.stdout.on('data', consume);
    child.stderr.on('data', consume);

    child.on('error', (error) => {
      finish(() => reject(new ExecError(`Failed to spawn ${command}: ${error.message}`)));
    });

    child.on('close', (code) => {
      if (pending.length > 0) emit(pending);
      finish(() => resolve(outcome(code ?? -1)));
    });

    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });

    if (options.softSignal?.aborted) onSoftAbort();
    else options.softSignal?.addEventListener('abort', onSoftAbort, { once: true });

    armWatchdog();
  });
}

/**
 * Run a command and require success.
 *
 * The runtime's internal git and podman calls use this: a failed `podman
 * create` is not data to branch on, it is a failure with a cause worth naming.
 */
export async function execChecked(
  command: string,
  args: string[],
  options: ExecOptions & { errorName?: string } = {},
): Promise<ExecOutcome> {
  const outcome = await execStream(command, args, options);
  if (outcome.exitCode !== 0) {
    throw Object.assign(
      new ExecError(`${command} ${args[0] ?? ''} exited ${outcome.exitCode}: ${outcome.tail.trim()}`),
      { name: options.errorName ?? 'ExecError' },
    );
  }
  return outcome;
}
