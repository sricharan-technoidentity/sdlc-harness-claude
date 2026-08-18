# CLAUDE.md — sdlc-harness-claude

> Project-specific guidance for Claude Code. Read this first; load skills on demand.
> The single-source project brief is [`docs/AGENT_CONTEXT.md`](docs/AGENT_CONTEXT.md) —
> consult it for anything not covered here.

---

## 1. What this project is

**Durable, auditable, human-gated execution of coding agents in isolated sandboxes.**
A coding agent runs inside a Docker container with a git worktree bind-mounted in.
[Temporal](https://temporal.io) orchestrates the run durably: it survives process/host
death, retries with the agent's conversation intact, parks at a human approval gate that
can hold for days, and records every step in an auditable event history.

Status: proof-of-concept, deployed and verified on AWS. A migration is planned
(Sandcastle → first-party runtime, Docker → Podman, Claude Code → Kiro CLI, Temporal
Cloud → local dev server) — see [`docs/temporal-native-migration.md`](docs/temporal-native-migration.md).

---

## 2. Tech stack

| Layer | Choice |
|---|---|
| Runtime | Node.js 22 (pinned via `.nvmrc`) |
| Language | TypeScript, strict, ESM (`type: "module"`) |
| Orchestration | `@temporalio/*` ^1.14 |
| Sandbox | `@ai-hero/sandcastle` 0.12.0 (pinned exactly, pre-1.0) |
| Test | Vitest (`vitest run`) — 44 tests, no Docker/Cloud needed |
| Run | `tsx` for dev; Temporal's webpack bundles workflow code into a V8 isolate |
| Schemas | Zod + `@standard-schema/spec` |
| Package manager | npm (lockfile committed) |

No Prettier/ESLint — formatting is by convention; match surrounding code.

---

## 3. The three invariants (do not violate)

Everything follows from these. A change that weakens one is wrong **even if tests pass**.
Load the `temporal-invariants` skill before touching `src/lib/`.

1. **Git is the durable store; the worktree is a cache.** Every run commits to a named
   branch (`agent/<workflowId>`). Only `{ type: 'branch' }` is permitted — `lib/`
   rejects `head` and `merge-to-head`.
2. **Workflow code never imports Sandcastle (or any Node built-in / non-deterministic
   code).** Workflow code runs in a deterministic V8 isolate. `src/lib/workflow.ts` and
   `src/lib/activities.ts` share only `import type` (erases at compile time). Enforced
   by `npm run check:bundle` — `workflow.ts` should be the only `lib` file in the bundle.
3. **Payloads carry references, never content.** Everything crossing the
   workflow/activity boundary is serialized into Temporal event history. Activities
   return `{ branch, commitShas, exitCode, logPath, summary }` — never diffs,
   transcripts, or source. Enforced by `assertPayloadSize` (64 KB), `tail()` (4 KB),
   `sanitiseDetails()` (1 KB), bounded Zod schemas, and `prose()` (rejects fenced code
   blocks). **Inputs count too** — workflow arguments land in history exactly like
   results.

---

## 4. Codebase map

```
src/lib/         reusable core — knows nothing about issues/PRs (sacred)
  workflow.ts      withWorkspace(), pinnedActivities(), isSandboxLost()    [workflow]
  activities.ts    THE ONLY file that imports Sandcastle                   [activity]
  worker.ts        dual-worker bootstrap, drain, secrets injection         [activity]
  registry.ts      in-process Map<workspaceId, Sandbox> + idle sweeper     [activity]
  reaper.ts        cross-process orphan container reaping (pid-keyed)      [activity]
  affinity.ts      uniqueTaskQueue() = sandbox-<host>-<pid>                [activity]
  repo.ts          ensureRepo() — clone-on-first-use / fetch-after         [activity]
  errors.ts        Sandcastle tag → ApplicationFailure; retryability       [activity]
  output.ts        tagged-block extraction + Zod validation                [activity]
  schemas.ts       Zod schemas registered by name; prose()                 [activity]
  types.ts         shared types + size constants (TYPES ONLY — workflow-safe)
  fanout.ts        fanOut() — bounded-concurrency child workflows           [workflow]
  connection.ts    Temporal client/worker connection; loadTemporalConfig() [both]
src/example/      two pipelines built on lib/ (the reuse proof)
  workflows.ts     ping, sandboxSmoke, issueToPr (bundler entry point)
  cve-workflows.ts remediateRepo + remediateFleet (fan-out)
  worker.ts / client.ts / approve.ts   CLI entry points
prompts/           agent prompts (implement-issue, remediate-advisory, drills)
docker/            Dockerfile.agent — the sandbox image
test/              44 mock-based tests, no Docker/Cloud
scripts/           drills, audit-history, build-image, check-bundle
deploy/aws/        verified EC2 fleet (ECR-by-digest, Secrets Manager, zero-inbound SG)
demo/              5-segment live demo runbook + driver scripts
docs/              AGENT_CONTEXT.md (read this), deployment, security, migration
```

**`lib/` is sacred.** New pipelines go in `example/`. If a pipeline forces a `lib/`
change, the core has leaked — reconsider the design first.

---

## 5. Commands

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

---

## 6. Standard engineering practices (always apply)

### Before writing code
- **Explore first.** Read neighboring files before writing. This codebase has strong,
  load-bearing comments — preserve them. Do **not** add or remove comments unless asked.
- **Mimic existing patterns.** Use existing utilities (`withWorkspace`, `pinnedActivities`,
  `toApplicationFailure`, `tail()`, `prose()`, `assertPayloadSize`) instead of reinventing.
- **Check what's available** before adding a dependency. Prefer `npm add <pkg>` over
  hand-editing `package.json`. Avoid floating ranges (`latest`, `*`, unbounded `>=`);
  prefer versions published at least 7 days ago.

### While writing code
- **TypeScript strict mode is on** (`strict`, `noUncheckedIndexedAccess`,
  `noImplicitOverride`, `verbatimModuleSyntax`). Do not weaken these; satisfy them.
- **Error handling: boundaries, not line-by-line try/catch.** Match the existing style —
  `toApplicationFailure()` is the activity-side boundary. See `src/lib/errors.ts`.
- **Compact code.** Collapse duplicate else branches, avoid unnecessary nesting, share
  abstractions. No dead code, no commented-out code.
- **No emojis** in code, comments, commits, or docs unless explicitly requested.
- **Never log, commit, or return secrets.** Tokens reach the agent only as container env
  vars; they are never written into prompts, never returned from activities, never present
  in Temporal payloads. The pre-commit hook (`npm run hooks:install`) guards this.

### Verification before declaring done
Run at minimum, in this order, and do not stop on the first failure:

```bash
npm run typecheck && npm run check:bundle && npm test
```

- `check:bundle` is **non-negotiable** for any `src/lib/` change — it enforces invariant 2.
- For activity changes, run the relevant drill (`npm run drill:agent -- <repo>`).
- For any new pipeline, run `npm run audit -- <workflow-id>` against a real run before
  trusting it (base64-decodes payloads first; raw grep gives false passes).
- If a change touches `repo.ts` or anything that builds a clone URL, verify no credentials
  leak into `ApplicationFailure.message` (findings 21–22 in `docs/Findings.md`).

### Tests
- **Test-gate on the exit code, never the agent's self-report.** `exec('npm test').exitCode`
  is the gate; `report.testsPass` is the narrator. This is the strongest idea in the
  codebase — preserve it in any new pipeline.
- Write Vitest tests for new logic. Tests are mock-based and must not require Docker or
  Cloud credentials. Put them in `test/` next to the existing files.
- A failing test that reproduces a bug is the first step of a fix; the test must pass
  after the fix.

### Git
- Match existing commit style (`git log`). Focus messages on **why**, not what.
- Never update git config. Never use `-i` flags. Do not push unless asked.
- Do not commit if there are no changes. The pre-commit hook runs the secret guard — if
  it modifies files and the commit fails, re-stage and retry.
- Never force-push, rewrite history, or delete branches without explicit confirmation.

### Destructive operations
Never run irreversible destructive operations without explicit user confirmation for
that specific action: `rm -rf`, dropping tables, force-push, checking out over
uncommitted changes, sending emails, making payments, calling APIs with real-world
side effects. If a destructive step is required, **stop and describe exactly what you
are about to run and why**, then wait.

---

## 7. Known gotchas

- `provisionWorkspace` in tests must return the queue the test Worker polls, or pinned
  activities go nowhere and the test hangs. That is affinity behaving correctly.
- `loadTemporalConfig` requires an API key starting with `eyJ` — mTLS client
  certificates cannot be used today. Cloud profile only: a loopback
  `TEMPORAL_ADDRESS` selects the local profile (no TLS, no key, bare namespace).
- `authenticated()` in `repo.ts` handles only `https://github.com/` — GitHub Enterprise
  and other hosts receive no credentials.
- The README's failure table says recovery is ~60s; the measured value is ~3m45s
  (heartbeat detection is the dominant term, not `scheduleToStartTimeout`).
- pid-based affinity and reaping break inside containers (pid is usually 1) — finding 14–15.

---

## 8. Open findings to be aware of

Two deep reviews exist: `docs/Findings.md` (40 findings) and `docs/poc-review.md`. The
recurring pattern across all of them: *reasoning correct in one file, quietly
contradicted in another.* Highest-impact:

- **1–2:** Recovery re-invokes the whole `body` callback; the approval gate is inside
  `body`, so a worker lost after approval can publish unreviewed work under the earlier
  approval.
- **13:** SIGTERM handler defeats the documented drain policy.
- **21–22:** Clone/fetch failures write the credentialed URL into
  `ApplicationFailure.message`, which is unguarded and unscanned by the audit script.

Full enterprise-readiness priorities: `docs/enterprise.md`.

---

## 9. Skills available

Load these with `/skill <name>` (or they auto-suggest when relevant):

| Skill | When to use |
|---|---|
| `temporal-invariants` | Before any change to `src/lib/` — the three invariants and how each is enforced |
| `add-pipeline` | Building a new pipeline on `lib/` (the `example/` pattern) |
| `payload-audit` | Running and interpreting `npm run audit` for a workflow run |
| `verification` | The full verification protocol for a change, by surface area |
| `debug-workflow` | A workflow is stuck, failing, or behaving unexpectedly |

---

## 10. Slash commands

| Command | Does |
|---|---|
| `/verify` | Run typecheck + check:bundle + test, report results |
| `/audit $WORKFLOW_ID` | Audit a workflow run for source/secret leaks |
| `/new-pipeline $NAME` | Scaffold a new pipeline in `src/example/` |
| `/drill $REPO` | Run the agent drill against real Docker, no Cloud |
