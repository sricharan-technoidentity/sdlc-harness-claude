/**
 * Kiro CLI, headless.
 *
 * The whole integration surface is one command (migration doc §4.1):
 *
 *   kiro-cli chat --no-interactive --trust-all-tools "<prompt>"
 *
 * Every flag used here was verified against a real `kiro-cli chat --help`
 * (CLI 2.18.1) rather than taken from the plan — including
 * `--require-mcp-startup`, whose help text states exit code 3 verbatim. What is
 * NOT verified is the shape of the output: §4.2 items 1, 4 and 5 need an
 * authenticated run, and none has been captured. So this file assumes as little
 * as possible about the stream:
 *
 *   - it never requires a structured event format; it scans lines as text
 *   - it works whether output arrives incrementally or all at once at exit
 *     (risk register item 13), because the caller heartbeats on a timer as well
 *     as on lines
 *   - it tolerates non-agent chatter, since --no-interactive still writes
 *     warnings to stdout (risk register item 14)
 *
 * When real fixtures exist, the token scan and session parsing here are what
 * they should be tested against.
 */
import * as podman from '#lib/runtime/podman';
import { strippedContent } from '#lib/runtime/exec';
import {
  AgentAuthError,
  McpStartupError,
  type AgentInvocation,
  type AgentResult,
  type AgentRunner,
} from '#lib/runtime/agent';

const BIN = 'kiro-cli';

/** The token the prompts instruct the agent to print when it is done. */
export const COMPLETION_TOKEN = '<promise>COMPLETE</promise>';

/**
 * How long to keep reading after the completion token appears.
 *
 * The agent says it is finished before its subprocesses are: `gh`, git and MCP
 * servers can hold stdout open well past the last thing the agent itself said.
 * Cutting the stream at the token truncates their output; waiting for EOF can
 * hang on one that never closes. So: wait, but not indefinitely, and reset the
 * wait on anything further (risk register item 2).
 */
const COMPLETION_GRACE_MS = 60_000;

/** A credential probe that hangs is the failure we are looking for. */
const PREFLIGHT_TIMEOUT_MS = 30_000;

export interface KiroOptions {
  /** Maps from AGENT_EFFORT. low | medium | high | xhigh | max. */
  effort?: string;
  /** Named agent profile (--agent). */
  agent?: string;
  /** Model override (--model), from AGENT_MODEL. */
  model?: string;
  /** Fail the run if any MCP server fails to start. Exit 3. */
  requireMcpStartup?: boolean;
  /** Narrow the trusted tool set instead of trusting all of them. */
  trustTools?: string;
}

export function kiro(options: KiroOptions = {}): AgentRunner {
  return new KiroRunner(options);
}

class KiroRunner implements AgentRunner {
  readonly name = 'kiro';

  constructor(private readonly options: KiroOptions) {}

  /**
   * Bounded, non-interactive probe.
   *
   * `--list-sessions` is read-only and should answer immediately. On an
   * unauthenticated CLI it does not: it opens an SSO device-code login and
   * spins forever (docs/phase0-findings.md). That difference — answers quickly
   * versus does not answer — is the check. It needs no knowledge of where
   * credentials live, which is good, because that is exactly the thing that
   * differs between an API key and a cached SSO session.
   */
  async preflight(containerId: string): Promise<void> {
    const probe = await podman.exec(containerId, [BIN, 'chat', '--list-sessions', '--format', 'json'], {
      idleTimeoutMs: PREFLIGHT_TIMEOUT_MS,
    }).catch((error: unknown) => ({ exitCode: -1, tail: String(error), lines: 0 }));

    if (probe.exitCode === 0) return;

    const output = strippedContent(probe.tail);
    if (/device\?user_code=|Logging in|No output for/i.test(output)) {
      throw new AgentAuthError(
        `${BIN} has no usable credentials: a read-only --list-sessions probe did not return ` +
          `within ${PREFLIGHT_TIMEOUT_MS / 1000}s and appears to be waiting on an interactive SSO login. ` +
          `Authenticate inside the agent image (or supply KIRO_API_KEY) before running the fleet — ` +
          `an unauthenticated agent does not fail, it hangs for the whole activity timeout.`,
      );
    }

    throw new AgentAuthError(`${BIN} preflight failed (exit ${probe.exitCode}): ${output.slice(0, 300)}`);
  }

  async version(containerId: string): Promise<string | undefined> {
    const result = await podman
      .exec(containerId, [BIN, '--version'], { idleTimeoutMs: 30_000 })
      .catch(() => undefined);
    if (!result || result.exitCode !== 0) return undefined;
    return strippedContent(result.tail).split('\n').pop()?.trim();
  }

  /**
   * The prompt goes in through the container's own shell, not through argv from
   * here.
   *
   * A single argv argument is capped at 128 KB and prompts carry issue bodies
   * and previous failure output, so passing one directly is a size bomb waiting
   * for a big ticket (risk register item 1). Whether the real CLI accepts a
   * bare stdin prompt is §4.2 item 3 and still unanswered, so this uses the
   * fallback the plan specifies either way: render to a file, and let the
   * container read it.
   */
  private buildCommand(invocation: AgentInvocation): string {
    const args = [BIN, 'chat', '--no-interactive'];

    args.push(this.options.trustTools ? `--trust-tools=${this.options.trustTools}` : '--trust-all-tools');
    if (invocation.sessionId) args.push('--resume-id', shellQuote(invocation.sessionId));
    if (this.options.agent) args.push('--agent', shellQuote(this.options.agent));
    if (this.options.model) args.push('--model', shellQuote(this.options.model));
    if (this.options.effort) args.push('--effort', shellQuote(this.options.effort));
    if (this.options.requireMcpStartup) args.push('--require-mcp-startup');

    return `${args.join(' ')} "$(cat ${shellQuote(invocation.promptPath)})"`;
  }

  async run(invocation: AgentInvocation): Promise<AgentResult> {
    const command = this.buildCommand(invocation);

    let sessionId = invocation.sessionId;
    let completionSignal: string | undefined;
    let linesSeen = 0;

    // The grace window runs on our own controller so it can end the exec
    // without looking like a cancellation to the caller.
    const graceController = new AbortController();
    let graceTimer: NodeJS.Timeout | undefined;
    const armGrace = () => {
      if (graceTimer) clearTimeout(graceTimer);
      graceTimer = setTimeout(() => graceController.abort(), COMPLETION_GRACE_MS);
      graceTimer.unref?.();
    };

    const signal = anySignal([invocation.signal, graceController.signal]);

    const result = await podman
      .exec(containerId(invocation), command, {
        shell: true,
        logPath: invocation.logPath,
        idleTimeoutMs: invocation.idleTimeoutMs,
        signal,
        onLine: (line) => {
          linesSeen += 1;
          const content = strippedContent(line);
          invocation.onEvent?.({ type: 'line', line, meaningful: content.length > 0 });

          // Item 6: surface the id the instant it exists, so a retry can resume
          // even if this attempt dies before returning. Capture, then notify.
          if (!sessionId) {
            const found = parseSessionId(content);
            if (found) {
              sessionId = found;
              invocation.onEvent?.({ type: 'session', sessionId: found });
            }
          }

          // Item 14: the token may share a line with other text, so scan for it
          // rather than comparing the whole line.
          if (!completionSignal && content.includes(COMPLETION_TOKEN)) {
            completionSignal = COMPLETION_TOKEN;
            invocation.onEvent?.({ type: 'completion', signal: COMPLETION_TOKEN });
          }
          // Item 2: any further output extends the window.
          if (completionSignal) armGrace();
        },
      })
      .finally(() => {
        if (graceTimer) clearTimeout(graceTimer);
      });

    // Buffered output (§4.2 item 1, unresolved) means the per-line scan above
    // never ran during the process — everything arrives at once at the end. The
    // tail is bounded, so this is a second look at what we kept, not a re-read
    // of the whole stream.
    if (!completionSignal && result.tail.includes(COMPLETION_TOKEN)) {
      completionSignal = COMPLETION_TOKEN;
    }
    if (!sessionId) sessionId = parseSessionId(result.tail);

    if (result.exitCode === 3 && this.options.requireMcpStartup) {
      throw new McpStartupError(
        `An MCP server failed to start and --require-mcp-startup was set. ` +
          `Retrying a broken MCP configuration cannot help; fix the config. Transcript: ${invocation.logPath}`,
      );
    }

    return {
      // A grace-window cutoff is a completed run, not a failure: the agent said
      // it was done and only a subprocess was still holding the pipe.
      exitCode: graceController.signal.aborted && completionSignal ? 0 : result.exitCode,
      sessionId,
      completionSignal,
      logPath: invocation.logPath,
      linesSeen,
    };
  }
}

function containerId(invocation: AgentInvocation): string {
  return invocation.containerId;
}

/**
 * Best-effort session id extraction.
 *
 * Kiro's real headless output shape is §4.2 item 2 and unverified, so this
 * accepts the plausible spellings rather than committing to one. Returning
 * undefined is safe: a missing session id costs conversation continuity on the
 * next attempt, never work, because the commits are on the branch (invariant 1).
 */
export function parseSessionId(text: string): string | undefined {
  const patterns = [
    /"session_?id"\s*:\s*"([0-9a-zA-Z-]{8,})"/i,
    /\bsession[ _-]?id\s*[:=]\s*([0-9a-zA-Z-]{8,})/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

/** Single-quote for POSIX sh. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Abort when any input signal aborts. `AbortSignal.any` is not in Node 22 LTS. */
function anySignal(signals: (AbortSignal | undefined)[]): AbortSignal {
  const controller = new AbortController();
  for (const signal of signals) {
    if (!signal) continue;
    if (signal.aborted) {
      controller.abort();
      break;
    }
    signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return controller.signal;
}
