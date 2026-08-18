/**
 * Spawn-and-stream: the one place this runtime runs a child process.
 *
 * Everything else in `runtime/` composes this. Four behaviours here are
 * load-bearing and each exists because its absence produced a real failure
 * mode (finding numbers refer to docs/Findings.md):
 *
 *  1. ARGV FORM IS PREFERRED (findings 28/29). A shell string interpolating
 *     caller data is an injection surface; issue titles and branch names are
 *     attacker-adjacent. `shell: true` is retained only for callers that
 *     genuinely need pipes or redirection, and they say so explicitly.
 *
 *  2. OUTPUT IS BOUNDED IN PROCESS MEMORY (finding 30). Keeping the whole
 *     stream to slice a tail off the end is the bug — a chatty build can be
 *     hundreds of megabytes. `RollingTail` retains a fixed byte budget and
 *     discards the rest as it arrives; the full stream goes to disk, never to
 *     a payload (invariant 3).
 *
 *  3. THE IDLE WATCHDOG RESETS ON ANY OUTPUT LINE (risk register item 3),
 *     parseable or not. A process that is talking is alive even when nothing
 *     it says is understood.
 *
 *  4. `onLine` ERRORS ARE SWALLOWED (risk register item 10). The callback is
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
  /** Silence budget. Resets on every line. 0 disables the watchdog. */
  idleTimeoutMs?: number;
  /** Cancellation. On abort, `onAbort` runs first so a container-side kill can land. */
  signal?: AbortSignal;
  /**
   * Kill the work where it actually runs. A `podman exec` client dies without
   * taking the in-container process with it (risk register item 5), so the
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
 * Finding 30 was the latter being missed while the former looked correct.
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

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      options.signal?.removeEventListener('abort', onAbort);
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

    const emit = (line: string) => {
      lines += 1;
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
      armWatchdog(); // Behaviour 3: any output is liveness.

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
      finish(() =>
        resolve({
          exitCode: code ?? -1,
          tail: tail.toString(totalBytes > (options.tailBytes ?? EXEC_TAIL_BYTES)),
          lines,
          logPath: options.logPath,
        }),
      );
    });

    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });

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
