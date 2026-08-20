# Sandboxed agents × Temporal

Durable, auditable, human-gated execution of coding agents in isolated sandboxes.

A first-party sandbox runtime (`src/lib/runtime/*`) gives a coding agent a safe place to work.
[Temporal](https://temporal.io) makes long-running work survive anything. Neither covers the other's
gap, and each exposes exactly the seams needed to connect them. This repo is that connection.

---

## What this repo contains

| Path | Contents |
|---|---|
| `src/lib/` | The reusable core: workflow orchestration, activities, worker affinity, payload guards, orphan reaping, fan-out. Knows nothing about issues or PRs. |
| `src/example/` | Two pipelines built on the core — `issueToPr` and CVE fleet remediation — plus the CLI clients (`worker`, `start`, `approve`). |
| `prompts/` | The agent prompts, including the report schema and "treat as published" prose rules. |
| `docker/` | The agent sandbox image (`Containerfile.agent`). |
| `test/` | 125 tests; no container engine or Cloud credentials needed. |
| `scripts/` | Drills (`drill:agent`, `drill:resume`), the event-history audit, the bundle check. |
| `docs/` | Deployment guide, security review, AWS verification (4 gates, 5 findings), migration record and phase findings. |

---

## The problem

Running a coding agent unattended has two independent failure classes — and each library solves
exactly one of them:

| Unattended agent execution needs | The sandbox runtime | Temporal |
|---|:---:|:---:|
| Isolated writes (container walls around the agent) | ✅ | — |
| Work captured as git commits | ✅ | — |
| Survive the death of the process — or host — running it | — | ✅ |
| Retry policy with the agent's conversation intact | — | ✅ |
| A human approval gate that can wait for days | — | ✅ |
| An audit record of what ran, who approved, what shipped | — | ✅ |
| Fleet visibility across many concurrent runs | — | ✅ |

Without the right column, a 40-minute agent run dies with the process that launched it. Without the
left column, the agent is writing to your filesystem.

---

## Concepts

Definitions as they apply *in this repo*, not in general:

| Term | What it is here | Why it matters |
|---|---|---|
| **Sandbox** | A rootless Podman container with a git worktree bind-mounted into it. The agent writes to real disk, but only through container walls; its work is collected as commits. | Isolation without a sync step — and the worktree is disposable because the commits are not. |
| **Workflow** | Deterministic orchestration code (`src/lib/workflow.ts`). Replayable by Temporal at any time; never touches the container engine, disk, or the network. | Replay is what makes state durable — which is why workflow code must stay deterministic (invariant 2). |
| **Activity** | The side-effectful half: clone, worktree, container, agent, exec, publish — seventeen of them. | Everything an activity returns is serialized into event history — which is why returns are references (invariant 3). |
| **Task queue** | How work finds a worker. One shared queue (`sdlc-agents`) any worker may poll, plus one pinned queue (`sandbox-<host>-<pid>`) only its process polls. | The pinned queue routes every step of a run back to the process holding its live sandbox — TypeScript's stand-in for Go's Sessions API. |
| **Signal / Query** | Signal = write into a running workflow (the `approve` gate). Query = read from it (the `status` line). | Approval lands in event history with reviewer and timestamp — an audit record, not a Slack message someone remembers. |
| **Event history** | Temporal's durable record of every step, input, and result. | It is both the recovery mechanism *and* a payload surface — the one invariant 3 exists to guard. |
| **Durability** | Workflow state outlives processes and hosts. Zero workers running means **paused, not lost**; a returning worker resumes everything. | The property the whole integration exists to add to agent runs. |

---

## Architecture

```
┌──────────────────────────────────────────────────────────────┐
│ WORKFLOW  (deterministic — imports no runtime code)          │
│   step sequencing · retry policy · test-fix loop             │
│   approval gate · recovery from worker loss                  │
└───────────────────────────┬──────────────────────────────────┘
                            │  proxyActivities + Signals/Queries
┌───────────────────────────┴──────────────────────────────────┐
│ ACTIVITY  (side effects — thin, composes runtime/*)          │
│   provisionWorkspace · runAgent · execInSandbox              │
│   publishBranch · teardownWorkspace                          │
└───────────────────────────┬──────────────────────────────────┘
                            │  src/lib/runtime/*  (first-party)
┌───────────────────────────┴──────────────────────────────────┐
│ SANDBOX   git worktree on worker disk ──bind-mount──> Podman │
└──────────────────────────────────────────────────────────────┘

Workers run on your infra. The Temporal server holds orchestration state only —
never source code. See invariant 3.
```

`src/lib/` is the reusable core and knows nothing about issues or PRs. `src/example/` holds two
pipelines built on it. **To build a different pipeline, replace `example/` and leave `lib/` alone.**

Four properties the runtime must preserve. They used to be seams between two libraries; owning
the runtime turned them into behaviour enforced in code we can change. Three are verified live;
cancellation is verified at the mechanism, not yet end to end — see
[Proven properties](#proven-properties) rather than reading this table as a clean sweep:

| Property | Runtime side | Temporal side | Verified by |
|---|---|---|---|
| Cancellation | `run({ signal })` | `Context.current().cancellationSignal` | process-tree kill, container survives — [exec-abort-scope.txt](docs/verification/exec-abort-scope.txt) |
| Liveness | `onAgentStreamEvent` | `heartbeat()` per token | `drill:agent` — 35 heartbeats in one run |
| Resume | `run({ resumeSession })` | `info.heartbeatDetails` | `drill:resume` — agent recalls a secret across runs |
| Typed results | tagged block + schema | activity return value | report extracted and schema-validated |

Seam mechanics and the API deltas they navigate: see `src/lib/runtime/*` and
[`docs/phase0-findings.md`](docs/phase0-findings.md) for the first-party runtime's
measured behaviour.

---

## Proven properties

Not claims — measurements, and only ones taken on the CURRENT runtime: rootless Podman
4.9.3 in WSL2, a local Temporal dev server, and the stand-in agent. Raw outputs are in
[docs/verification/](docs/verification/).

| Property | Measurement | Evidence |
|---|---|---|
| **A complete run leaves < 4 KB in event history** — every payload base64-decoded and scanned for source and credential shapes | 45 payloads, 3221 bytes total, largest 255 B | [audit-verify-p5.txt](docs/verification/audit-verify-p5.txt) |
| **Every step is separately visible, timed and retryable** | 17 distinct activity events in one run; only `prepareRepo` on the shared queue | [inventory-verify-p5.txt](docs/verification/inventory-verify-p5.txt) |
| **The approval gate survives a server restart** — parked, server killed (port confirmed closed), restarted from `--db-filename`, released, run completed | workflow `park-p5`, state and report intact across the restart | phase 4 gate, [phase0-findings](docs/phase0-findings.md) |
| **The agent path needs no third-party sandbox library** | `drill:agent` completes with `@ai-hero/sandcastle` deleted from `node_modules` and unresolvable | [drill-agent.txt](docs/verification/drill-agent.txt) |
| **A conversation survives losing its container** — capture, teardown, restore into a NEW container, recall | run 2 recalled a number told only to run 1, across two containers | [drill-resume.txt](docs/verification/drill-resume.txt) |
| **The core is reusable**: a second pipeline (CVE fleet remediation) is built on `lib/` without extending it | `remediateFleet` runs as child workflows; `lib/` has no CVE-specific code | `src/example/cve-workflows.ts`, `test/fanout.test.ts` |

### Measured and NOT good news

| Finding | Measurement | Evidence |
|---|---|---|
| **Recovery after worker loss takes ~6m12s**, not the ~3m45s claimed on the old stack | ~3m06s to declare the in-flight activity lost, then 3 × ~61s as each split teardown step independently times out — a new cost from the §6.4 teardown split | [recovery-p5.txt](docs/verification/recovery-p5.txt) |
| **"Host terminated mid-run → the PR still lands": the CAUSE is fixed, the PROPERTY is not re-measured** | The cancel path killed the whole container, so every later activity failed with `container state improper`. It now kills the exec'd process tree and leaves the container running, measured against real Podman. What has not been repeated is the end-to-end drill that failed, so this is a fixed mechanism and an open property, not a restored claim | [exec-abort-scope.txt](docs/verification/exec-abort-scope.txt), [recovery-p5.txt](docs/verification/recovery-p5.txt) |

### Claims removed at the phase 5 refresh

These were true of the OLD stack (Sandcastle + Docker + Claude Code + Temporal Cloud)
and have not been re-measured on this one. They are removed rather than carried
forward, because a measurement that was never repeated is not evidence:

- *Issue → PR from a deployed worker: cold clone of a private repo, token from Secrets
  Manager, 443-only egress.* No AWS deployment exists on the new runtime, and no
  GitHub remote has been available at any point — `openPullRequest` has never executed.
- *The fleet needs zero inbound rules.* An AWS deployment property, unchanged by the
  migration but not re-verified against a Podman fleet. See §4 below.

What has **not** been proven is listed too — see [What is not validated](#what-is-not-validated).

---

## Quick start

Requires Node 22 (`nvm use`), Podman, and a local Temporal dev server
(`npm run temporal:dev` then `npm run temporal:setup`). On Windows the worker must run inside
WSL2 — a Windows-path worktree cannot hold a git commit made from a rootless container. See
[docs/phase0-findings.md](docs/phase0-findings.md).

```bash
nvm use                       # repo pins Node 22 via .nvmrc
npm install                   # also installs the secret-guard git hook
cp .env.example .env          # then fill in the values

npm run image:build           # agent sandbox image (~2 min first time)
npm run check:connection      # gate A: both Temporal connection paths
npm run check:bundle          # gate B: #lib/* resolves through webpack, offline
npm test                      # 125 tests, no container engine or Cloud needed
npm run drill:agent -- <repo> # full agent path against real Podman, no Cloud
npm run audit -- <id>         # prove no source/secrets reached event history

npm run worker                # terminal 1
npm run start                 # terminal 2 — ping round trip
```

---

## Tour: two pipelines on one core

### Issue → PR (`issueToPr`)

```bash
npm run start -- --issue 1 --repo /path/to/repo --title "sum() subtracts instead of adding"

# workflow parks at the approval gate; in another terminal:
npm run approve -- --workflow-id <id> --status     # live progress (Query)
npm run approve -- --workflow-id <id>              # approve      (Signal)
npm run approve -- --workflow-id <id> --reject     # reject
```

Agent implements → tests gate on the **exit code** of `npm test` (never the agent's self-report) →
failure tail feeds the next attempt → human approves → `gh` opens the PR *from inside the sandbox*.

### CVE remediation across a fleet (`remediateFleet`)

```bash
npm run start -- --fleet /repo/a,/repo/b,/repo/c \
  --package lodash --fixed 4.17.21 --advisory GHSA-xxxx
```

One parent workflow fans out a child per repo (`src/example/cve-workflows.ts`, via `#lib/fanout`):

| Step | Cost control |
|---|---|
| Deterministic pre-check reads the lockfile | Repos not affected never start an agent |
| Agent bumps + fixes breakage | One sandbox per affected repo, bounded concurrency |
| Manifest-only diff → auto-approve | Human attention reserved for repos needing code changes |

This pipeline is the proof of the reuse claim: it was written entirely in `example/`, against the
same `lib/`, without modifying it.

---

## Example use cases in an SDLC

The general shape is: **anything you can express as _clone → agent works from a prompt → a
verifiable check → human gate → PR_ can be a pipeline on this core.** The prompt and the output
schema are the only parts specific to a use case; durability, isolation, affinity, retries, the
gate, and the audit trail come from `lib/` unchanged.

The rows below are illustrations of that shape — a starting point, not a catalog:

| Example | Trigger | Shape | Status |
|---|---|---|---|
| Issue → PR | Ticket filed | Agent fixes · human gate · PR | **Built** — `issueToPr` |
| CVE / advisory remediation | Scanner alert (Dependabot, Snyk) | Fan-out per repo · pre-check · auto-approve manifest-only | **Built** — `remediateFleet` |
| Dependency bump | Schedule | Single-repo run, tests as the gate | One prompt file away |
| Migration sweep (deprecated API, lint rule, framework) | One-off kickoff | Same fan-out as CVE, different prompt | Pattern proven; prompt to write |
| Flaky-test / coverage backfill | CI signal | Agent per failing suite | Pattern proven; prompt to write |
| Scheduled hygiene (docs drift, TODO sweeps) | Temporal cron schedule | Any of the above, on a timer | Temporal-native; nothing new needed |

**Integration points** — how it connects to what you already run:

| SDLC touchpoint | How it connects |
|---|---|
| Ticketing (Jira, GitHub Issues) | Any language starts a workflow — `client.start_workflow("issueToPr", …, task_queue="sdlc-agents")`. Consumers install nothing. |
| Security scanning | The alert payload becomes `remediateFleet` input. |
| Code review | Agent work **always** lands as a PR on a branch — existing branch protection and CI stay the enforcement point. Nothing merges without them. |
| Change management | The approval Signal *is* the change record: reviewer, timestamp, decision, in event history. |
| Compliance / audit | `npm run audit -- <id>` proves what left the network for any run. |

---

## The three invariants

Everything else follows from these.

### 1. Git is the durable store; the worktree is a cache

Every run cuts its worktree on `agent/<workflowId>`. The old library's
other strategies (`head`, `merge-to-head`) write to the host's active branch and its README flags
them as racy under concurrency — `lib/` rejects them.

Because each attempt commits to a named branch, **losing a worker costs a local checkout, not the
work**. Recovery is a re-clone and a `git checkout`.

### 2. Workflow code never imports the runtime

Temporal's workflow bundler runs in a deterministic V8 isolate with no Node built-ins.
`src/lib/workflow.ts` and `src/lib/activities.ts` share only `import type`, which erases at compile
time. `npm run check:bundle` prints the bundle contents — `src/lib/workflow.ts` should be the only
`lib` file listed. If `activities.ts`, `schemas.ts`, or `zod` appear, the boundary has leaked.

### 3. Payloads carry references, never content

Everything crossing the workflow/activity boundary is serialized into Temporal's event
history. Agent stdout, diffs, and test output are exactly the proprietary content that must not
leave your network. So activities return `{ branch, commitShas, exitCode, logPath, summary }`, and
full transcripts stay on the worker's disk. Enforced, not merely intended:

| Guard | Direction | Where |
|---|---|---|
| No credentials in `repoUrl` | **in** | `assertNoEmbeddedCredentials()` in `src/lib/repo.ts` |
| 64 KB cap on any activity result | out | `assertPayloadSize()` |
| 4 KB cap on command output, keeping the tail | out | `tail()` |
| 1 KB cap on error detail strings | out | `sanitiseDetails()` |
| Bounded strings/arrays in output schemas | out | `src/lib/schemas.ts` |
| No fenced blocks or multi-line source in agent prose | out | `prose()` in `src/lib/schemas.ts` |

**Inputs count too.** Workflow *arguments* land in history exactly like results, and every guard
above except the first runs only on the way out. A real leak happened here: a credentialed clone URL
put a GitHub PAT into event history. The fix is that the token is never in a payload at all — the
workflow carries a clean URL and the **worker** injects `GH_TOKEN` from its own environment at
clone/fetch time. Verify any run with `npm run audit -- <workflow-id>` — it decodes every payload
first (base64 makes a raw grep a false pass; see `scripts/audit-history.ts`).

### The limit of invariant 3

The guards govern what the plumbing carries, not what a model writes into a free-text field. A real
run produced *"Changed `a - b` to `a + b` in sum.js"* in a summary — no diff, but a source fragment
nonetheless. `prose()` rejects fenced blocks and multi-line source, and the prompt tells the agent
its report is "stored in a permanent audit log outside this network — treat it as published."

**Residual risk, stated plainly:** an agent can still put a short code fragment in prose. If your
threat model forbids that, drop `summary` from the payload and keep it in the run log — the workflow
does not branch on it.

---

## Worker affinity and failure modes

A `Sandbox` is a running container plus a worktree on *one host's* disk. It cannot be serialized, so
every activity touching it must land on the process that created it:

```
client ──start──> [ shared queue: sdlc-agents ]        any worker
                        │
                        ▼
                 provisionWorkspace ──returns──> "sandbox-<host>-<pid>"
                        │
                        ▼
                 [ pinned queue ]                      ONLY that process
                   runAgent · exec · publish · teardown
```

Two details carry the design:

| Detail | Why it matters |
|---|---|
| Every pinned activity sets `scheduleToStartTimeout: '60s'` | A dead worker's queue has no poller; without this, activities sit in *Scheduled* forever — `startToCloseTimeout` only counts after pickup. |
| Worker death surfaces as `TimeoutFailure`, **not** `ApplicationFailure` | `withWorkspace()` walks the cause chain for both; checking only the latter makes recovery dead code in the exact case it exists for. |

| Failure | Handling |
|---|---|
| Worker dies holding the sandbox | `heartbeatTimeout` (2 min) detects it, then the retry hits `scheduleToStartTimeout` → re-provision from the branch. **Re-measured on the current runtime: ~6m12s** — ~3m06s to declare the in-flight activity lost, then 3 × ~61s while each split teardown step times out. And the run does not currently finish afterwards: see the phase 5 refresh above |
| Worker answers but lost the workspace | `SandboxLostError` → same recovery path |
| Agent hangs | `heartbeatTimeout` → retry resumes via `sessionId` |
| Agent idles | `AgentIdleTimeoutError` (600 s) from `runtime/exec.ts`, worktree preserved, retryable |
| Tests fail | Capped failure tail fed into the next prompt; bounded by `maxAttempts` |
| Structured output invalid | `StructuredOutputError`, retryable with the session intact |
| Approval never arrives | `condition()` with a 7-day timeout, then clean failure |
| Reviewer rejects | `ApprovalRejectedError`, non-retryable, nothing published |
| Containers orphaned by a graceful stop | SIGINT/SIGTERM handler closes all workspaces |
| Containers orphaned by a **crash** | Disk ownership by pid; the next worker reaps them at startup |
| Payload too large | 64 KB assertion fails loudly in development |

**Why crash-orphans need their own mechanism:** the in-process registry dies with a SIGKILLed
worker, and reaping by container age would kill a live sibling's containers. So `lib/reaper.ts`
records ownership on disk keyed by pid; a starting worker reaps only containers whose owner is
demonstrably gone (`process.kill(pid, 0)`).

---

## Drills

Each proves one property against real infrastructure. The scripts narrate themselves.

| Drill | Command | Proves |
|---|---|---|
| Agent path, no Cloud | `npm run drill:agent -- <repo>` | The whole activity path (heartbeats, session capture, typed report, payload bound) against real Podman via `MockActivityEnvironment` — works offline |
| Resume really resumes | `npm run drill:resume -- <repo>` | Run 2 recalls a secret number told only to run 1 — the conversation continued via `heartbeatDetails`, not restarted |
| Worker loss | `kill -9` the worker mid-run, restart it | Workflow re-provisions the same branch on the new worker; commits survive; orphaned containers reaped at startup |
| Cancellation | `temporal workflow cancel` mid-run | Container gone in seconds; teardown runs under `CancellationScope.nonCancellable`; dirty worktrees preserved for inspection |
| Instance loss (cloud) | Hard-terminate the host mid-run → PR still lands (proven on the pre-migration AWS fleet) |

---

## Using `lib/` in your own pipeline

`src/lib/` has no knowledge of issues or PRs. Write your own workflow and keep the core:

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
re-provisioning attempt on worker loss. The worked in-repo example is
`src/example/cve-workflows.ts` — a whole second pipeline, including fan-out, that never touches
`lib/`.

Two rules when extending:

| Rule | Reason |
|---|---|
| Register output schemas **by name** in `lib/schemas.ts` | A Zod schema is a live object; workflows can only pass serializable names |
| Keep schemas reference-shaped and bounded | Whatever they validate becomes an activity result and lands in event history |

**Imports:** the example consumes the core through `#lib/*` subpath imports, exactly as an external
consumer would. Three resolvers must agree on the alias — `tsc`, tsx/vitest, and Temporal's webpack —
and Node's `imports` field is the one mechanism all three understand natively. If it misbehaves,
`scripts/check-bundle.ts` prints the exact `webpackConfigHook` fallback.

At scale, the unit of reuse is a **task queue**, not a package — other teams start workflows against
your fleet from any language, installing nothing.

---

## Deployment, verification

The pre-migration stack (Sandcastle + Docker + Claude Code + Temporal Cloud) was deployed
to AWS and verified there — not just on a laptop. Those verification docs have been
removed at the Podman/Kiro cutover; what remains is:

| What | Where |
|---|---|
| Current-stack review: invariants, findings status, docs contradictions | [docs/code-review-2026-08.md](docs/code-review-2026-08.md) |
| Migration record: Sandcastle → first-party runtime, Docker → Podman, Claude → Kiro, Cloud → local dev server | [docs/temporal-native-migration.md](docs/temporal-native-migration.md) |
| Phase 0 environment characterization (Podman, Kiro, local dev server) | [docs/phase0-findings.md](docs/phase0-findings.md) |

The current runtime is rootless Podman + Kiro CLI + local Temporal dev server. Fleet
deployment on Podman is a separate decision (nested user namespaces, where orchestration
state lives) — see `docs/enterprise.md`.

---

## Security

| Control | Mechanism |
|---|---|
| Three secrets (`TEMPORAL_API_KEY`, `KIRO_API_KEY`, `GH_TOKEN`) | Gitignored `.env` locally; AWS Secrets Manager when deployed. Reach the agent only as container env vars — never prompts, never payloads. |
| `GH_TOKEN` never on the host | `gh` runs **inside** the sandbox; git authenticates via a credential helper reading the container env |
| Commit-time guard | Pre-commit hook blocks env files and scans staged content for key shapes (`sk-ant-`, `ghp_`, JWT, AWS) — `.gitignore` alone does not stop `git add -f` |

The full security review — payload surfaces, approver identity, prompt injection under
`bypassPermissions`, and the question "where does the source code actually go?" — is
[docs/enterprise.md](docs/enterprise.md).

---

## Testing

`npm test` — 125 tests, no container engine and no Cloud credentials required.

| File | Covers |
|---|---|
| `test/workflow.test.ts` | Retry loop, give-up bound, approve/reject, worker-loss recovery, status query, the 7-day gate in ~360 ms |
| `test/invariants.test.ts` | Payload guards, error classification, heartbeat checkpoint round-trip |
| `test/output.test.ts` | Tag extraction, fence unwrapping, last-block-wins, error shapes |
| `test/repo.test.ts` | Credential guard on inputs; the clone-vs-fetch cache path (regression for finding F2) |
| `test/fanout.test.ts` | Bounded-concurrency fan-out for the fleet pipeline; the advisory pre-check's injection surface |
| `test/runtime.test.ts` | Tail bounding, idle watchdog, mount guards, process-scoped abort, SELinux relabelling, usage accounting |
| `test/worktree.test.ts` | Worktree adoption on recovery, and ref-name validation (option injection) |
| `test/connection.test.ts` | Local-vs-cloud profile selection from the address alone |

One mock trap worth knowing: `provisionWorkspace` must return the queue the test Worker polls, or
pinned activities go nowhere and the test hangs. That is affinity behaving correctly.

---

## Known limitations

| Limitation | Consequence | More |
|---|---|---|
| The Kiro CLI install is not version-pinned | The vendor ships an installer, not a versioned artifact URL — `kiro-cli --version` in a built image is the only record | open |
| Workers do not drain on SIGTERM | A planned stop discards in-flight runs. Costs **re-work, never work** — commits are on the branch, so runs re-provision and complete | finding 13 in [`docs/code-review-2026-08.md`](docs/code-review-2026-08.md) |
| Cross-host resume is impossible | Session JSONL is host-local; after host loss the conversation restarts. Commits survive | |
| One clone per repo per worker | A large monorepo across many workers wants a shared cache or bare mirror | |
| Container-in-container | Containerised workers need rootless Podman nested, or a socket mount; the demo runs workers on the host | |
| Agent prose can contain short code fragments | See "The limit of invariant 3" | |

---

## What is not validated

Distinct from limitations: these are paths the design *claims* to support but that no run has ever
exercised. Treat each as an assumption until it has its own gate.

| Claim | Reality today | Where discussed |
|---|---|---|
| **Bedrock (or Vertex) as the model path** — the primary gap. Inference inside your own cloud boundary is what makes this reviewable against production source, and the swap is sketched as one `claudeCode(…, { env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION } })` injection point | **Every verified run called `api.anthropic.com` with a consumer API key.** The sketch has never been run — model id mapping, IAM auth from the container, and heartbeat cadence under Bedrock latency are all unproven | [docs/enterprise.md](docs/enterprise.md) — it is item 1 of the suggested order: "blocks review otherwise" |
| Workflow versioning across a deploy | The 7-day gate guarantees deploys land mid-execution; `patched()` / Worker Versioning is recommended but has never been exercised against a parked workflow | [`docs/enterprise.md`](docs/enterprise.md) |
| Scale | Activity concurrency is unbounded (Temporal's default 100 per worker); no host has run more than a handful of concurrent sandboxes, and monorepo clone economics are unmeasured | [`docs/enterprise.md`](docs/enterprise.md) |

---

## Documentation map

| Document | One line |
|---|---|
| [docs/AGENT_CONTEXT.md](docs/AGENT_CONTEXT.md) | The single-source project brief — read this first |
| [docs/code-review-2026-08.md](docs/code-review-2026-08.md) | Current-stack review: invariants, findings status, docs contradictions |
| [docs/temporal-native-migration.md](docs/temporal-native-migration.md) | Migration record: Sandcastle → first-party runtime, Docker → Podman, Claude → Kiro, Cloud → local dev server |
| [docs/phase0-findings.md](docs/phase0-findings.md) | Phase 0 environment characterization (Podman, Kiro, local dev server) |
| [docs/enterprise.md](docs/enterprise.md) | Security review: gaps, ordered by what decides adoptability |
| [prompts/](prompts/) | The agent prompts, including the report-schema and "treat as published" rules |
