/**
 * Kiro CLI, headless.
 *
 * The whole integration surface is one command:
 *
 *   kiro-cli chat --no-interactive --trust-all-tools "<prompt>"
 *
 * Every flag used here was verified against a real `kiro-cli chat --help`
 * (CLI 2.18.1) rather than taken from the plan — including
 * `--require-mcp-startup`, whose help text states exit code 3 verbatim. What is
 * NOT verified is the shape of the output: that needs an authenticated run, and
 * none has been captured. So this file assumes as little
 * as possible about the stream:
 *
 *   - it never requires a structured event format; it scans lines as text
 *   - it works whether output arrives incrementally or all at once at exit,
 *     because the caller heartbeats on a timer as well
 *     as on lines
 *   - it tolerates non-agent chatter, since --no-interactive still writes
 *     warnings to stdout
 *
 * When real fixtures exist, the token scan and session parsing here are what
 * they should be tested against.
 */
import * as podman from '#lib/runtime/podman';
import { strippedContent } from '#lib/runtime/exec';
import { SANDBOX_LOST } from '#lib/errors';
import {
  AgentAuthError,
  McpStartupError,
  type AgentInvocation,
  type AgentResult,
  type AgentRunner,
} from '#lib/runtime/agent';
import { addUsage, type IterationUsage } from '#lib/types';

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
 * wait on anything further.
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
   * spins forever. That difference — answers quickly
   * versus does not answer — is the check. It needs no knowledge of where
   * credentials live, which is good, because that is exactly the thing that
   * differs between an API key and a cached SSO session.
   */
  async preflight(containerId: string): Promise<void> {
    const probe = await podman.exec(containerId, [BIN, 'chat', '--list-sessions', '--format', 'json'], {
      idleTimeoutMs: PREFLIGHT_TIMEOUT_MS,
    }).catch((error: unknown) => ({ exitCode: -1, tail: String(error), lines: 0 }));

    // A dead container is not an auth problem — and AgentAuthError is
    // non-retryable, so misclassifying it here would kill a recoverable run.
    if (podman.isContainerGone(probe)) {
      throw Object.assign(
        new Error(`Container ${containerId.slice(0, 12)} is gone; re-provision from the branch.`),
        { name: SANDBOX_LOST },
      );
    }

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
   * for a big ticket. Whether the real CLI accepts a
   * bare stdin prompt is still unanswered, so this uses the fallback that works
   * either way: render to a file, and let the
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
    let usage: IterationUsage | undefined;

    // The grace window ends the STREAM, not the work. It is wired as the soft
    // signal: firing it resolves the exec as a completed run and leaves both
    // the process and the container alone. Routing it through the hard `signal`
    // instead would kill the agent's process tree and REJECT the run — turning
    // an agent that already said COMPLETE into a failed attempt that then gets
    // retried from the top.
    const graceController = new AbortController();
    let graceTimer: NodeJS.Timeout | undefined;
    const armGrace = () => {
      if (graceTimer) clearTimeout(graceTimer);
      graceTimer = setTimeout(() => graceController.abort(), COMPLETION_GRACE_MS);
      graceTimer.unref?.();
    };

    const result = await podman
      .exec(invocation.containerId, command, {
        shell: true,
        logPath: invocation.logPath,
        idleTimeoutMs: invocation.idleTimeoutMs,
        signal: invocation.signal,
        softSignal: graceController.signal,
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

          // Cost accounting. Scanned off the stream rather than the session
          // store so a run that dies before capture still reports what it
          // spent — the expensive failure is exactly the one worth costing.
          const reported = parseUsage(content);
          if (reported) usage = addUsage(usage, reported);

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

    // Buffered output means the per-line scan above
    // never ran during the process — everything arrives at once at the end. The
    // tail is bounded, so this is a second look at what we kept, not a re-read
    // of the whole stream.
    if (!completionSignal && result.tail.includes(COMPLETION_TOKEN)) {
      completionSignal = COMPLETION_TOKEN;
    }
    if (!sessionId) sessionId = parseSessionId(result.tail);

    // The container dying mid-run is sandbox loss, not an agent failure.
    if (podman.isContainerGone(result)) {
      throw Object.assign(
        new Error(
          `Container ${invocation.containerId.slice(0, 12)} died mid-run (exit ${result.exitCode}); ` +
            `re-provision from the branch.`,
        ),
        { name: SANDBOX_LOST },
      );
    }

    if (result.exitCode === 3 && this.options.requireMcpStartup) {
      throw new McpStartupError(
        `An MCP server failed to start and --require-mcp-startup was set. ` +
          `Retrying a broken MCP configuration cannot help; fix the config. Transcript: ${invocation.logPath}`,
      );
    }

    return {
      // A grace-window cutoff resolves the exec as a completed run (exit 0)
      // already: the agent said it was done and only a subprocess was still
      // holding the pipe.
      exitCode: result.exitCode,
      sessionId,
      completionSignal,
      logPath: invocation.logPath,
      linesSeen,
      usage,
    };
  }
}

/**
 * Best-effort session id extraction.
 *
 * Kiro's real headless output shape is unverified, so this
 * accepts the plausible spellings rather than committing to one. Returning
 * undefined is safe: a missing session id costs conversation continuity on the
 * next attempt, never work, because the commits are on the branch (invariant 1).
 */
/**
 * Token usage reported on one line, if that line reports any.
 *
 * Tolerant by necessity and by design, the same way `parseSessionId` is: the
 * real CLI's output shape is unverified (§4.2 item 5 is open), so this accepts
 * the shapes a Claude-backed CLI plausibly emits — snake_case as the Anthropic
 * and Bedrock APIs report it, camelCase as a JS wrapper would — and returns
 * undefined for everything else.
 *
 * Undefined rather than zeroes is the important half. A run whose usage was
 * never reported must not be indistinguishable from a run that genuinely cost
 * nothing, because the difference is "we cannot bill this" versus "this was
 * free". Zeroes here would quietly become a cost report that reads as accurate.
 *
 * When authenticated fixtures exist, this is the function to test against them.
 */
export function parseUsage(text: string): IterationUsage | undefined {
  const read = (...names: string[]): number | undefined => {
    for (const name of names) {
      const match = new RegExp(`"?\\b${name}\\b"?\\s*[:=]\\s*(\\d+)`, 'i').exec(text);
      if (match?.[1]) return Number(match[1]);
    }
    return undefined;
  };

  const inputTokens = read('input_tokens', 'inputTokens');
  const outputTokens = read('output_tokens', 'outputTokens');
  // Neither half present means this line is not a usage report at all.
  if (inputTokens === undefined && outputTokens === undefined) return undefined;

  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    cacheCreationInputTokens:
      read('cache_creation_input_tokens', 'cacheCreationInputTokens') ?? 0,
    cacheReadInputTokens: read('cache_read_input_tokens', 'cacheReadInputTokens') ?? 0,
  };
}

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
