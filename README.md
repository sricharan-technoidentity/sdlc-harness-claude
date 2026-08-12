# Sandcastle × Temporal

Durable, auditable, human-gated execution of coding agents in isolated sandboxes.

[Sandcastle](https://github.com/mattpocock/sandcastle) solves **isolation**: it cuts a git worktree,
bind-mounts it into a container, runs a coding agent inside, and collects the commits. It does not
solve **durability** — if the process orchestrating `run()` dies forty minutes into an agent run,
the run is gone, and there is no retry policy, audit trail, approval gate, or fleet visibility.

Temporal solves exactly that set. Neither library covers the other's gap, and each exposes the seams
needed to connect them. This repo is that connection.

> **Why build it.** Temporal publishes a
> [Sandbox Orchestration Harness](https://github.com/temporal-community/sandbox-orchestration-harness),
> but it is Go-only and operates at *tool-call* granularity — the workflow dispatches individual
> `exec` calls to Modal/E2B/Daytona. Sandcastle is TypeScript and operates at *whole-coding-agent*
> granularity. No bridge existed.

---

## What you get

```
┌──────────────────────────────────────────────────────────────┐
│ WORKFLOW  (deterministic — never imports sandcastle)         │
│   step sequencing · retry policy · test-fix loop             │
│   approval gate · recovery from worker loss                  │
└───────────────────────────┬──────────────────────────────────┘
                            │  proxyActivities + Signals/Queries
┌───────────────────────────┴──────────────────────────────────┐
│ ACTIVITY  (side effects — owns the sandcastle import)        │
│   provisionWorkspace · runAgent · execInSandbox              │
│   publishBranch · teardownWorkspace                          │
└───────────────────────────┬──────────────────────────────────┘
                            │  @ai-hero/sandcastle
┌───────────────────────────┴──────────────────────────────────┐
│ SANDBOX   git worktree on worker disk ──bind-mount──> Docker │
└──────────────────────────────────────────────────────────────┘

Workers run on your infra. Temporal Cloud holds orchestration state only —
never source code. See invariant 3.
```

`src/lib/` is the reusable core and knows nothing about issues or PRs.
`src/example/` is one pipeline built on it. **To build a different pipeline, replace `example/` and
leave `lib/` alone.**

---

## Quick start

Requires Node 22 (`nvm use`), Docker, and a Temporal Cloud namespace.

```bash
nvm use                       # repo pins Node 22 via .nvmrc
npm install                   # also installs the secret-guard git hook
cp .env.example .env          # then fill in the values

npm run image:build           # agent sandbox image (~2 min first time)
npm run check:connection      # gate A: both Temporal connection paths
npm run check:bundle          # gate B: #lib/* resolves through webpack, offline
npm test                      # 29 tests, no Docker or Cloud needed
npm run drill:agent -- <repo> # full agent path against real Docker, no Cloud
npm run audit -- <id>         # prove no source/secrets reached event history

npm run worker                # terminal 1
npm run start                 # terminal 2 — ping round trip
```

Then the real thing, against any local git repo:

```bash
npm run start -- --issue 1 --repo /path/to/repo --title "sum() subtracts instead of adding"

# workflow parks at the approval gate; in another terminal:
npm run approve -- --workflow-id <id> --status     # live progress (Query)
npm run approve -- --workflow-id <id>              # approve      (Signal)
npm run approve -- --workflow-id <id> --reject     # reject
```

---

## The three invariants

Everything else follows from these.

### 1. Git is the durable store; the worktree is a cache

Every run uses `branchStrategy: { type: 'branch', branch: 'agent/<workflowId>' }`. Sandcastle's
other strategies (`head`, `merge-to-head`) write to the host's active branch and its README flags
them as racy under concurrency — `lib/` rejects them.

Because each attempt commits to a named branch, **losing a worker costs a local checkout, not the
work**. Recovery is a re-clone and a `git checkout`.

### 2. Workflow code never imports sandcastle

Temporal's workflow bundler runs in a deterministic V8 isolate with no Node built-ins.
`src/lib/workflow.ts` and `src/lib/activities.ts` share only `import type`, which erases at compile
time. `npm run check:bundle` prints the bundle contents — `src/lib/workflow.ts` should be the only
`lib` file listed. If `activities.ts`, `schemas.ts`, or `zod` appear, the boundary has leaked.

### 3. Payloads carry references, never content

Everything crossing the workflow/activity boundary is serialized into Temporal Cloud's event
history. Agent stdout, diffs, and test output are exactly the proprietary content that must not
leave your network — and Temporal caps payloads at ~2 MB regardless.

So activities return `{ branch, commitShas, exitCode, logPath, summary }`. Full transcripts stay on
the worker's disk. Enforced, not merely intended:

| Guard | Direction | Where |
|---|---|---|
| No credentials in `repoUrl` | **in** | `assertNoEmbeddedCredentials()` in `src/lib/repo.ts` |
| 64 KB cap on any activity result | out | `assertPayloadSize()` |
| 4 KB cap on command output, keeping the tail | out | `tail()` |
| 1 KB cap on error detail strings | out | `sanitiseDetails()` |
| Bounded strings/arrays in output schemas | out | `src/lib/schemas.ts` |
| No fenced blocks or multi-line source in agent prose | out | `prose()` in `src/lib/schemas.ts` |

**Inputs count too — this is easy to miss.** Workflow *arguments* are serialized into event history
exactly like results, and every guard above except the first runs only on the way out. A real leak
happened here: passing `https://x-access-token:<pat>@github.com/...` so cloning would authenticate
put a GitHub PAT into Temporal Cloud. `assertPayloadSize` never saw it; the pre-commit hook never
saw it (no file involved); only `npm run audit` caught it.

The fix is that the token is never in the payload at all. The workflow carries a clean URL; the
**worker** injects `GH_TOKEN` at clone time from its own environment, resets the stored remote to
the clean URL, and the **container** authenticates pushes through a git credential helper reading
the env var. The token exists in process memory and nowhere else.

Verify it against a real run:

```bash
npm run audit -- <workflow-id>
```

**Read this before trusting your own audit:** Temporal base64-encodes payload `data`. Grepping the
raw history JSON finds nothing and looks like a pass — a false negative that sails through review.
`scripts/audit-history.ts` decodes every payload first.

### The limit of invariant 3

The guards above govern what the **plumbing** carries. They cannot govern what a model writes into a
free-text field.

A real run produced this in event history: *"Changed `a - b` to `a + b` in sum.js."* No file
contents, no diff — but source fragments nonetheless, because the agent quoted the code while
describing its change. On a proprietary codebase that could as easily be an algorithm.

The response is a shape constraint, not just a length one: `prose()` rejects fenced blocks and
multi-line source, and the prompt tells the agent the block is "stored in a permanent audit log
outside this network — treat it as published." Short inline quotes are still permitted, because they
are genuinely useful to the human reading the summary months later.

**Residual risk, stated plainly:** an agent can still put a short code fragment in prose. If your
threat model forbids that outright, drop `summary` from the payload entirely and keep it in the run
log — the workflow does not branch on it.

---

## The four seams

The substance of `lib/`, and why these two libraries compose cleanly.

| # | Seam | Sandcastle | Temporal | Verified |
|---|---|---|---|---|
| 1 | Cancellation | `run({ signal })` | `Context.current().cancellationSignal` | cancelled live; container reaped in ~6s |
| 2 | Liveness | `logging.onAgentStreamEvent` | `Context.current().heartbeat()` | 35 heartbeats in one agent run |
| 3 | Resume | `run({ resumeSession })` | `info.heartbeatDetails` | agent recalled a secret across runs |
| 4 | Typed results | `Output.object({ tag, schema })` | activity return value | report extracted + schema-validated |

**Seam 1** is a straight pass-through: both sides speak `AbortSignal`, so cancelling a workflow
kills the agent process and its hooks with no glue code.

**Seam 2** heartbeats per token. The SDK throttles to 80% of `heartbeatTimeout`, so calling at token
frequency is safe. A hung agent fails in minutes instead of holding a slot until `startToClose`.

**Seam 3 is the interesting one.** The heartbeat payload carries the agent's `sessionId`. On retry,
`info.heartbeatDetails` returns it and we pass it to `resumeSession` — so **the agent continues its
conversation instead of restarting from the prompt.**

Recovery is layered, and it is worth being precise about which layer applies:

| Situation | Mechanism | What survives |
|---|---|---|
| Activity retried, worker still alive | `resumeSession` | Conversation **and** commits |
| Worker died, re-provisioned elsewhere | git branch (invariant 1) | Commits only; conversation restarts |

Sandcastle requires the session JSONL to be present *on the host*, so cross-host resume is not
possible. Worker affinity is what keeps the cheap case the common one.

**Proving resume actually resumes** is harder than it looks: a resumed session that silently starts
fresh succeeds in every observable way except the one that matters. So the drill uses a secret:

```bash
npm run drill:resume -- /path/to/repo
```

Run 1 tells the agent a random six-digit number. Run 2 resumes that session — via
`heartbeatDetails`, exactly as a retry would — and asks what the number was. Its prompt does not
contain the number, so recalling it is only possible if the conversation continued.

```
secret : 923692
run 1  → sessionId: e82aba99-9780-43ec-826d-572c6bd06baa
run 2  → [runAgent] attempt 2: resuming session e82aba99-…
         recalled: "The number was 923692"
DRILL PASSED — the conversation genuinely continued across runs.
```

**Seam 4** needed a workaround: `Output.object()` exists only on top-level `run()`, not on
`sandbox.run()` — and we need the long-lived `Sandbox` for affinity and for `exec`. So
`src/lib/output.ts` parses the tagged block from stdout and validates with the same schema. See
[docs/sandcastle-api-notes.md](docs/sandcastle-api-notes.md).

---

## Worker affinity

A `Sandbox` wraps a running container plus a worktree on *one host's* disk. It cannot be serialized,
and no other worker can act on it — so every activity touching a workspace must be routed back to
the process that created it.

Go's SDK has a Sessions API for this. **TypeScript does not**, so `lib/affinity.ts` implements the
documented equivalent: each process runs **two** Workers.

```
shared queue  "sdlc-agents"              any worker — workflows + provisionWorkspace
unique queue  "sandbox-<host>-<pid>"     only this process — everything else
```

`provisionWorkspace` returns its own unique queue; the workflow pins the rest to it.

**The detail that makes it work:** every pinned activity sets `scheduleToStartTimeout: '60s'`.
Without it, a dead worker's queue has no poller and the activity sits in *Scheduled* forever —
`startToCloseTimeout` only starts counting once a task is picked up. The timeout converts worker
death into a fast, recoverable failure.

**The detail that makes it correct:** a dead worker produces a `TimeoutFailure` with
`SCHEDULE_TO_START`, **not** an `ApplicationFailure`. `withWorkspace()` walks the cause chain for
both shapes; checking only for the latter makes the recovery path dead code in the exact scenario it
exists for.

---

## Agent drill — verify the seams without Temporal

`MockActivityEnvironment` gives a real `Context.current()` (heartbeat, cancellationSignal,
`heartbeatDetails`) while running the **actual** activity code against real Docker and a real agent.
So the whole agent path can be verified even when the Temporal server is unreachable — useful when
you are behind a firewall, offline, or diagnosing whether a failure is yours or the network's.

```bash
npm run drill:agent -- /path/to/repo-with-a-failing-test
```

Sample run against the demo fixture (a `sum()` that subtracts):

```
[2/5] running tests BEFORE the agent…   exit 1 — failed as expected
[3/5] running the agent…                done in 18s
      commits   : afe5362…
      sessionId : 8d3ca07b-…
      signal    : <promise>COMPLETE</promise>
      report    : { "summary": "Changed `a - b` to `a + b` in sum.js…",
                    "filesChanged": ["sum.js"], "testsPass": true }
[4/5] running tests AFTER the agent…    exit 0 — PASSED
[5/5] seam verification
      seam 2 (liveness) : 35 heartbeats emitted
      seam 3 (resume)   : sessionId captured
      seam 4 (typed)    : report extracted + validated
      invariant 1       : 1 commit(s) on agent/drill-…
      invariant 3       : result payload 463 bytes (limit 65536)
```

That last line is the invariant-3 argument in miniature: the agent produced a full transcript and a
diff, and what crossed the boundary was 463 bytes of references.

## Recovery drill

The demo worth showing. Prove that killing a worker mid-run does not lose the work.

```bash
npm run worker                                       # note the pid
npm run start -- --smoke /path/to/repo --pause 90    # provisions, then waits

kill -9 <worker-pid>                                 # hard kill; no cleanup runs
npm run worker                                       # restart — new pid, new queue
```

Expected: after the 60 s `scheduleToStart` timeout the workflow re-provisions the **same branch** on
the new worker and completes. The result reports the new `taskQueue`. The commits are still there.

The restarted worker also prints `[worker] reaped N orphaned container(s)` — see below.

## Cancellation drill

Prove that cancelling a workflow kills the agent rather than orphaning it.

```bash
npm run start -- --issue 1 --repo /path/to/repo --title "…"      # wait for stage=implementing
temporal workflow cancel --workflow-id <id> --address … --namespace … --api-key …
```

Expected: the container disappears within a few seconds and the worker logs `[teardown]`. That
teardown running *at all* during a cancellation is `CancellationScope.nonCancellable` doing its job
— without it, cancellation propagates into the cleanup activity and the container leaks.

Note the worker also logs `preserved worktree at …` when the agent had uncommitted changes. That is
intentional: a cancelled run leaves its work on disk to inspect. Those worktrees are yours to clean
up (`git worktree prune`).

---

## Failure modes

| Failure | Handling |
|---|---|
| Worker dies holding the sandbox | `scheduleToStartTimeout` → `TimeoutFailure` → re-provision from the branch |
| Worker answers but lost the workspace | `SandboxLostError` → same recovery path |
| Agent hangs | `heartbeatTimeout` → retry resumes via `sessionId` |
| Agent idles | Sandcastle's `AgentIdleTimeoutError` (600 s), worktree preserved, retryable |
| Tests fail | Capped failure tail fed into the next prompt; bounded by `maxAttempts` |
| Structured output invalid | `StructuredOutputError`, retryable with the session intact |
| Approval never arrives | `condition()` with a 7-day timeout, then clean failure |
| Reviewer rejects | `ApprovalRejectedError`, non-retryable, nothing published |
| Containers orphaned by a graceful stop | SIGINT/SIGTERM handler closes all workspaces |
| Containers orphaned by a **crash** | Disk ownership by pid; the next worker reaps them at startup |
| Payload too large | 64 KB assertion fails loudly in development |

### Why crash-orphans need their own mechanism

`registry.startReaper()` only sweeps workspaces in **its own process Map**. When a worker is
SIGKILLed, that Map dies with it and its container runs forever — nothing alive knows it exists.
Reaping by container age would be unsafe: on a host running two workers, the younger would kill the
elder's live containers.

So `lib/reaper.ts` records ownership on disk keyed by pid, and a starting worker reaps only
containers whose owning process is **demonstrably gone** (`process.kill(pid, 0)`). Crash-safe and
sibling-safe.

---

## Using `lib/` in your own pipeline

`src/lib/` has no knowledge of issues or PRs. To build something else, write your own workflow and
keep the core:

```ts
import { withWorkspace } from '#lib/workflow';

export async function myPipeline(input: MyInput) {
  return withWorkspace({ repoUrl: input.repoUrl, branch: `agent/${input.id}` }, async (ws) => {
    await ws.runAgent({
      promptFile: 'prompts/my-prompt.md',
      promptArgs: { TARGET: input.target },
      output: { tag: 'result', schemaName: 'myReport' },   // register in lib/schemas.ts
    });
    const lint = await ws.exec('npm run lint');
    return { branch: ws.branch, clean: lint.exitCode === 0 };
  });
}
```

`withWorkspace` handles provisioning, queue pinning, non-cancellable teardown, and one
re-provisioning attempt on worker loss.

Two rules when extending:

- **Register output schemas by name in `lib/schemas.ts`.** A Zod schema is a live object and cannot
  be serialized into a Temporal payload, so workflows pass a name, not a schema.
- **Keep schemas reference-shaped and bounded.** Whatever they validate becomes an activity result
  and lands in event history.

### Imports

The example consumes the core through `#lib/*` subpath imports, exactly as an external consumer
would — not relative paths. That makes the boundary lintable, proves the core is usable from
outside, and reduces later extraction to a find-and-replace (`#lib/` → `@org/sandcastle-temporal/`).

Three resolvers must agree on the alias: `tsc`, tsx/vitest at runtime, and **Temporal's webpack**
(`workflowsPath` compiles the workflow entry point and its imports). Node's `imports` field is the
one mechanism all three understand natively. If it ever misbehaves, the fallback is
`bundlerOptions.webpackConfigHook` setting `resolve.alias` — `scripts/check-bundle.ts` prints the
exact snippet on failure.

---

## Credential handling

Three secrets are needed: `TEMPORAL_API_KEY`, `ANTHROPIC_API_KEY`, `GH_TOKEN`.

- They live in a gitignored `.env` and nowhere else. `.env.example` holds placeholders only.
- They reach the agent as container env vars via `docker({ env })`. `gh` runs **inside** the
  sandbox, so `GH_TOKEN` never needs to exist on the host.
- They are never written into prompts, never returned from activities, and therefore never enter a
  Temporal payload.
- `npm install` installs a pre-commit guard that blocks committing env files **and** scans staged
  content for `sk-ant-`, `github_pat_`, `ghp_`, JWT, and AWS key shapes. `.gitignore` alone is not a
  control — it does not stop `git add -f`, and it does nothing about a key pasted into source.

A production deployment needs a real secret broker (Vault, AWS Secrets Manager). Out of scope here,
deliberately.

---

## Testing

```bash
npm test
```

29 tests, no Docker and no Cloud credentials required.

- **`test/workflow.test.ts`** — `TestWorkflowEnvironment` with mocked activities and time skipping.
  Covers the retry loop, the give-up bound, approve/reject, worker-loss recovery, the status query,
  and the **7-day approval gate exercised in ~360 ms**.
- **`test/invariants.test.ts`** — payload guards, error classification, heartbeat checkpoint
  round-trip.
- **`test/output.test.ts`** — tag extraction, fence unwrapping, last-block-wins, error shapes.

Note the mock detail: `provisionWorkspace` must return the queue the test Worker polls, or pinned
activities go nowhere and the test hangs. That is affinity behaving correctly.

---

## From POC to a shared service

The natural unit of reuse in Temporal is not a package — it is a **task queue**. A worker polling
`sdlc-agents` *is* the shareable artifact: other teams start workflows against it from any Temporal
client, in any language, installing nothing.

To go that way:

1. **Deploy the worker fleet** with a real secret broker and pinned image digests.
2. **Publish the contract** — workflow name, input schema, signals, queries.
3. **Expose via Nexus** for cross-namespace access without sharing a namespace or a codebase.
4. **Harden before others call it**: per-caller concurrency limits, repo allow-listing, an egress
   policy for the container, and a retention period matching your audit requirements.

One hardened sandbox fleet with one audit trail beats N teams each running containers with their own
`ANTHROPIC_API_KEY`.

---

## Known limitations

- **Sandcastle is pre-1.0** and its API is still moving. The version is pinned exactly (`0.12.0`).
  Deltas verified against the installed types are in
  [docs/sandcastle-api-notes.md](docs/sandcastle-api-notes.md) — re-verify when bumping.
- **Cross-host resume is impossible** — session JSONL is host-local. Commits still survive.
- **One clone per repo per worker.** Fine for a POC; a large monorepo across many workers wants a
  shared cache or a bare mirror.
- **Container-in-container.** If workers are themselves containerised they need a mounted Docker
  socket or rootless Podman. The demo runs workers on the host.
- **`gh` PR creation is untested against a real GitHub remote.** The demo fixture is a local repo
  with no `origin`, so `publishBranch` takes its `local` path — where the commits are already in the
  parent repo, because a bind-mounted worktree shares its `.git`. The GitHub path (push → `gh pr
  create`) is written but has not been exercised end to end.
- **Agent prose can contain short code fragments.** See "The limit of invariant 3" above.
