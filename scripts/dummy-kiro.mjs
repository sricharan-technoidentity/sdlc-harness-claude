#!/usr/bin/env node
/**
 * Dummy Kiro CLI — a development stand-in, NOT characterization evidence.
 *
 * The real `kiro-cli` publishes no Windows build and its API keys need a paid
 * tier, so the five questions in migration doc §4.2 are unanswered. This script
 * exists so `runtime/agents/kiro.ts` can be built and tested before those
 * answers arrive. It emulates the documented headless surface (§4.1) and
 * nothing more.
 *
 * The important design rule: where §4.2 asks a question, this script does NOT
 * pick an answer — it simulates BOTH branches, selected by env var, so the
 * runtime is forced to handle either. A stub that implemented only the
 * convenient branch would encode a guess and then confirm it, which is the
 * failure mode §16 rule 3 exists to prevent.
 *
 *   DUMMY_KIRO_MODE=stream|buffer   §4.2 item 1 / §11 item 13. `stream` emits
 *                                   lines as it works; `buffer` prints nothing
 *                                   until exit, which must degrade the per-line
 *                                   heartbeat to timed liveness rather than
 *                                   look like a hang.
 *   DUMMY_KIRO_LINES=<n>            how many work lines to emit (default 8)
 *   DUMMY_KIRO_DELAY_MS=<n>         gap between lines (default 250)
 *   DUMMY_KIRO_SILENT_MS=<n>        dead air before the first line, for
 *                                   exercising the idle watchdog (default 0)
 *   DUMMY_KIRO_COMPLETE=1|0         emit the completion token (default 1)
 *   DUMMY_KIRO_REPORT=1|0           emit a tagged report block for output.ts
 *                                   extraction (default 1)
 *   DUMMY_KIRO_TAG=<name>           tag to wrap the report in (default report)
 *   DUMMY_KIRO_NOISE=1|0            emit non-agent chatter on stdout, so the
 *                                   token scan and extractor must tolerate it
 *                                   (§11 item 14; default 1)
 *   DUMMY_KIRO_EXIT=<n>             force an exit code
 *   DUMMY_KIRO_FAIL=mcp             exit 3 when --require-mcp-startup is set
 *   DUMMY_KIRO_TOUCH=<path>         write a file in the cwd, so a caller has a
 *                                   real change to commit and collect
 *   KIRO_SESSION_DIR                session store root (default ~/.kiro/sessions)
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const VERSION = 'kiro-cli 2.0.0-dummy';
const argv = process.argv.slice(2);

const sessionDir = process.env.KIRO_SESSION_DIR?.trim() || join(homedir(), '.kiro', 'sessions');
const env = (key, fallback) => process.env[key]?.trim() || fallback;
const flag = (key, fallback) => env(key, fallback) !== '0';
const num = (key, fallback) => Number.parseInt(env(key, String(fallback)), 10) || 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readFlagValue(name) {
  const inline = argv.find((a) => a.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}

/**
 * Stand in for the agent's memory.
 *
 * If a previous turn mentioned a number and this turn asks what it was, name
 * it. That is exactly the drill:resume question, and answering it requires the
 * restored store — there is nowhere else the number could come from.
 */
function recallSummary(priorTurns, prompt) {
  if (/what number|remember earlier|previous message/i.test(prompt)) {
    for (const turn of [...priorTurns].reverse()) {
      const found = /\b(\d{6})\b/.exec(turn.prompt ?? '');
      if (found) return `The number was ${found[1]}`;
    }
    return 'The number was NONE';
  }
  return 'dummy run completed';
}

function listSessions() {
  mkdirSync(sessionDir, { recursive: true });
  const files = readdirSync(sessionDir).filter((f) => f.endsWith('.json'));
  if (files.length === 0) {
    console.log('No sessions found.');
    return;
  }
  // Shape mirrors what §8.3 needs: an id per line that can be diffed against a
  // pre-run listing to discover the session a run created.
  for (const file of files) {
    const id = file.replace(/\.json$/, '');
    let updatedAt = '';
    try {
      updatedAt = JSON.parse(readFileSync(join(sessionDir, file), 'utf8')).updatedAt ?? '';
    } catch {
      // A corrupt session file must not break discovery.
    }
    console.log(`${id}\t${updatedAt}`);
  }
}

/** Reads the prompt from argv, or from stdin when none was passed (§4.2 item 3). */
async function readPrompt() {
  const positional = argv.slice(argv.indexOf('chat') + 1).filter((a) => !a.startsWith('-'));
  const last = positional.at(-1);
  if (last) return last;

  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function chat() {
  const requireMcp = argv.includes('--require-mcp-startup');
  if (env('DUMMY_KIRO_FAIL', '') === 'mcp' && requireMcp) {
    process.stderr.write('failed to start MCP server "dummy": connection refused\n');
    process.exit(3);
  }

  const resumeId = readFlagValue('--resume-id');
  const sessionId = resumeId || randomUUID();
  const prompt = await readPrompt();

  const out = [];
  // In buffer mode nothing reaches stdout until exit — the degradation §11
  // item 13 warns about. In stream mode each line is flushed as produced.
  const mode = env('DUMMY_KIRO_MODE', 'stream');
  const emit = (line) => (mode === 'buffer' ? out.push(line) : process.stdout.write(`${line}\n`));

  // Read any restored conversation BEFORE producing output, so the report can
  // recall from it. This is what makes drill:resume decisive: run 2 can only
  // name the number if B3 actually put run 1's store back.
  const storePath = join(sessionDir, `${sessionId}.json`);
  let priorTurns = [];
  if (resumeId) {
    try {
      priorTurns = JSON.parse(readFileSync(storePath, 'utf8')).turns ?? [];
    } catch {
      process.stderr.write(`warning: no session ${resumeId} to resume; starting fresh\n`);
    }
  }

  const silentMs = num('DUMMY_KIRO_SILENT_MS', 0);
  if (silentMs > 0) await sleep(silentMs);

  emit(`session_id: ${sessionId}`);
  if (flag('DUMMY_KIRO_NOISE', '1')) {
    emit('warning: --trust-all-tools grants every tool without prompting');
  }

  const lines = num('DUMMY_KIRO_LINES', 8);
  const delay = num('DUMMY_KIRO_DELAY_MS', 250);
  for (let i = 1; i <= lines; i += 1) {
    if (delay > 0) await sleep(delay);
    emit(`[${i}/${lines}] working on: ${prompt.slice(0, 60).replace(/\s+/g, ' ').trim()}`);
  }

  const touch = env('DUMMY_KIRO_TOUCH', '');
  if (touch) {
    writeFileSync(touch, `written by dummy kiro at ${new Date().toISOString()}\n`);
    emit(`edited ${touch}`);
  }

  if (flag('DUMMY_KIRO_REPORT', '1')) {
    const tag = env('DUMMY_KIRO_TAG', 'report');
    emit(`<${tag}>`);
    emit(
      JSON.stringify({
        summary: recallSummary(priorTurns, prompt),
        testsPass: true,
        filesChanged: touch ? [touch] : [],
      }),
    );
    emit(`</${tag}>`);
  }

  if (flag('DUMMY_KIRO_COMPLETE', '1')) emit('<promise>COMPLETE</promise>');

  // Session store: written last so a capture step has something to find, and
  // so a resumed run can prove it read the earlier one (the drill:resume idea).
  mkdirSync(sessionDir, { recursive: true });
  const turns = [...priorTurns, { prompt, at: new Date().toISOString() }];
  writeFileSync(
    storePath,
    JSON.stringify({ sessionId, cwd: process.cwd(), updatedAt: new Date().toISOString(), turns }, null, 2),
  );

  if (mode === 'buffer') process.stdout.write(`${out.join('\n')}\n`);
  process.exit(num('DUMMY_KIRO_EXIT', 0));
}

if (argv.includes('--version') || argv[0] === 'version') {
  console.log(VERSION);
} else if (argv.includes('--list-sessions')) {
  listSessions();
} else if (argv[0] === 'chat') {
  await chat();
} else {
  process.stderr.write(`${VERSION}\nusage: kiro-cli chat --no-interactive --trust-all-tools [--resume-id <id>] "<prompt>"\n`);
  process.exit(2);
}
