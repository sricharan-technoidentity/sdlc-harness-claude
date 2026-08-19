# Agent Context — sdlc-harness-claude

> Single-file project brief. Read this first, then the linked docs as needed.
> Designed to give any AI agent or tool enough context to be productive without
> re-exploring the whole repo. Last updated: 2026-08-18.

---

## 1. What this project is, in one paragraph

**Durable, auditable, human-gated execution of coding agents in isolated sandboxes.**
A coding agent (**Kiro CLI**, headless) runs inside a rootless **Podman** container with a git
worktree bind-mounted in. [Temporal](https://temporal.io) orchestrates the run durably: it
survives process/host death, retries with the agent's conversation intact, parks at a human
approval gate that can hold for days, and records every step in an auditable event history.

The sandbox runtime is **first-party** — `src/lib/runtime/*` owns containers, worktrees, agent
invocation and sessions. It replaced `@ai-hero/sandcastle`, which supplied isolation but sat as
an opaque layer between two systems this repo already controls.

**Status:** proof-of-concept. Not production. Verification status is split: the
properties re-measured on the current runtime are in §7, and so are the ones that were
only ever measured on the pre-migration stack. One property that used to pass now
FAILS (P5-a) — read §7 before quoting anything from this repo. The migration described in
`docs/temporal-native-migration.md` has **completed its cutover**: Sandcastle is removed, the
container engine is Podman, the agent is Kiro CLI, orchestration runs against a local dev
server, and the five coarse activities are now seventeen fine-grained ones.

The AWS deployment (2 workers, 4 gates, 3 pass / 1 open) was verified on the OLD stack and has
not been re-verified since — see §10.

**Where it stands.** All four migration phases have passed their gates on the real path —
Podman plus a local dev server inside WSL2, not just unit tests:

| Phase | Proven by |
|---|---|
| 1 — container + worktree runtime | `sandboxSmoke`: A2-A5 and D1-D3 each a distinct event |
| 2 — agent runtime | `drill:agent` completes with `@ai-hero/sandcastle` deleted from `node_modules` |
| 3 — sessions, output, publish | `drill:resume`: run 2 recalls run 1's secret across two separate containers |
| 4 — cutover | dependency removed; both drills green; `npm ls @ai-hero/sandcastle` reports not-installed |

`npm run audit` passes on every run, largest payload 486 bytes against a 4 KB budget.

**Two things a reader should not over-read.** The agent integration was built and gated against
`scripts/dummy-kiro.mjs`, because Kiro authenticates by AWS SSO device-code and no credentials
were available; `kiro-cli`'s flag surface is verified against the real CLI 2.18.1 but its output
shape is not. And `openPullRequest` (C4) has never executed — no GitHub remote has been
available at any point. Both are recorded in `docs/phase0-findings.md`.

---

## 2. Tech stack

| Layer | Choice |
|---|---|
| Runtime | Node.js 22 (pinned via `.nvmrc`) |
| Language | TypeScript (strict, ESM, `type: "module"`) |
| Orchestration | Local dev server via the Temporal CLI (`temporal server start-dev`); Cloud is a config profile, not a code path (`connection.ts`) — `@temporalio/{client,worker,workflow,activity,common,testing}` ^1.14 |
| Sandbox | First-party `src/lib/runtime/*` — podman, worktrees, exec, sessions. No third-party sandbox dependency |
| Agent | Kiro CLI headless (`kiro-cli chat --no-interactive --trust-all-tools`) behind the `AgentRunner` interface. NOTE: auth is AWS SSO device-code, not an API key — see `docs/phase0-findings.md` |
| Container | Podman, rootless and daemonless; `CONTAINER_BIN` is injectable. Agent image in `docker/Containerfile.agent` |
| Test | Vitest (`vitest run`) — 86 tests, no container engine or Cloud needed |
| Build/run | `tsx` for dev; Temporal's webpack bundles workflow code into a deterministic V8 isolate |
| Schemas | Zod + `@standard-schema/spec` |
| Package manager | npm (lockfile committed) |

No Prettier/ESLint config is present — formatting is by convention; match surrounding code.

---

## 3. The three invariants (do not violate)

Everything in the codebase follows from these. Any change that weakens one is wrong by
definition, even if tests pass.

1. **Git is the durable store; the worktree is a cache.** Every run commits to a named branch
   (`agent/<workflowId>`). Losing a worker costs a re-clone, not the work. `runtime/worktree.ts`
   only ever cuts a worktree on a named branch; the `head` and `merge-to-head` strategies the
   old library offered are deliberately not ported — both write to the host repo's active
   branch, which is racy the moment two runs share a clone.
2. **Workflow code never imports the runtime (or any Node built-in / non-deterministic code).**
   Workflow code runs in a deterministic V8 isolate. `src/lib/workflow.ts` and
   `src/lib/activities.ts` share only `import type` (erases at compile time). Enforced by
   `npm run check:bundle` — `workflow.ts` should be the only `lib` file in the bundle.
3. **Payloads carry references, never content.** Everything crossing the workflow/activity
   boundary is serialized into the event history. Activities return
   `{ branch, commitShas, exitCode, logPath, summary }` — never diffs, transcripts, or source.
   Enforced by `assertPayloadSize` (64 KB cap), `tail()` (4 KB cap on command output),
   `sanitiseDetails()` (1 KB on error details), bounded Zod schemas, and `prose()` (rejects
   fenced code blocks in agent-authored text).

**Inputs count too** — workflow arguments land in history exactly like results. A real leak
once put a GitHub PAT into event history via a credentialed clone URL; `repo.ts` now
authenticates through a git credential helper so the token is never in a URL at all. Verify any
run with
`npm run audit -- <workflow-id>` (it base64-decodes payloads first; raw grep gives false passes).

---

## 4. Architecture map

```
┌──────────────────────────────────────────────────────────────┐
│ WORKFLOW  (deterministic — imports no runtime code)          │
│   src/lib/workflow.ts · fanout.ts · types.ts                 │
│   step sequencing · retry policy · test-fix loop             │
│   approval gate · recovery from worker loss                  │
└───────────────────┬──────────────────────────────────────────┘
                    │  proxyActivities + Signals/Queries
┌───────────────────┴──────────────────────────────────────────┐
│ ACTIVITY  (side effects — thin, composes runtime/*)          │
│   src/lib/activities.ts                                      │
│   A2-A5  prepareRepo · createWorktree · startContainer ·     │
│          verifyWorkspace                                     │
│   B1-B7  renderPrompt · resolveResumeSession ·               │
│          restoreSession · invokeAgent · captureSession ·     │
│          extractReport · collectCommits                      │
│   C1-C4  detectPublishBase · checkRemote · pushBranch ·      │
│          openPullRequest                                     │
│   D1-D3  stopContainer · removeWorktree · unregister         │
└───────────────────┬──────────────────────────────────────────┘
                    │  src/lib/runtime/*  (first-party)
┌───────────────────┴──────────────────────────────────────────┐
│ RUNTIME   podman.ts · worktree.ts · exec.ts · provision.ts   │
│           session.ts · agent.ts · agents/kiro.ts             │
├──────────────────────────────────────────────────────────────┤
│ SANDBOX   git worktree on worker disk ──bind-mount──> Podman │
└──────────────────────────────────────────────────────────────┘
```

Workers run on your infra. The Temporal server holds orchestration state only — never source
code. That state now lives in the **local dev server**
(`temporal server start-dev --db-filename .temporal/temporal.db`; Web UI at
http://localhost:8233). `--db-filename` is not optional: without it state is in-memory and dies
with the process, and the approval gate can park a workflow for seven days.

### Worker affinity (the key mechanism)

A `Sandbox` is a running container + a worktree on *one host's* disk. It cannot be serialized,
so every activity touching it must land on the process that created it. TypeScript's SDK has no
Sessions API (Go's does), so we use **two task queues per worker**:

- `sdlc-agents` (shared) — any worker may poll; `prepareRepo` runs here and returns…
- `sandbox-<host>-<bootId>` (pinned) — only this process polls; every subsequent activity is
  addressed to it. Keyed on a per-boot UUID, NOT the pid: inside a container the pid is almost
  always 1, so every containerised worker derived the same queue name and they stole each
  other's pinned activities (finding 14).

`scheduleToStartTimeout: '60s'` on pinned activities is what turns a dead worker from an
indefinite hang into a recoverable `TimeoutFailure` (handled in `isSandboxLost()`).

### The four properties the runtime must preserve

These used to be seams between two libraries. They are now properties of one codebase, which is
the main reason the migration was worth doing — each is enforced in code we can change.

| Property | Runtime side | Temporal side |
|---|---|---|
| Cancellation | abort reaches the IN-CONTAINER process, not just the `podman exec` client | `Context.current().cancellationSignal` |
| Liveness | per meaningful output line, plus a 15s timer in case the agent buffers | `heartbeat()` |
| Resume | `runtime/session.ts` captures the store host-side, restores it into a fresh container | `info.heartbeatDetails` carries the session id |
| Typed results | tagged block extracted from the on-disk transcript (B6) + Zod schema | activity return value |

---

## 5. Codebase map

### `src/lib/` — the reusable core (knows nothing about issues/PRs)

| File | Role | Side |
|---|---|---|
| `workflow.ts` | `withWorkspace()`, `pinnedActivities()`, `agentActivities()` (4h ceiling), `sharedActivities`, `isSandboxLost()`, `runIteration`/`publish` composition | workflow |
| `activities.ts` | Seventeen thin activities composing `runtime/*`: A2-A5, B1-B7, C1-C4, D1-D3, `execInSandbox`, `ping` | activity |
| `worker.ts` | `createAgentWorkers()` — dual-worker bootstrap, drain policy, secrets injection (`createSandcastleWorkers` aliased for one release) | activity |
| `registry.ts` | In-process `Map<workspaceId, SandboxHandle>` with `provisioning → ready → closing` states + idle sweeper (1h) | activity |
| `reaper.ts` | Cross-process orphan reaping by container LABEL (`sdlc.owner=<bootId>`). The pid-keyed ownership files are gone (findings 15/16) | activity |
| `affinity.ts` | `uniqueTaskQueue()` = `sandbox-<host>-<bootId>`; `bootId()` also labels containers | activity |
| `repo.ts` | `ensureRepo()` — clone-on-first-use / fetch-after; credential handling | activity |
| `errors.ts` | Our error classes → `ApplicationFailure`; retryability table; `redact()` on message AND details (finding 21) | activity |
| `output.ts` | Tagged-block extraction + Zod validation; takes the LAST match, since an agent that corrects itself emits the tag twice | activity |
| `schemas.ts` | Zod schemas registered by name; `prose()` rejects code blocks | activity |
| `types.ts` | Shared types + size constants. **Types only** — workflow-safe | both |
| `fanout.ts` | `fanOut()` — bounded-concurrency child workflows | workflow |
| `connection.ts` | Client/worker connection with `local` and `cloud` profiles chosen by the address; `loadTemporalConfig()` | both |

### `src/example/` — two pipelines built on `lib/` (the reuse proof)

| File | Contents |
|---|---|
| `workflows.ts` | `ping`, `sandboxSmoke`, **`issueToPr`** (ticket → agent → test gate → approval → PR); the bundler entry point |
| `cve-workflows.ts` | **`remediateRepo`** + **`remediateFleet`** — fan-out CVE remediation with a deterministic pre-check and risk-proportionate auto-approve |
| `worker.ts` | Worker process entry — calls `createAgentWorkers` |
| `client.ts` | `npm run start` — starts workflows |
| `approve.ts` | `npm run approve` — sends the approval Signal / runs the status Query |

### Other

| Path | Contents |
|---|---|
| `prompts/` | Agent prompts: `implement-issue.md`, `remediate-advisory.md`, `drill-remember.md`, `drill-recall.md`. Includes the report schema and "treat as published" prose rules |
| `docker/Containerfile.agent` | Agent sandbox image (node:22-bookworm-slim + git, gh, kiro-cli, uid/gid alignment, safe.directory, credential helper) |
| `scripts/` | `agent-drill.ts`, `resume-drill.ts`, `audit-history.ts`, `build-image.ts`, `check-bundle.ts` |
| `test/` | `workflow.test.ts`, `invariants.test.ts`, `output.test.ts`, `repo.test.ts`, `fanout.test.ts`, `connection.test.ts`, `runtime.test.ts` — 86 tests, mock-based, no container engine/Cloud |
| `deploy/aws/` | `provision.sh`, `build-image.sh`, `user-data.sh`, `teardown.sh`, `iam-policy.json`, `sdlc-worker.service` — the verified EC2 fleet |
| `demo/` | 5-segment live demo: `RUNBOOK.md` + `00-preflight.sh` … `05-durability.sh` + `reset.sh` |
| `docs/` | `README.md` (root), `Findings.md`, `poc-review.md`, `aws-verification.md`, `deployment.md`, `enterprise.md`, `runtime-notes.md`, `temporal-native-migration.md`, `phase0-findings.md` |

---

## 6. Commands

```bash
nvm use                       # Node 22 (pinned via .nvmrc)
npm install                   # also installs the secret-guard git hook
cp .env.example .env          # fill in TEMPORAL_*, ANTHROPIC_API_KEY, GH_TOKEN

npm run typecheck             # tsc --noEmit
npm run temporal:dev          # local Temporal dev server (persisted; UI :8233)
npm run temporal:setup        # one-time: sdlc namespace + 4 search attributes
npm run check:connection      # both Temporal connection paths (prints the profile)
npm run check:bundle          # workflow bundle is workflow-only (invariant 2)
npm test                      # 86 tests, no container engine/Cloud needed
npm run image:build           # build the agent sandbox image (~2 min first time)
npm run drill:agent -- <repo> # full agent path against real Podman, no Cloud
npm run drill:resume -- <repo># resume drill — run 2 recalls run 1's secret
npm run audit -- <id>         # prove no source/secrets reached event history

npm run worker                # terminal 1 — the worker process
npm run start                 # terminal 2 — start a workflow
npm run approve -- --workflow-id <id> --status   # query live progress
npm run approve -- --workflow-id <id>            # approve
npm run approve -- --workflow-id <id> --reject   # reject
```

### Environment variables (`.env.example`)

Current (Cloud) profile, and the **migration target (local dev server)** profile:

| Var | Today (Cloud) | After migration (local) |
|---|---|---|
| `TEMPORAL_ADDRESS` | `<namespace>.tmprl.cloud:7233` — must match namespace | `localhost:7233` |
| `TEMPORAL_NAMESPACE` | `<name>.<accountId>` — the bare name silently resolves nothing | `sdlc` (created via `temporal operator namespace create --namespace sdlc --retention 720h`; no dot-suffix rule locally) |
| `TEMPORAL_API_KEY` | JWT (starts with `eyJ`) | unused — no TLS/API key on loopback (local profile in `connection.ts`) |
| `TEMPORAL_TASK_QUEUE` | default `sdlc-agents` | unchanged |
| `KIRO_API_KEY` | reaches the agent only as a container env var | replaced `ANTHROPIC_API_KEY`. NOTE: the real CLI authenticates by SSO device-code; leaving this blank produces an interactive login that HANGS, which is why `kiro.ts` pre-flights credentials |
| `GH_TOKEN` | injected at clone/push time; never in a payload | unchanged |
| `AGENT_MODEL` | default `claude-sonnet-4-6` | optional, maps to `--model`; new optional `AGENT_EFFORT` maps to `--effort` |
| `AGENT_IMAGE` | was `SANDCASTLE_IMAGE` | `AGENT_IMAGE`, default `sdlc-agent:latest`; the old name is still read for one release |
| `CONTAINER_BIN` | — | `podman` |
| `WORKTREE_ROOT` | default `./worktrees` | must be on a Linux-native filesystem. A Windows/`/mnt/c` path is REJECTED by `runtime/podman.ts`: drvfs refuses the chmod git needs, so no commit can land |
| `AGENT_LOG_ROOT` | default `./logs` | unchanged |

Local-server bootstrap (post-migration, one-time):

```bash
temporal server start-dev --db-filename .temporal/temporal.db   # persisted; survives restarts across the 7-day gate
temporal operator namespace create --namespace sdlc --retention 720h
# search attributes for fleet observability (workflows upsert them at stage transitions):
temporal operator search-attribute create --namespace sdlc --name SdlcRepo --type Keyword   # + SdlcBranch, SdlcStage, SdlcIssueNumber (Int)
```

---

## 7. Verified vs. not validated

### Verified on the CURRENT runtime (rootless Podman + local dev server + stand-in agent)

Raw outputs in [`verification/`](verification/).

| Property | Result |
|---|---|
| Every §6 step separately visible | pass — 17 distinct activity events, only `prepareRepo` shared |
| A run leaves < 4 KB in event history | pass — 45 payloads, 3221 B, largest 255 B |
| Approval gate survives a server restart | pass — parked, server killed, restarted, released, completed |
| Agent path needs no third-party sandbox library | pass — `drill:agent` green with the package deleted |
| Conversation survives losing its container | pass — `drill:resume` recalled across two containers |
| Recovery after worker loss re-provisions | pass, but **~6m12s** (was ~3m45s on the old stack) |
| Worker lost mid-run → run still completes | **FAIL — open (P5-a)**, see below |
| Graceful drain honours policy | **fail — open (F4)**, unchanged by the migration |

### Verified on the PRE-MIGRATION stack only — not re-measured

These were measured on Sandcastle + Docker + Claude Code + Temporal Cloud. They are
listed separately because nothing has re-established them here:

| Gate | Old result |
|---|---|
| Workers register with distinct pinned queues | pass (2-worker AWS fleet) |
| Issue → PR from deployed worker (cold clone, Secrets Manager token, 443-only egress) | pass (PR #5) |
| Host terminated mid-agent-run → PR still lands | pass (PR #6, 3m47s) — **contradicted on the new runtime, see P5-a** |

### Not validated — treat as assumptions

- **P5-a: cancelling one exec kills the whole container.** A step that goes quiet for
  longer than `heartbeatTimeout` (2 min) is cancelled, and the cancel path SIGKILLs the
  container rather than the exec'd process, so every later activity fails with
  `container state improper`. This is why "worker lost mid-run → run completes" fails.
  §11 item 5 asked for the in-container *process* to be killed; the implementation kills
  the container.
- **`openPullRequest` (C4) has never executed.** No GitHub remote has been available at
  any point, so the PR-opening step is the one §6 activity with zero live coverage.
- **The agent is a stand-in.** `test/fixtures/kiro/` is empty; §4.2 items 1, 4 and 5 are
  unanswered. Kiro's flag surface is verified against the real CLI 2.18.1; its output
  shape is not. Removing Sandcastle also removed Claude Code — the only agent this repo
  has ever run real work through.
- **Bedrock/Vertex inference path never run.** Compounded now: the agent itself changed.
- **Workflow versioning absent.** The 7-day approval gate guarantees deploys land
  mid-execution; `patched()` / Worker Versioning has never been exercised against a
  parked workflow.
- **Concurrency unbounded** (Temporal default 100 activities/worker).
- **Cross-host agent resume impossible** — the session store is captured to the worker's
  own disk, so a different host cannot restore it.
- **Fleet > 2 workers not demonstrated**, and never on Podman.

---

## 8. Conventions for working in this codebase

- **Mimic existing patterns.** Read neighboring files before writing. The codebase has strong,
  load-bearing comments — preserve them. Do not add or remove comments unless asked.
- **`lib/` is sacred.** It knows nothing about issues/PRs. New pipelines go in `example/`. If a
  pipeline forces a `lib/` change, the core has leaked.
- **Register output schemas by name** in `lib/schemas.ts` — a Zod schema is a live object and
  cannot be serialized into a Temporal payload.
- **Keep schemas reference-shaped and bounded** — whatever they validate lands in event history.
- **Treat every workflow/activity argument as published.** Run `npm run audit` against a real
  run of any new pipeline before trusting it.
- **Test-gate on the exit code, never the agent's self-report.** `exec('npm test').exitCode`
  is the gate; `report.testsPass` is the narrator. This is the strongest idea in the codebase.
- **Error handling:** match the existing style — boundaries, not line-by-line try/catch.
  `toApplicationFailure()` is the activity-side boundary.
- **No emojis** in code or commits unless explicitly requested.
- **Verification before declaring done:** `npm run typecheck && npm run check:bundle && npm test`
  at minimum. For activity changes, run the relevant drill.

### Known gotchas

- `provisionWorkspace` in tests must return the queue the test Worker polls, or pinned
  activities go nowhere and the test hangs. That is affinity behaving correctly.
- `loadTemporalConfig` requires an API key starting with `eyJ` — mTLS client certificates
  cannot be used today. This applies to the **cloud** profile only; a loopback
  `TEMPORAL_ADDRESS` selects the local profile, which skips TLS, the API key, and the
  namespace-suffix rule.
- `authenticated()` in `repo.ts` handles only `https://github.com/` — GitHub Enterprise and
  other hosts receive no credentials.
- The README's failure table says recovery is ~60s; the measured value is ~3m45s (heartbeat
  detection is the dominant term, not `scheduleToStartTimeout`).

---

## 9. Open findings (the short list)

Two deep reviews exist: `docs/Findings.md` (40 findings) and `docs/poc-review.md`. The pattern
across all of them: *reasoning correct in one file, quietly contradicted in another.* Highest-
impact ones to be aware of:

- **1–2:** Recovery re-invokes the whole `body` callback; the approval gate is inside `body`, so
  a worker lost after approval can publish unreviewed work under the earlier approval. The 1h
  idle sweeper can trigger this on the ordinary path (a 7-day gate touches no activity).
- **13:** SIGTERM handler defeats the documented drain policy — a planned stop discards
  in-flight runs (costs re-work, never work — invariant 1 holds).
- **21–22:** Clone/fetch failures write the credentialed URL into `ApplicationFailure.message`,
  which is unguarded and unscanned by the audit script.
- **14–15:** pid-based affinity and reaping break inside containers (pid is usually 1).

Full enterprise-readiness priorities are in `docs/enterprise.md` (suggested order): inference
in-boundary → egress allow-list → authenticated approver identity → bound concurrency +
versioning + pre-built bundle → provenance → multi-tenancy.

---

## 10. The migration (cutover complete) — Sandcastle → first-party runtime, Docker → Podman, Claude → Kiro, Cloud → local dev server

**Done.** `@ai-hero/sandcastle` is removed; the sandbox runtime (containers, worktrees, agent
invocation, sessions) lives in `src/lib/runtime/`, orchestrated by Temporal. What follows
describes the plan as executed; `docs/temporal-native-migration.md` carries the phase-by-phase
record and `docs/phase0-findings.md` the measurements that changed it. The three invariants, the
two pipelines, and the verified durability properties must survive the move. **Four axes
change at once:** the sandbox library, the container engine (Podman — rootless, daemonless,
CLI-compatible; Windows path-visibility through the podman machine is a Phase 0 gate), the
agent (Kiro CLI headless: `kiro-cli chat --no-interactive --trust-all-tools`, `KIRO_API_KEY`,
`--resume-id` for sessions), and the Temporal service (local dev server via the Temporal CLI:
`temporal server start-dev --db-filename .temporal/temporal.db`, namespace `sdlc`, Web UI at
http://localhost:8233; Cloud preserved as a config profile in `connection.ts`).

**Shape:** Ralph-loop-shaped but not Ralph-identical — workflow-owned loop, branch as memory.
**The activity layer is decomposed for observability:** the current five coarse activities
become sixteen small ones (migration doc §6), so clone, worktree, container start, verify,
prompt render, session resolve/restore, agent invocation, session capture, report extraction,
commit collection, push, PR, and teardown each land as their own auditable, individually
retried line in event history and the Web UI. Workflows additionally upsert search attributes
(`SdlcRepo`, `SdlcBranch`, `SdlcStage`, `SdlcIssueNumber`) at stage transitions.

**Full plan:** `docs/temporal-native-migration.md` — includes the local-server bootstrap, the
Kiro headless-integration unknowns Phase 0 must answer with fixtures, the 16-activity
inventory with per-activity timeouts/retries/heartbeats, the parity inventory (Port/Defer/
Drop), the file-by-file change list, a 14-item risk register (Podman path translation and
buffered-output heartbeat degradation included), normative logging/observability rules, a
6-phase plan with gates, and an execution protocol for the implementing agent.

**Target layout:**

```
src/lib/runtime/         ← NEW — everything Sandcastle used to be
  podman.ts              container lifecycle via the podman CLI, labels (not name-matching)
  worktree.ts            git worktree add/remove; dirty-worktree preservation
  exec.ts                spawn-and-stream; argv form; bounded buffers; idle watchdog; abort → kill
  provision.ts           createSandbox() replacement (worktree → container → SandboxHandle)
  agent.ts               AgentRunner interface (ours)
  agents/kiro.ts         Kiro CLI headless: prompt delivery, stream/completion scan, sessions
  session.ts             session store: capture, locate-by-id (--list-sessions), cwd rewrite
```

**Phases:** 0 local server + Podman + Kiro characterization fixtures → 1 container/worktree
runtime (activities A2–A5, D1–D3) → 2 agent runtime (B1, B4) → 3 sessions + output + publish
decomposition (B2–B7, C1–C4) → 4 cutover + cleanups → 5 verification refresh. Each phase ends
green on `typecheck && check:bundle && test`; phases 1+ run against the local dev server and
real Podman. Rollback via the existing `ActivityDeps` injection seam until phase 4.

**Execution protocol (migration doc §16):** the work is handed to a single coding agent
(Claude Code) as a complete work order — strict phase order, no subagents, evidence before
code, per-phase gates, ask before the irreversible phase-4 cutover.

**Scope decision (§15 of the migration doc):** Kiro-on-Podman only; a Claude adapter and other
providers stay deferred behind the `AgentRunner`/`SandboxHandle` interfaces.

---

## 11. Documentation map

| Document | One line |
|---|---|
| `README.md` (root) | The full overview — read this second after this file |
| `docs/Findings.md` | 40 findings on the core, current state, headroom, enterprise verdict |
| `docs/poc-review.md` | Independent POC review; feasibility of the concept |
| `docs/aws-verification.md` | The EC2 verification: 4 gates, 5 findings (F1–F5), all evidence |
| `docs/deployment.md` | Who runs what; what breaks at scale; two consumption models |
| `docs/enterprise.md` | Security review, ordered by what decides adoptability |
| `docs/runtime-notes.md` | SUPERSEDED. The Sandcastle 0.12.0 API surface as verified before removal — kept as the evidence that justified owning the runtime |
| `docs/temporal-native-migration.md` | The migration record: Sandcastle → first-party runtime, Docker → Podman, Claude → Kiro CLI, Cloud → local dev server, 5 activities → 17 (§10 above) |
| `docs/phase0-findings.md` | Migration Phase 0 evidence: local-server bootstrap, the Podman mount drill (git-on-drvfs failure), Kiro's missing Windows build, and the deviations they force |
| `demo/RUNBOOK.md` | The live demo: five segments, preflight, narration |
| `prompts/` | Agent prompts, including the report-schema and "treat as published" rules |
| `docs/.devin/Instructions` | Devin-specific operating rules (separate from this file) |

---

## 12. Quick-start for an agent given this file

1. Read this file end to end.
2. Skim `README.md` for the prose framing and `docs/temporal-native-migration.md` if the task
   touches the sandbox/agent runtime.
3. Run `npm install && npm run typecheck && npm run check:bundle && npm test` to confirm the
   environment is healthy before changing anything.
4. For any change touching `lib/`: re-run `check:bundle` (invariant 2) and `npm run audit`
   against a real run if you touched a payload path (invariant 3).
5. For activity changes: run `npm run drill:agent -- <some-local-repo>` to exercise the real
   Docker path.
6. Do not commit secrets. The pre-commit hook scans for `sk-ant-`, `ghp_`, JWT, and AWS key
   shapes — `.gitignore` alone does not stop `git add -f`.
7. When finished, report: files changed, commands run, test results, and any invariant you
   touched and how you verified it still holds.
