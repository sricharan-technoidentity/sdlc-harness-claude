# Code review — 2026-08-19

Full-repo review against the documented requirements. Reviewed as the code **is** —
the migration to the first-party runtime is complete (Sandcastle removed, Podman, Kiro
CLI, local dev server, 17 activities), so all Sandcastle-era behaviour was judged against
its replacement, not the old library. Findings already slated for removal or explicitly
deferred by `docs/temporal-native-migration.md` §10 are tagged `addressed-by-migration`
or `deferred-by-migration` rather than omitted.

Every finding cites file:line. Suspicions without a citable code path are quarantined in
§8.

---

## 1. Requirements model

Extracted from `docs/AGENT_CONTEXT.md`, `README.md`, `docs/enterprise.md`,
`docs/temporal-native-migration.md`, and `docs/phase0-findings.md`. The review brief
also named `docs/Findings.md`, `docs/poc-review.md`, and `docs/runtime-notes.md`
(`sandcastle-api-notes.md`); those three pre-migration docs were read during the review
and have since been removed at the Podman/Kiro cutover. Finding numbers in §3 and §4
refer to the removed 40-item ledger (`Findings.md`); the numbers are preserved here for
traceability.

### R1 — The three invariants

- **R1.1 Git is the durable store; the worktree is a cache.** Every run commits to a
  named branch `agent/<workflowId>`. Only named-branch worktrees exist; `head` /
  `merge-to-head` must not be ported. Recovery re-provisions from the branch and must
  not depend on worktree state; adoption of an orphaned worktree must preserve
  uncommitted work (P4-a).
- **R1.2 Workflow code never imports the runtime.** `workflow.ts`/`activities.ts` share
  only `import type`. `npm run check:bundle` is the enforcement: no `activities.ts`,
  `schemas.ts`, `runtime/*`, or `zod` in the workflow bundle. Workflow-side code: no
  `Date.now`, `Math.random`, `setTimeout`, `process.*`, `fs`, network. `types.ts` is
  types-and-constants only.
- **R1.3 Payloads carry references, never content.** Guards: `assertNoEmbeddedCredentials`
  (in, `repo.ts`), `assertPayloadSize` 64 KB (out, on **every** result type per migration
  §13 rule 7), `tail()` 4 KB, `sanitiseDetails()` 1 KB + redaction, bounded Zod schemas,
  `prose()` rejecting fenced blocks. **Inputs count too.** `ApplicationFailure.message`
  must be redacted (finding 21). The audit script must base64-decode before scanning.

### R2 — The four seams (post-migration: "properties")

- **R2.1 Cancellation** reaches the *in-container process*, not just the `podman exec`
  client (migration §11 item 5).
- **R2.2 Liveness**: heartbeat per *meaningful* output line plus a 15 s timer (§11 item
  13, amended by P2-a). Heartbeat payload carries the `AgentCheckpoint` with session id.
- **R2.3 Resume**: `info.heartbeatDetails` carries the session id; session store captured
  host-side (B5), restored into a fresh container with cwd rewrite (B3); ordering
  capture → heartbeat → continue (§11 item 6).
- **R2.4 Typed results**: tagged-block extraction (last match wins) from the on-disk
  transcript (B6) + named Zod schema; test gate on exit code, never the self-report.

### R3 — Failure-mode table (README "Worker affinity and failure modes")

Each row must exist and be wired: worker death (heartbeat 2 min → scheduleToStart 60 s →
re-provision) · `SandboxLostError` same path · agent hang (resume via sessionId) · agent
idle (`AgentIdleTimeoutError` 600 s, retryable) · test failure (capped tail fed back,
bounded by `maxAttempts`) · invalid structured output (`StructuredOutputError`,
workflow-level retry) · approval timeout (7-day `condition()`) · rejection
(`ApprovalRejectedError`, non-retryable) · graceful-stop orphans (SIGINT/SIGTERM close)
· crash orphans (label reaper `sdlc.owner=<bootId>`) · oversized payloads (64 KB
assertion).

### R4 — Affinity and lifecycle

Pinned queue `sandbox-<host>-<bootId>` (per-boot UUID, finding 14 fixed);
`scheduleToStartTimeout: 60s` on every pinned activity; label-based reaper with
`--format json` (findings 15/16 + P4-b); registry states `provisioning → ready →
closing` with a 1 h idle sweeper; `isSandboxLost()` matches both
`ApplicationFailure(SandboxLostError)` and `TimeoutFailure(SCHEDULE_TO_START)`; secrets
reach the agent only as container env vars; drain policy documented honestly (finding
13/F4 stays open).

### R5 — Security surface (docs/enterprise.md)

`repo.ts`: credential helper instead of URL splicing, `--` separator, scheme allow-list
(findings 20/21/27). `errors.ts`: redact message AND details. Audit script coverage
boundary honestly stated (finding 22). Pre-commit hook scans `sk-ant-`, `ghp_`, JWT, AWS
shapes. Prompt-injection posture documented (untrusted issue text + `--trust-all-tools`
+ open egress). Containerfile: non-root user, `--userns=keep-id` pairing,
`safe.directory`, credential helper, stated stance on the unpinned Kiro installer.

### R6 — Cross-file consistency

Every stated constant (60 s scheduleToStart, 2 min heartbeat, 600 s idle, 7-day gate,
64 KB/4 KB/1 KB caps, ~6m12s recovery, 17 activities, test count) must agree everywhere
it is stated. The 40 findings in the removed `Findings.md` ledger must be accurate
against current code. Migration §10 fixes-by-design: findings 14, 15, 16, 30, 20, 21, 27, 28, 29.
Explicitly not in scope: findings 1–2, 13, 10–12, workflow versioning.

### R7 — Verification evidence

Every claimed property needs a test or a drill; mock-tested vs drill-proven
distinguished; no tautological tests.

---

## 2. Baseline

All commands run on this checkout (Windows host, Node 22 via tsx):

| Command | Result |
|---|---|
| `npm install` | pass — 201 packages, hook installed. **5 audit vulnerabilities (1 critical, 1 high, 3 moderate)** reported; 4 packages' install scripts blocked by `allowScripts` (esbuild ×2, @swc/core, protobufjs) without breaking anything below |
| `npm run typecheck` | pass — clean under `strict` + `noUncheckedIndexedAccess` + `verbatimModuleSyntax` |
| `npm run check:bundle` | pass — 1.6 MiB bundle. Evidence from webpack stats: `modules by path ./src/lib/*.ts 23 KiB **2 modules**`; the only other modules are `@temporalio/*`, `nexus-rpc`, `long`, `ms`. **No `activities.ts`, no `schemas.ts`, no `runtime/*`, no `zod`** — invariant 2 holds in fact |
| `npm test` | pass — **95 tests**, 8 files, 8.3 s (docs say 86 — see F-24) |

Baseline is green. Two baseline observations that are themselves findings:

1. The bundle contains **two** lib modules (workflow.ts + fanout.ts — both
   workflow-side, so this is correct), while every doc says "workflow.ts should be the
   only lib file in the bundle". Doc wording, not a leak. But —
2. `scripts/check-bundle.ts:24-42` asserts **only that bundling succeeds**. Nothing
   inspects the module list. If `activities.ts` leaked into the workflow graph tomorrow,
   bundling would still succeed and `check:bundle` would print `[ok]`. The claimed
   enforcement of invariant 2 is currently observational (a human reading webpack
   stats), not mechanical. See F-1.

---

## 3. Findings

Sorted by severity. CRITICAL = violates an invariant or leaks secrets/source. HIGH =
claimed property not actually implemented. MEDIUM = inconsistency, dead path, or missing
test for load-bearing behaviour. LOW = hygiene.

| # | Severity | Area | Finding | Evidence (file:line) | Doc requirement violated | Suggested direction |
|---|---|---|---|---|---|---|
| F-1 | HIGH | invariant 2 | `check:bundle` enforces nothing about bundle contents. It bundles and prints stats; no assertion rejects `activities.ts`/`schemas.ts`/`zod`/`runtime/*` in the module list. The gate that "enforces" invariant 2 would pass a leaked boundary. | scripts/check-bundle.ts:24-42 | AGENT_CONTEXT §3, README "The three invariants" §2 ("Enforced by `npm run check:bundle`") | Parse webpack's module list and fail if any `./src/lib/` module other than workflow.ts/fanout.ts/types-adjacent modules appears, or if `zod` appears |
| F-2 | HIGH | cancellation seam (P5-a, still open) | Cancellation — and the idle watchdog — kill the whole CONTAINER, not the exec'd process. `killOnCancel` runs `podman kill --signal SIGKILL <container>`; it is wired into every exec's `onAbort`, including the idle watchdog path (`abortWork`). Consequence beyond the documented one: an agent idle timeout (README failure row "Agent idles → retryable") kills the container, so the retry fails with `container state improper`, which is a plain `ExecError` — not matched by `isSandboxLost()` — so the workflow dies instead of recovering. The README row "Agent idles → worktree preserved, retryable" is therefore claimed-but-broken in practice. | src/lib/runtime/podman.ts:284-300; src/lib/runtime/exec.ts:196-221; src/lib/activities.ts:400-420; isSandboxLost at src/lib/workflow.ts:385-395 | Migration §11 item 5; README failure table; AGENT_CONTEXT §7 P5-a (open, honestly) | Kill the exec'd process (`podman exec <id> kill …` against a wrapper with known pid), or classify the resulting dead-container error as sandbox-lost so recovery triggers |
| F-3 | HIGH | agent runtime | The completion grace window is broken in both directions. When it fires, `graceController.abort()` flows through `anySignal` into `execStream`'s abort path, which (a) calls `onAbort` → `killOnCancel` → kills the container, and (b) rejects with `ExecError('Cancelled: podman')`. The "a grace-window cutoff is a completed run, not a failure" branch is unreachable code — the promise has already rejected. A completed agent whose subprocess holds stdout 60 s past the token fails the run and kills the workspace. | src/lib/runtime/agents/kiro.ts:145-156 (grace), 208-216 (unreachable branch); src/lib/runtime/exec.ts:217-221 (reject on abort) | Migration §11 item 2 / §8.5 ("completionSignal + 60 s grace window — Port"); kiro.ts's own comment | Distinguish grace-abort from cancel-abort (separate signal, catch the grace rejection and synthesize exit 0), and do not kill the container on the grace path |
| F-4 | HIGH | approval binding (findings 1–2, still open) | Recovery re-invokes the entire `body`, and the approval gate is inside `body`: a worker lost after approval re-runs the loop, and the already-set `decision` lets the gate pass instantly — unreviewed work published under an earlier approval. The 1 h idle sweeper reclaims the parked workspace during the 7-day gate, so this is reachable on the ORDINARY path, not only on worker death. | src/lib/workflow.ts:127-145 (re-invoke), src/example/workflows.ts:164,227-246 (gate inside body); src/lib/registry.ts:39,112-133 (1 h sweeper vs 7-day gate) | Findings 1–2; enterprise.md "Approval bound to an artifact" | deferred-by-migration (§10 "not in scope"). Real fix: bind approval to a commit sha and enforce at publish |
| F-5 | HIGH | reaper | `reapOrphans()` is called with no `liveOwners` at worker startup, so on a host running two workers, the second worker's startup sweep removes the FIRST worker's live containers (foreign `sdlc.owner` ⇒ reaped). The doc comment claims liveness is "established by asking the containers" — no such mechanism exists; nothing ever populates `liveOwners`. Latent only because the fleet runs one worker per host. | src/lib/worker.ts:103; src/lib/reaper.ts:40-70 | reaper.ts header comment (lines 24-27) describes a mechanism that does not exist | Require `liveOwners` (fail startup without it), or label containers with a heartbeat/lease and reap only stale owners |
| F-6 | MEDIUM | audit | The audit script still collects only object keys named `data`; `Failure.message`/`stackTrace` are plain proto strings and are never scanned. Mitigated since finding 22 was written: `errors.ts` now redacts `message` (errors.ts:127), so the known leak path is closed — but the tool's coverage boundary is unstated in its own output, and any future unredacted failure path is invisible to it. | scripts/audit-history.ts:86-99 | prior finding ; enterprise.md "Leak coverage" | Also collect `message`/`stackTrace` string fields; print the coverage boundary in the report header |
| F-7 | MEDIUM | provisioning | Registry entries stuck in `provisioning` state are never swept: the sweeper skips `provisioning` with no age check, so a workspace whose A4/A5 failed permanently leaks its container until worker restart (the reaper only runs at startup). | src/lib/registry.ts:116-118 | registry.ts:16-22 (the state machine exists precisely so the sweeper and D3 agree) | Skip `provisioning` only while `createdAt` is younger than the provisioning budget (e.g. 15 min) |
| F-8 | MEDIUM | provisioning | `startContainer` is not idempotent across activity retries: the container name is fixed (`sdlc-agent-<workspaceId>`), so a retry after create-succeeded-but-activity-died fails with a name conflict, classified `ExecError` (retryable) — three attempts, then the run fails; `isSandboxLost` does not match. Finding 6 in a new form: adoption fixed the worktree half, the container half now collides on the name. | src/lib/runtime/podman.ts:151; src/lib/runtime/provision.ts:140-165 | prior finding  | On name conflict, inspect/adopt the existing container (label check), or create with a generated name and look up by `sdlc.workspace` label |
| F-9 | MEDIUM | payload discipline | `assertPayloadSize` is not applied to every result type, contrary to migration §13 rule 7. Missing on: `execInSandbox` (bounded by `tail()` instead — acceptable but not the stated rule), `pushBranch` (`{pushed:true}`), `stopContainer` (`{stopped}`), and `ping` (echoes a caller-supplied `label` unbounded in both directions). | src/lib/activities.ts:146-149 (ping), 817-844 (execInSandbox), 679-710 (pushBranch), 759-772 (stopContainer); contrast the asserted ones, e.g. 180, 228, 254 | migration §13 rule 7; README invariant-3 table | Apply the assertion uniformly; cap `ping`'s echo |
| F-10 | MEDIUM | commit collection | `detectBaseRef`'s fallback changed from `HEAD~1` to `HEAD` (finding 9's old form is gone), but the new fallback is worse in the only case that reaches it (no origin, no main/master): `collectCommits` then runs `git log HEAD..HEAD` *in the worktree*, which is empty — a run's commits silently report as zero. The doc comment still claims the fallback exists to "report only this branch's work". | src/lib/runtime/worktree.ts:55-63, 161-172 | prior finding ; worktree.ts:48-54 comment | Resolve the fallback to a sha on the repo before use, or fail loudly when no candidate ref exists |
| F-11 | MEDIUM | prompts | Both pipeline prompts tell the agent it is on branch `{{SOURCE_BRANCH}}`, and no caller ever supplies `SOURCE_BRANCH` — `substitute` leaves unreplaced placeholders standing, so every agent run sees the literal placeholder. (Agents commit regardless because the worktree is already on the branch, so this is silent.) | prompts/implement-issue.md:1, prompts/remediate-advisory.md:1-2; callers at src/example/workflows.ts:180-185 and src/example/cve-workflows.ts:111-118; substitute leaves placeholders at src/lib/activities.ts:892-899 | The prompts' own claim | Pass `SOURCE_BRANCH: ws.branch` in both pipelines |
| F-12 | MEDIUM | injection surface | The CVE pre-check interpolates `advisory.package` into a shell command inside the container with only double quotes — a package name containing `"` or `$(…)` executes. Scanner-supplied data is attacker-adjacent (poc-review item 18). Bounded by the container, but `GH_TOKEN` and `--trust-all-tools` live in that container. | src/example/cve-workflows.ts:87-90 | prior finding  / prior poc-review ; enterprise.md prompt-injection section | Use argv form (`grep -F -e pkg` via `execInWorkspace` argv) or strict-validate the package name |
| F-13 | MEDIUM | repo.ts | `assertAllowedScheme`'s error message lists `file://` among the dangerous transports it rejects, while the code permits `file://` (deliberately, per the block comment). Message and code contradict; a reader of the error learns the wrong rule. | src/lib/repo.ts:176 (permits) vs 178-186 (message) | Finding 27 fix | Reword the message to match the allow-list |
| F-14 | MEDIUM | failure modes | Clone heartbeat gap persists: `ensureRepo` emits `onProgress('cloning')` once before the clone and nothing during it, against a 2-minute `heartbeatTimeout` on shared activities. A repo slower than 2 minutes is killed mid-clone; a SIGKILLed clone can leave a partial directory that satisfies the `exists(target/.git)` cache check, diverting later attempts to the fetch path against a broken repo. | src/lib/repo.ts:57-89; src/lib/workflow.ts:81-85 | prior finding  | Heartbeat on a timer during clone/fetch; verify the clone (`git rev-parse`) before accepting the cache path |
| F-15 | MEDIUM | publish chain | `openPullRequest` remains retryable ×3 and is not idempotent — `gh pr create` succeeding with a lost response yields a duplicate PR (finding 5 survives the split into C1–C4). | src/lib/errors.ts:82-83 (`PullRequestError` retryable); src/lib/workflow.ts:38-43 (3 attempts) | prior finding  | Make C4 non-retryable, or check for an existing PR for the branch before creating |
| F-16 | MEDIUM | fan-out | Findings 10–12 stand: `fanOut` catches `CancelledFailure` like any child failure (cancelling a parent records children as failed and lanes keep launching); the summary cannot fail even if every child failed (documented as deliberate); child ids embed the parent workflowId (partial mitigation of 12) but carry no reuse/conflict policy. | src/lib/fanout.ts:76-98; src/example/cve-workflows.ts:214-217 | prior finding –12 | deferred-by-migration (§10). Re-throw `CancelledFailure`; define a child-id reuse policy |
| F-17 | MEDIUM | drain | Finding 13 stands, honestly documented: the SIGTERM/SIGINT handler calls `registry.closeAll()` then `process.exit(0)`, defeating `shutdownGraceTime`/`shutdownForceTime`. The `drainPolicy()` comment says NOT IN EFFECT. (No doc-vs-code gap here — the code comment is truthful. The systemd unit comment is not: see C-8.) | src/lib/worker.ts:45-53, 200-210 | prior finding ; prior aws-verification F4 | deferred-by-migration (§10) |
| F-18 | MEDIUM | concurrency | Findings 18–19 stand: both Workers register the full activity set with no concurrency options; Temporal's default of 100 concurrent activities applies and cannot be tuned without editing the core. | src/lib/worker.ts:156-175 | prior finding –19; AGENT_CONTEXT §7 "Concurrency unbounded" | Expose `maxConcurrentActivityTaskExecutions` per queue |
| F-19 | MEDIUM | resource lifecycle | Findings 31–34 stand: nothing ever prunes logs or preserved dirty worktrees (`logPath` is a reference that may outlive its target); the container is held through the approval gate; one full clone per repo per worker; webpack runs on every worker boot. | src/lib/activities.ts:366-370 (logs), src/lib/registry.ts:91-106; src/lib/workflow.ts:336-363; src/lib/repo.ts:40-96; src/lib/worker.ts:160 | prior finding –34 | deferred-by-migration in effect; retention/policy work |
| F-20 | MEDIUM | payload / details | `sanitiseDetails` truncates and redacts only TOP-LEVEL string values; nested objects/arrays pass through untouched (finding 23, partially fixed — string redaction was added, the structural gap remains). | src/lib/errors.ts:170-181 | prior finding  | Recurse, or JSON.stringify-then-redact-then-truncate the whole details bag |
| F-21 | MEDIUM | history volume | `failureTail` (≤4 KB) is returned by `execInSandbox` and then passed back into the next iteration's `renderPrompt` input — recorded in history twice per retry (finding 24 stands, bounded). | src/example/workflows.ts:184,201-210; src/example/cve-workflows.ts:117,128-131 | prior finding  | accepted-risk; a log reference + short extract is the documented headroom |
| F-22 | MEDIUM | exec API | Finding 29 half-fixed: the runtime has argv form and all internal callers use it, but the core's pipeline-facing API `PinnedWorkspace.exec()` still accepts only a shell string, so every pipeline author interpolating a value hand-rolls quoting (F-12 is the live example). | src/lib/workflow.ts:94,297 | prior finding ; migration §3.3 ("argv form preferred") | Add an argv-form overload to `exec` |
| F-23 | MEDIUM | observability | Finding 35 partially fixed: activities now emit structured `[name] key=value` start/end lines with workspaceId (migration §13 rule 1), but no log line carries workflowId/runId, so correlating a log line to a run still requires fetching event history. Findings 36–38 stand: no metrics/tracing/health surface, no provenance in results (see F-26), no token/cost accounting. | src/lib/activities.ts:91-110 | prior finding –38; migration §13 | Include workflowId/attempt in `traced` fields (available from `Context.current().info`) |
| F-24 | LOW | docs | Stale counts and numbers. See §5 C-1…C-6. | — | — | — |
| F-25 | LOW | dead code | Finding 40 stands and has grown: `registry.has()`/`ids()` uncalled; `AgentCheckpoint.commitCount` written, never read nor updated with a real count; new dead surface in activities.ts — `writeLog`, `shellQuote`, and a local `detectBaseRef(exec)` shadowed by `worktree.detectBaseRef`; `PrepareRepoResult.defaultBranch` produced but never consumed. | src/lib/registry.ts:67-82; src/lib/types.ts:313; src/lib/activities.ts:876-878,906-908,918-929,173 vs src/lib/workflow.ts:167-171 | prior finding  | Delete; dead surface on a shared core reads as load-bearing |
| F-26 | LOW | provenance | `VerifyWorkspaceResult.agentVersion` exists in the type and `AgentRunner.version()` is implemented, but `verifyWorkspace` never calls it — the field is always absent, and `podmanVersion` is populated with the container's *status string* (`'running'`), not a version. The ready-marker records less than its type claims. | src/lib/runtime/provision.ts:125-126; src/lib/runtime/agents/kiro.ts:106-112 | prior finding ; migration §6.1 A5 | Call `agentRunner.version()` in A5; record the real `podman --version` or rename the field |
| F-27 | LOW | example CLIs | `client.ts` prints a `cloud.temporal.io` watch URL even under the local profile (should be `localhost:8233`); the example worker entry uses the deprecated alias `createSandcastleWorkers` and logs only `SANDCASTLE_IMAGE`; the alias's own comment says "removed at phase 4" and phase 4 is complete. | src/example/client.ts:94; src/example/worker.ts:7,13,23; src/lib/worker.ts:222-230 | migration §9 (alias lifetime) | Point the in-tree entry at `createAgentWorkers`; profile-aware URL; drop or re-date the alias |
| F-28 | LOW | hygiene | `npm audit` reports 5 vulnerabilities (1 critical, 1 high, 3 moderate); 4 dependency install scripts blocked by `allowScripts` (works today, brittle on upgrade). package.json still named/described "sandcastle-temporal … Sandcastle for isolation". Containerfile comments reference `publishBranch` (renamed) and set git identity `Sandcastle Agent`. | package.json:2,6; docker/Containerfile.agent:29,79-80; npm install output | — | Triage audit; rename package metadata; update comments at next touch |
| F-29 | LOW | worktree | `git worktree add` passes the branch name as a bare argv element with no `--` separator; a branch beginning with `-` (the branch derives from the caller-supplied workflow id) is parsed as an option. No shell, so impact is option-injection only. | src/lib/runtime/worktree.ts:110-115 | Finding 28's residue | `git worktree add … -- <branch>` where git supports it, or validate branch names |
| F-30 | LOW | prompts / enterprise | Issue title/body are interpolated into the prompt without being delimited as data ("Treat ticket text as data, not instruction" is the enterprise.md requirement; the prompt does not delimit). Agent runs with `--trust-all-tools` and no network allow-list (finding 26 stands; `network` is an unpicked option). | src/example/workflows.ts:180-185; prompts/implement-issue.md:6-8; src/lib/worker.ts:125-137 | enterprise.md "Prompt injection" | Delimit ticket text in the prompt; default-deny egress remains the real control |

---

## 4. Prior findings status (removed Findings.md ledger, 1–40)

The ledger predates the migration and has been removed at cutover; its line references
pointed at the old code. Status is judged against the current code semantically. Finding
numbers are preserved here as the only remaining record of the ledger's contents.

| # | Status | Evidence |
|---|---|---|
| 1 | **still-open** | `withWorkspace` re-invokes the whole `body` on sandbox loss (src/lib/workflow.ts:127-145); the gate is inside `body` (src/example/workflows.ts:227-246). Explicitly not in migration scope (§10). |
| 2 | **still-open** | 1 h idle sweeper (src/lib/registry.ts:39) under a 7-day gate (src/example/workflows.ts:228); `lastUsedAt` advances only on activity calls (registry.ts:61-65). |
| 3 | **partially-fixed** | Teardown still dispatches D1–D3 to the dead worker's queue — measured cost is now 3 × ~61 s (P5-b) — but per-step failures are caught and swallowed (src/lib/workflow.ts:347-362), so they no longer mask the real cause. |
| 4 | **fixed** | The finally never throws: each teardown step is individually try/caught (src/lib/workflow.ts:353-360). The original error survives. |
| 5 | **still-open** | `PullRequestError` retryable (src/lib/errors.ts:82-83) under a 3-attempt policy (src/lib/workflow.ts:38-43); `gh pr create` not idempotent (src/lib/activities.ts:713-748). |
| 6 | **partially-fixed** | Worktree half fixed by adoption (src/lib/runtime/worktree.ts:93-101, P4-a). Container half now collides on the fixed name — see F-8. |
| 7 | **still-open** | `onProgress` fires once before clone/fetch, never during (src/lib/repo.ts:57-89) against a 2-min shared-queue heartbeat timeout (src/lib/workflow.ts:81-85). See F-14. |
| 8 | **still-open** | `client.ts` sets no `workflowExecutionTimeout`/`workflowRunTimeout` for `issueToPr` (src/example/client.ts:56-69). Fan-out children do carry one (src/lib/fanout.ts:83). |
| 9 | **partially-fixed** | `HEAD~1` is gone, but the fallback is now `HEAD`, which yields an *empty* commit range in the only case that reaches it — see F-10. |
| 10 | **still-open** | `catch` swallows `CancelledFailure` with everything else (src/lib/fanout.ts:86-97). deferred-by-migration. |
| 11 | **still-open** | `fanOut` never rejects by design (src/lib/fanout.ts:64-72 comment, 100-102). deferred-by-migration; documented as deliberate. |
| 12 | **partially-fixed** | Child ids now embed the parent workflowId (src/example/cve-workflows.ts:214-217), but there is still no reuse/conflict policy (src/lib/fanout.ts:79-84). |
| 13 | **still-open** | SIGTERM handler closes workspaces and `process.exit(0)` before the SDK drains (src/lib/worker.ts:200-210); `drainPolicy()` marked NOT IN EFFECT (worker.ts:45-53). Honestly documented in code. deferred-by-migration. |
| 14 | **fixed** | Queue keyed on a per-boot UUID, not pid (src/lib/affinity.ts:35-55); tested (test/runtime.test.ts:174-200). addressed-by-migration. |
| 15 | **fixed** | Label-based ownership (`sdlc.owner=<bootId>`), podman's storage as truth (src/lib/reaper.ts, src/lib/runtime/podman.ts:127-134); Go-map parsing bug found and fixed (P4-b) with a regression test (test/runtime.test.ts:202-242). addressed-by-migration. |
| 16 | **fixed** | Ownership files deleted entirely (src/lib/reaper.ts:13-27). addressed-by-migration. |
| 17 | **no-longer-applicable** | `initOwnership`/`claim` do not exist; the mechanism they guarded is deleted. |
| 18 | **still-open** | Both Workers share one activity object with identical defaults (src/lib/worker.ts:156-175). |
| 19 | **still-open** | No concurrency options exposed (src/lib/worker.ts:72-84,156-175). |
| 20 | **fixed** | Credential helper reads `$GH_TOKEN` from the environment; the token is never in argv or the URL (src/lib/repo.ts:111-121). addressed-by-migration. |
| 21 | **fixed** | `toApplicationFailure` runs `redact()` on `message` (src/lib/errors.ts:122-131,141-150); tested (test/runtime.test.ts:86-110). addressed-by-migration. |
| 22 | **still-open** | The audit script collects only `data` keys; failure messages/stack traces are never scanned (scripts/audit-history.ts:86-99). See F-6. |
| 23 | **partially-fixed** | Strings are now redacted as well as truncated, but only top-level; nested structures pass through (src/lib/errors.ts:170-181). See F-20. |
| 24 | **still-open** | `failureTail` is both an activity result and the next iteration's `renderPrompt` input (src/example/workflows.ts:184,210). See F-21. |
| 25 | **still-open** | `prose()`'s keyword list is bypassable; `filesChanged` carries up to 50 paths (src/lib/schemas.ts:31-52). Documented as accepted residual risk. |
| 26 | **still-open** | `KIRO_API_KEY` + `GH_TOKEN` injected at container creation, agent runs `--trust-all-tools`, network unrestricted by default (src/lib/worker.ts:125-137; src/lib/runtime/agents/kiro.ts:128). |
| 27 | **fixed** | Scheme allow-list + `--` separator on clone and fetch (src/lib/repo.ts:72-89,174-187); tested (test/repo.test.ts:126-152). Note the error-message/code mismatch, F-13. addressed-by-migration. |
| 28 | **fixed** | Push and PR creation are argv form — branch and title cannot be reinterpreted by a shell (src/lib/activities.ts:684-686,718-726). Residual option-injection on `git worktree add`, F-29. addressed-by-migration. |
| 29 | **partially-fixed** | Runtime is argv-first (src/lib/runtime/exec.ts, src/lib/runtime/podman.ts:264-289), but the pipeline-facing `PinnedWorkspace.exec()` remains shell-string-only (src/lib/workflow.ts:94,297). See F-22. addressed-by-migration at the runtime layer. |
| 30 | **fixed** | `RollingTail` bounds process memory; full stream goes to disk (src/lib/runtime/exec.ts:124-152); tested (test/runtime.test.ts:15-40). addressed-by-migration. |
| 31 | **still-open** | Nothing prunes logs or preserved worktrees (src/lib/activities.ts:366-370; src/lib/registry.ts:91-106). |
| 32 | **still-open** | `withWorkspace` holds the container for the whole `body`, including the gate (src/lib/workflow.ts:336-363). Companion to finding 2. |
| 33 | **still-open** | Full clone per repo URL per worker (src/lib/repo.ts:40-96). |
| 34 | **still-open** | `workflowsPath` bundles via webpack on every boot (src/lib/worker.ts:160). |
| 35 | **partially-fixed** | Structured start/end lines with references exist (src/lib/activities.ts:91-110), but no workflowId/runId correlation. See F-23. |
| 36 | **still-open** | No metrics, tracing, or health surface anywhere in src/lib. |
| 37 | **partially-fixed** | Result types have version fields, but `agentVersion` is never populated and no model/image-digest/prompt-hash is recorded (src/lib/runtime/provision.ts:125-126). See F-26. |
| 38 | **still-open** | No usage field is captured or returned; `maxAttempts` bounds attempts, not spend. |
| 39 | **partially-fixed** | New real coverage: worktree adoption against real git (test/worktree.test.ts), watchdog/tail/reaper/affinity units (test/runtime.test.ts), worker-loss recovery as a fast test (test/workflow.test.ts:287-302). Still absent: sweeper firing during the gate, teardown against a dead queue, clone slower than heartbeat, parent cancellation mid-fan-out, replay against recorded histories. |
| 40 | **still-open** | `has()`/`ids()`/`commitCount` remain, plus new dead surface — see F-25. |

**Doc-vs-ledger check:** the removed `Findings.md` presented all 40 as an unmarked
ledger, so it could not disagree with itself; but nothing in it recorded that 14–16,
20–21, 27–28, 30 are fixed and 4, 6, 9, 12, 23, 29, 35, 37, 39 are partially fixed. A
reader of the ledger alone would believe finding 14's pid-queue bug is live. The
migration doc §10 records the fixes, so the record exists — but the *ledger of record*
was stale, which is why it was removed. This section now serves as the finding-status
record.

---

## 5. Docs-vs-code contradictions

| # | Doc claim | Code fact | References |
|---|---|---|---|
| C-1 | "largest payload 486 bytes against a 4 KB budget" | The cited audit artifact reports 45 payloads, 3221 B total, largest **255 B**; and the budget is **64 KB** (`MAX_ACTIVITY_RESULT_BYTES`), not 4 KB | docs/AGENT_CONTEXT.md:42 vs docs/verification/audit-verify-p5.txt:2-16 and src/lib/types.ts:319-323 |
| C-2 | Pinned queue is `sandbox-<host>-<pid>` (concepts table and affinity diagram) | It is `sandbox-<host>-<bootId>` (per-boot UUID) since finding 14's fix | README.md:56,298 vs src/lib/affinity.ts:47-55 |
| C-3 | "86 tests" and a 5-file test table (README), "86 tests" (AGENT_CONTEXT) | **95 tests across 8 files** — `worktree.test.ts` is missing from both lists | README.md:19,157,421-429; docs/AGENT_CONTEXT.md:203 vs `npm test` output |
| C-4 | "the ~3m45s heartbeat detection before recovery starts" | Re-measured at **~6m12s** on this runtime (P5-b) | src/lib/worker.ts:195 vs docs/phase0-findings.md:520-545 and README.md:123,314 |
| C-5 | "Four properties … **all verified live**", cancellation "verified by cancellation drill — container reaped in ~6s" | Cancellation kills the whole container (P5-a), and "worker lost mid-run → run completes" is recorded as **FAIL** — the README's own next section contradicts the table | README.md:89-97 vs README.md:119-124 and docs/AGENT_CONTEXT.md:278-279 |
| C-6 | CLAUDE.md describes the pre-migration stack wholesale: "44 tests", Sandcastle 0.12.0 pinned, `activities.ts` "THE ONLY file that imports Sandcastle", five coarse activities | Sandcastle is removed, there are 17 activities and 95 tests, no file imports Sandcastle | CLAUDE.md (§2, §4, §5) vs package.json:30-44 and src/lib/activities.ts |
| C-7 | "workflow.ts should be the only `lib` file in the bundle" | Two lib modules legitimately bundle (workflow.ts + fanout.ts) | docs/AGENT_CONTEXT.md:84, README.md:250-251 vs check:bundle webpack stats |
| C-8 | systemd unit: "lib/worker.ts hands SIGTERM to Worker.shutdown() rather than exiting on the spot" | The handler calls `registry.closeAll()` then `process.exit(0)`; drain is NOT IN EFFECT | deploy/aws/sdlc-worker.service:10-13 vs src/lib/worker.ts:200-210 (deploy/aws is documented as pre-migration, but the comment was wrong on the old stack too — it is finding 13) |
| C-9 | `assertAllowedScheme` error message: `file://` listed among rejected transports | Code permits `file://` (deliberate, per the block comment) | src/lib/repo.ts:176 vs 178-186 |
| C-10 | `toApplicationFailure` doc comment: "Re-throw a Sandcastle error as a Temporal ApplicationFailure" | Sandcastle is gone; these are the runtime's own classes | src/lib/errors.ts:99-101 (the body of the comment is otherwise accurate) |
| C-11 | errors.ts claims the workflow-side `nonRetryableErrorTypes` lists and the error sets "cannot drift apart silently" | They have drifted: workflow lists 4 and 6 entries (including `ConfigDirError`); errors.ts's non-retryable set has 13 (adding `ImageNotFoundError`, `SessionNotFoundError`, `PushDeniedError`, `ValidationError`, `InvalidArgumentError`, `StructuredOutputError`, `ApprovalRejectedError`). Inert because `ApplicationFailure.nonRetryable` is authoritative — the workflow-side lists are dead code that reads as load-bearing (poc-review "Minor notes" called this out pre-migration; still true) | src/lib/workflow.ts:40,66-75 vs src/lib/errors.ts:32-65 |
| C-12 | deploy/aws scripts provision `ANTHROPIC_API_KEY` and `SANDCASTLE_IMAGE` | The code reads `KIRO_API_KEY`; a fleet provisioned by these scripts would produce workers with no agent credential. Explicitly documented as pre-migration, so this is a stated boundary, not a silent bug — but the scripts are not marked in-band as stale | deploy/aws/user-data.sh:108-111, provision.sh:53-65 vs src/lib/worker.ts:124-128 |

---

## 6. Coverage gaps (no test and no drill)

| Requirement / behaviour | State |
|---|---|
| Completion grace window (kiro.ts) | No test, no drill exercises it (dummy-kiro exits on its own). F-3 was found by reading, which is exactly how a broken grace path survives. |
| Idle-sweeper firing during the approval gate (findings 1–2 chain) | Untested (finding 39's list, still absent). |
| Teardown against a dead queue | Only the measured P5-b evidence; no test. |
| Parent cancellation mid-fan-out | Untested. |
| `openPullRequest` (C4) | Never executed — no GitHub remote has ever been available (documented in AGENT_CONTEXT §7). |
| Reaper safety with two workers on one host | Untested; F-5 latent. |
| Workflow versioning / replay against recorded histories | Absent (documented as not-validated). |
| Kiro's real output shape, completion token, session store, usage | Unknown — fixtures never captured; everything gated on `scripts/dummy-kiro.mjs` (documented honestly in phase0-findings P2-c). |
| Audit script coverage of failure messages | No test pins the `data`-only collection behaviour (F-6). |
| `repoUrl` audit against a real FAILED clone | `npm run audit` has only ever run over successful runs; finding 21's regression is unit-tested (redact), not audit-tested. |

---

## 7. What is verified as correct

Traced end-to-end and confirmed in code, not just docs:

- **Invariant 1.** Worktrees are cut only on named branches; no `head`/`merge-to-head`
  path exists (src/lib/runtime/worktree.ts:1-8,73-117). Recovery re-provisions the SAME
  branch and re-attaches to it rather than `-b`-ing over it (src/lib/workflow.ts:140-143;
  worktree.ts:110-115), and adopts the dead worker's worktree, preserving uncommitted
  work (worktree.ts:77-101) — regression-tested against real git
  (test/worktree.test.ts:40-82).
- **Invariant 2.** The bundle contains only workflow-side modules (webpack stats, §2);
  `workflow.ts` imports only `@temporalio/*` and `import type` from lib
  (src/lib/workflow.ts:9-18); `fanout.ts` likewise (src/lib/fanout.ts:25); `types.ts` is
  types plus two numeric constants (src/lib/types.ts:319-323). No `Date.now`/
  `Math.random`/`process.*` in any workflow-side file (read in full). The enforcement is
  observational rather than mechanical — that gap is F-1, not a leak.
- **Invariant 3.** Every activity result is reference-shaped; `assertPayloadSize` applied
  to 13 of 17 result paths (gaps enumerated in F-9); `tail()` caps exec output at 4 KB
  (src/lib/activities.ts:836-840); schemas bound strings and arrays and `prose()` rejects
  fenced blocks (src/lib/schemas.ts:31-67); the input side is guarded
  (`assertNoEmbeddedCredentials` + scheme allow-list, src/lib/repo.ts:141-187, unit-tested
  in test/repo.test.ts:20-64,126-152). Proven against a real run: 45 payloads, 3221 B,
  largest 255 B, all seven forbidden shapes clean (docs/verification/audit-verify-p5.txt).
- **Seam 2 (liveness).** Heartbeats fire per output line AND on a 15 s timer
  (src/lib/activities.ts:391-394,407-419); the checkpoint carries sessionId and is
  heartbeated the moment the id exists (activities.ts:414-418; risk item 6 ordering
  honoured); heartbeatDetails round-trip is unit-tested (test/invariants.test.ts:95-121);
  35 heartbeats in one real drill (docs/verification/drill-agent.txt).
- **Seam 3 (resume).** B5 captures the store host-side, B2 checks the HOST (P3-b fixed),
  B3 restores with cwd rewrite (src/lib/runtime/session.ts:117-159,185-223);
  drill:resume recalled a secret across two containers
  (docs/verification/drill-resume.txt). Caveat: against the dummy agent's assumed store
  contract — honestly documented in session.ts:4-30.
- **Seam 4 (typed results).** Last-match extraction, fence unwrapping, schema validation,
  distinct error shapes — all unit-tested (test/output.test.ts) and wired into B6
  (src/lib/activities.ts:577-593). Extraction failure degrades to no-report rather than
  failing the iteration (src/lib/workflow.ts:254-277) — a deliberate, defensible choice.
- **Failure rows confirmed wired:** test gate on exit code, never the self-report
  (src/example/workflows.ts:201-205 — the strongest idea in the codebase, intact);
  maxAttempts give-up (workflows.ts:214-221, tested); rejection non-retryable, nothing
  published (workflows.ts:239-246, tested); 7-day gate with clean timeout
  (workflows.ts:228-237, tested time-skipped); worker-death detection in BOTH failure
  shapes (src/lib/workflow.ts:385-395 — the dual-shape check is present and correct);
  crash-orphan reaping by label (src/lib/reaper.ts:52-70, verified live per P4-b);
  graceful-stop cleanup via SIGINT/SIGTERM closeAll (src/lib/worker.ts:200-218).
- **Error classification.** First-party classes, one set per retryability, unclassified
  errors log a warning and default retryable (src/lib/errors.ts:32-120); tested
  (test/invariants.test.ts:52-93). Finding 21's `message` redaction is present and tested.
- **The bundle/test/typecheck baseline is green** (§2), including the drift the docs
  understate (95 tests, not 86).

---

## 8. Suspicions (not findings — no citable proof)

- `session.ts` captures/restores the session store through `podman exec` + base64 shell
  heredoc-style writes (session.ts:206-214). If Kiro's real v2 store is binary or
  multi-file, restore silently produces a store the CLI ignores — indistinguishable from
  a fresh start except by the resume drill, which has only ever run against the dummy.
  Disprovable only by a real authenticated run.
- `parseSessionId`'s free-text regexes (kiro.ts:232-242) can false-positive on agent
  prose containing "session id: <8+ chars>", capturing a bogus id that B5 then cannot
  find — degrade-to-fresh handles it, so impact is continuity only.
- `prepareRepo` returns `defaultBranch` that no caller consumes (F-25 lists it as dead);
  if a future pipeline assumes it is the ref the worktree was cut from, the two can
  diverge on repos whose default branch moved between A2 and A3.
- The `provisioning`-state sweeper exemption (F-7) plus the fixed container name (F-8)
  interact: a startContainer that fails after create leaves a provisioning-state entry
  AND a named container that only the next boot's reaper collects. Observed-by-reading,
  not reproduced.

---

## 9. Summary

The migration's own claims hold up under re-verification: the baseline is green, the
bundle is clean, the payload discipline is real and measured, and the 40-finding ledger's
migration-era fixes (14–16, 20–21, 27–28, 30) are genuinely fixed in code. The known-open
items the docs admit (1–2, 13, P5-a) are still open exactly as documented.

The new findings concentrate where the docs' own failure-mode analysis predicted:
cross-file seams. Three deserve attention before the next gate run:

1. **F-3** — the completion grace window is dead code that, if ever reached, fails the
   run and kills the container. It has never been exercised.
2. **F-1** — invariant 2's enforcement is a human reading webpack output. One leaked
   import would pass the gate.
3. **F-5** — the startup reaper is unsafe on any host with two workers, and its own
   comment describes a liveness mechanism that does not exist.

And one documentation debt with operational teeth: **C-6** — CLAUDE.md, the always-on
rules file, describes a stack that no longer exists.
