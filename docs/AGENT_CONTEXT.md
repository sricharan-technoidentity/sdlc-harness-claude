# Agent Context — sdlc-harness-claude

> Single-file project brief. Read this first, then the linked docs as needed.
> Designed to give any AI agent or tool enough context to be productive without
> re-exploring the whole repo. Last updated: 2026-08-18.

---

## 1. What this project is, in one paragraph

**Durable, auditable, human-gated execution of coding agents in isolated sandboxes.**
A coding agent (Claude Code today; **Kiro CLI** is the migration target) runs inside a Docker
container (**Podman** is the target) with a git worktree bind-mounted in.
[Temporal](https://temporal.io) orchestrates the run durably: it survives
process/host death, retries with the agent's conversation intact, parks at a human approval
gate that can hold for days, and records every step in an auditable event history. The repo is
the connection between two libraries that each solve half the problem — isolation (Sandcastle)
and durability (Temporal) — neither of which covers the other's gap.

**Status:** proof-of-concept, deployed and verified on AWS (2 workers, 4 gates, 3 pass / 1 open).
Not production. A migration is **in progress** that changes four things at once — Sandcastle →
first-party runtime, Docker → Podman, Claude Code → Kiro CLI, Temporal Cloud → local dev
server — and decomposes five coarse activities into sixteen fine-grained ones for
observability. See §10 and `docs/temporal-native-migration.md`.

**Where it stands (phases 1 and 2 gated):** the agent run path no longer imports
Sandcastle — `drill:agent` completes with the package removed from `node_modules`.
`issueToPr` runs end-to-end on Podman + a local dev server through `runIteration`
(B1 renderPrompt + B4 invokeAgent), with the §6.1/§6.4 activities as distinct events
and search attributes upserted at each stage. Two open consequences: no typed report
until B6 (phase 3), and phase 2 was gated against `scripts/dummy-kiro.mjs` because
Kiro credentials are unavailable. Details in `docs/phase0-findings.md`.

**Phase 0:** Phase 0(a) is done — a local dev server runs with persistence
(`.temporal/temporal.db`), namespace `sdlc` exists at 720h retention with the four search
attributes, and `connection.ts` has a local profile selected by a loopback address.
Phase 0(b) ran: Podman 5.8.3 works rootless on a WSL2 machine and bind mounts round-trip,
but **git fails on a `/mnt/c` worktree for any non-root container user** (drvfs does not
support `chmod`), so the worktree must move onto a Linux-native filesystem — §15 decision 2
resolves to WSL2. Phase 0(c) is blocked: Kiro CLI ships no Windows build. Evidence and the
deviation list are in `docs/phase0-findings.md`. No `runtime/` file has been written.

---

## 2. Tech stack

| Layer | Choice |
|---|---|
| Runtime | Node.js 22 (pinned via `.nvmrc`) |
| Language | TypeScript (strict, ESM, `type: "module"`) |
| Orchestration | Temporal Cloud today; **local dev server via the Temporal CLI** (`temporal server start-dev`) is the migration target (§10) — `@temporalio/{client,worker,workflow,activity,common,testing}` ^1.14 either way |
| Sandbox | `@ai-hero/sandcastle` 0.12.0 — **pinned exactly, pre-1.0, being migrated out** (§10) |
| Agent | Claude Code CLI today; **Kiro CLI headless mode** (`kiro-cli chat --no-interactive --trust-all-tools`, `KIRO_API_KEY`) is the migration target (§10) |
| Container | Docker today; **Podman** (rootless, daemonless, CLI-compatible) is the migration target; agent image in `docker/Dockerfile.agent` (→ `docker/Containerfile.agent`) |
| Test | Vitest (`vitest run`) — 44 tests, no Docker/Cloud needed |
| Build/run | `tsx` for dev; Temporal's webpack bundles workflow code into a deterministic V8 isolate |
| Schemas | Zod + `@standard-schema/spec` |
| Package manager | npm (lockfile committed) |

No Prettier/ESLint config is present — formatting is by convention; match surrounding code.

---

## 3. The three invariants (do not violate)

Everything in the codebase follows from these. Any change that weakens one is wrong by
definition, even if tests pass.

1. **Git is the durable store; the worktree is a cache.** Every run commits to a named branch
   (`agent/<workflowId>`). Losing a worker costs a re-clone, not the work. `lib/` rejects
   Sandcastle's `head` and `merge-to-head` branch strategies — only `{ type: 'branch' }` is
   permitted.
2. **Workflow code never imports Sandcastle (or any Node built-in / non-deterministic code).**
   Workflow code runs in a deterministic V8 isolate. `src/lib/workflow.ts` and
   `src/lib/activities.ts` share only `import type` (erases at compile time). Enforced by
   `npm run check:bundle` — `workflow.ts` should be the only `lib` file in the bundle.
3. **Payloads carry references, never content.** Everything crossing the workflow/activity
   boundary is serialized into Temporal Cloud's event history. Activities return
   `{ branch, commitShas, exitCode, logPath, summary }` — never diffs, transcripts, or source.
   Enforced by `assertPayloadSize` (64 KB cap), `tail()` (4 KB cap on command output),
   `sanitiseDetails()` (1 KB on error details), bounded Zod schemas, and `prose()` (rejects
   fenced code blocks in agent-authored text).

**Inputs count too** — workflow arguments land in history exactly like results. A real leak
once put a GitHub PAT into Cloud via a credentialed clone URL. Verify any run with
`npm run audit -- <workflow-id>` (it base64-decodes payloads first; raw grep gives false passes).

---

## 4. Architecture map

```
┌──────────────────────────────────────────────────────────────┐
│ WORKFLOW  (deterministic — never imports sandcastle)         │
│   src/lib/workflow.ts · fanout.ts · types.ts · schemas.ts    │
│   step sequencing · retry policy · test-fix loop             │
│   approval gate · recovery from worker loss                  │
└───────────────────┬──────────────────────────────────────────┘
                    │  proxyActivities + Signals/Queries
┌───────────────────┴──────────────────────────────────────────┐
│ ACTIVITY  (side effects — owns the sandcastle import)        │
│   src/lib/activities.ts                                       │
│   provisionWorkspace · runAgent · execInSandbox              │
│   publishBranch · teardownWorkspace                          │
└───────────────────┬──────────────────────────────────────────┘
                    │  @ai-hero/sandcastle  (being replaced — §10)
┌───────────────────┴──────────────────────────────────────────┐
│ SANDBOX   git worktree on worker disk ──bind-mount──> Docker │
│           (→ Podman after the migration, §10)                │
└──────────────────────────────────────────────────────────────┘
```

Workers run on your infra. Temporal Cloud holds orchestration state only — never source code.
After the migration, orchestration state lives in the **local dev server** instead
(`temporal server start-dev --db-filename .temporal/temporal.db`; Web UI at
http://localhost:8233) — same property, different host.

### Worker affinity (the key mechanism)

A `Sandbox` is a running container + a worktree on *one host's* disk. It cannot be serialized,
so every activity touching it must land on the process that created it. TypeScript's SDK has no
Sessions API (Go's does), so we use **two task queues per worker**:

- `sdlc-agents` (shared) — any worker may poll; `provisionWorkspace` runs here and returns…
- `sandbox-<host>-<pid>` (pinned) — only this process polls; every subsequent activity is
  addressed to it.

`scheduleToStartTimeout: '60s'` on pinned activities is what turns a dead worker from an
indefinite hang into a recoverable `TimeoutFailure` (handled in `isSandboxLost()`).

### The four Sandcastle↔Temporal seams (all verified live)

| Seam | Sandcastle side | Temporal side |
|---|---|---|
| Cancellation | `run({ signal })` | `Context.current().cancellationSignal` |
| Liveness | `onAgentStreamEvent` per token | `heartbeat()` per token |
| Resume | `resumeSession` | `info.heartbeatDetails` |
| Typed results | tagged block + schema | activity return value |

---

## 5. Codebase map

### `src/lib/` — the reusable core (knows nothing about issues/PRs)

| File | Role | Side |
|---|---|---|
| `workflow.ts` | `withWorkspace()`, `pinnedActivities()`, `sharedActivities`, `isSandboxLost()` | workflow |
| `activities.ts` | **The only file that imports Sandcastle.** `provisionWorkspace`, `runAgent`, `execInSandbox`, `publishBranch`, `teardownWorkspace`, `ping` | activity |
| `worker.ts` | `createSandcastleWorkers()` — dual-worker bootstrap, drain policy, secrets injection | activity |
| `registry.ts` | In-process `Map<workspaceId, Sandbox>` + idle sweeper (1h) | activity |
| `reaper.ts` | Cross-process orphan container reaping via on-disk ownership files keyed by pid | activity |
| `affinity.ts` | `uniqueTaskQueue()` = `sandbox-<host>-<pid>` | activity |
| `repo.ts` | `ensureRepo()` — clone-on-first-use / fetch-after; credential handling | activity |
| `errors.ts` | Sandcastle tag → `ApplicationFailure` translation; retryability table | activity |
| `output.ts` | Tagged-block extraction + Zod validation (reimplemented because Sandcastle's `Output.object` is only on top-level `run()`) | activity |
| `schemas.ts` | Zod schemas registered by name; `prose()` rejects code blocks | activity |
| `types.ts` | Shared types + size constants. **Types only** — workflow-safe | both |
| `fanout.ts` | `fanOut()` — bounded-concurrency child workflows | workflow |
| `connection.ts` | Temporal Cloud client/worker connection; `loadTemporalConfig()` | both |

### `src/example/` — two pipelines built on `lib/` (the reuse proof)

| File | Contents |
|---|---|
| `workflows.ts` | `ping`, `sandboxSmoke`, **`issueToPr`** (ticket → agent → test gate → approval → PR); the bundler entry point |
| `cve-workflows.ts` | **`remediateRepo`** + **`remediateFleet`** — fan-out CVE remediation with a deterministic pre-check and risk-proportionate auto-approve |
| `worker.ts` | Worker process entry — calls `createSandcastleWorkers` |
| `client.ts` | `npm run start` — starts workflows |
| `approve.ts` | `npm run approve` — sends the approval Signal / runs the status Query |

### Other

| Path | Contents |
|---|---|
| `prompts/` | Agent prompts: `implement-issue.md`, `remediate-advisory.md`, `drill-remember.md`, `drill-recall.md`. Includes the report schema and "treat as published" prose rules |
| `docker/Dockerfile.agent` | Agent sandbox image (node:22-bookworm-slim + git, gh, claude-code, uid/gid alignment, credential helper) |
| `scripts/` | `agent-drill.ts`, `resume-drill.ts`, `audit-history.ts`, `build-image.ts`, `check-bundle.ts` |
| `test/` | `workflow.test.ts`, `invariants.test.ts`, `output.test.ts`, `repo.test.ts`, `fanout.test.ts` — 44 tests, mock-based, no Docker/Cloud |
| `deploy/aws/` | `provision.sh`, `build-image.sh`, `user-data.sh`, `teardown.sh`, `iam-policy.json`, `sdlc-worker.service` — the verified EC2 fleet |
| `demo/` | 5-segment live demo: `RUNBOOK.md` + `00-preflight.sh` … `05-durability.sh` + `reset.sh` |
| `docs/` | `README.md` (root), `Findings.md`, `poc-review.md`, `aws-verification.md`, `deployment.md`, `enterprise.md`, `sandcastle-api-notes.md`, `temporal-native-migration.md` |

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
npm test                      # 44 tests, no Docker/Cloud needed
npm run image:build           # build the agent sandbox image (~2 min first time)
npm run drill:agent -- <repo> # full agent path against real Docker, no Cloud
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
| `ANTHROPIC_API_KEY` | reaches the agent only as a container env var | **replaced by `KIRO_API_KEY`** (Kiro headless auth; requires a Kiro tier that can issue API keys) |
| `GH_TOKEN` | injected at clone/push time; never in a payload | unchanged |
| `AGENT_MODEL` | default `claude-sonnet-4-6` | Kiro equivalent TBD in Phase 0 (`--agent` / `--effort`); new optional `AGENT_EFFORT` |
| `SANDCASTLE_IMAGE` | default `sdlc-agent:latest` (renaming to `AGENT_IMAGE` per migration) | `AGENT_IMAGE`, default `sdlc-agent:latest` |
| `CONTAINER_BIN` | — | `podman` |
| `WORKTREE_ROOT` | default `./worktrees` | unchanged — but must be visible to the podman machine on Windows (migration doc §3.2) |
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

**Verified on AWS (2 workers, 4 gates):**

| Gate | Result |
|---|---|
| Workers register with distinct pinned queues | pass |
| Issue → PR from deployed worker (cold clone, Secrets Manager token, 443-only egress) | pass (PR #5) |
| Host terminated mid-agent-run → PR still lands | pass (PR #6, 3m47s recovery) |
| Graceful drain honours policy | **fail — open (F4)** |

**Not validated — treat as assumptions:**

- **Bedrock/Vertex inference path never run.** Every verified run called `api.anthropic.com`
  with a consumer key. This is the #1 enterprise blocker.
- **Workflow versioning absent.** The 7-day approval gate guarantees deploys land mid-execution;
  `patched()` / Worker Versioning has never been exercised against a parked workflow.
- **Concurrency unbounded** (Temporal default 100 activities/worker).
- **Cross-host agent resume impossible** (session JSONL is host-local).
- **Fleet > 2 workers not demonstrated.**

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

## 10. The migration (planned) — Sandcastle → first-party runtime, Docker → Podman, Claude → Kiro, Cloud → local dev server

**Goal:** remove `@ai-hero/sandcastle`; own the sandbox runtime (containers, worktrees, agent
invocation, sessions) inside `src/lib/`, orchestrated by Temporal. The three invariants, the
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
| `docs/sandcastle-api-notes.md` | Sandcastle 0.12.0 API surface, verified against installed types |
| `docs/temporal-native-migration.md` | The migration plan: Sandcastle → first-party runtime, Docker → Podman, Claude → Kiro CLI, Cloud → local dev server, 5 activities → 16 (§10 above) |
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
