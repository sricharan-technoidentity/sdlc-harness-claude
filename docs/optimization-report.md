# Enterprise optimization pass — report

Scope: the whole repository, against the brief in `.devin/optimization-prompt.md`.
State at completion: `npm run typecheck && npm run check:bundle && npm test` all pass,
103 tests across 8 files, and `npm audit` reports 0 vulnerabilities.

---

## B. Change summary

### Architecture
- `publish()` in `src/lib/workflow.ts` gained an optional `expectCommitShas`. It is the
  branch state a reviewer approved; publish refuses terminally when the branch has moved.
  This closes the approval-gate hole without changing the `lib/` vs `example/` boundary —
  the pipeline supplies the shas, the core enforces the contract.
- Removed `removeOwnContainers()` (unreferenced; its comment claimed it ran on shutdown,
  which stopped being true when the drain fix landed) and `listByOwner()` (a pure alias
  for `listOwned`). Shutdown cleanup is `registry.closeAll()` in the worker's `finally`,
  after the drain.

### Security
- `scripts/audit-history.ts` now scans failure messages, not just base64 payloads.
  `ApplicationFailure.message` is a plain string on the failure struct, so a payload-only
  decode gave a false pass on a leaked URL.
- Added a `Credentialed URL` pattern to the audit's forbidden list. `repo.ts` authenticates
  through a git credential helper and `redact()` backstops the message, but neither was
  detectable by the audit; a regression in either is now caught.

### Reliability
- The three CLI entry points no longer dump raw stack traces on a connection failure.
  `check:connection` names the address and namespace and points at `npm run temporal:dev`;
  `approve` names the workflow id the reviewer was acting on; `worker` names the address
  and reports a drain that expired past its force deadline as one line. All exit non-zero.

### Dependency vulnerabilities
- `npm audit` reported 5 vulnerabilities (1 critical, 1 high, 3 moderate), all in the
  `vitest -> vite -> esbuild` dev chain. Exploitability here was essentially nil — the
  critical is conditioned on the Vitest UI server listening and the others are dev-server
  issues, while this project only ever runs `vitest run` — but an enterprise reviewer runs
  `npm audit` and sees "critical". Upgraded vitest 2.1.9 -> 4.1.11. All tests pass on the
  new major and the audit is clean. This was measured, not assumed: the upgrade was
  attempted and would have been reverted had the suite broken.

### Testing
- New test: "refuses to publish commits the reviewer never approved". Asserts both the
  terminal failure and that `checkRemote` — the first step of publishing — is never reached.
- `sanitiseDetails` recursion was untested. It walks nested objects — a token one level
  down is exactly as exposed as one at the top — but every existing test was shallow, so a
  regression to top-level-only would have passed. Three tests added: nested redaction,
  nested truncation, and the credentialed URL in `message` rather than `details`.
- `substitute()` (prompt templating) had no tests at all. Four added, including that an
  unknown placeholder is left standing rather than blanked, and that nothing but the
  placeholder is evaluated.
- 103 tests, still mock-based, still no Podman or Cloud needed.

### Dependencies and configuration
- `package.json` renamed `sandcastle-temporal` to `sdlc-harness-claude`, description
  updated from "Sandcastle for isolation" to Podman. The dependency itself was removed at
  cutover; only the metadata still claimed it. Lockfile regenerated.
- `.env.example` documents `REPO_ROOT`, which `worker.ts` reads and nothing described.
  (`KIRO_SESSION_DIR` is deliberately not listed: it belongs to the `dummy-kiro.mjs` test
  double, not to a deployment.)

### Code quality
- Removed every documentation-reference pointer from source comments: 29 section
  references into the migration document, 13 `docs/*.md` pointers, ~17 finding and
  risk-register IDs, and the phase-gate commentary. The reasoning in those comments was
  preserved in every case — only the pointer was dropped, and the load-bearing comments
  this codebase depends on are intact.
- Corrected two comments that had become false rather than merely stale: `workflow.ts`
  claimed B2/B3/B5/B6/B7 "arrive in phase 3" when `runIteration` already composes all of
  them, and `reaper.ts` described findings by number that no longer exist as a ledger.
- `CLAUDE.md` refreshed: it still documented Sandcastle, Docker and 44 tests. Tech stack,
  codebase map (now including `src/lib/runtime/`), test counts, `KIRO_API_KEY`, and the
  open-findings section now match the code.

---

## C. Validation report

| Command | Result |
|---|---|
| `npm run typecheck` | **Verified** — clean |
| `npm run check:bundle` | **Verified** — 1644 KB, `#lib/*` resolves through webpack, invariant 2 holds |
| `npm test` | **Verified** — 103 passed, 8 files |
| `npm audit` | **Verified** — 0 vulnerabilities after the vitest upgrade |
| `npm run check:connection` | **Blocked by environment** — no Temporal dev server running. It resolves the local profile correctly and now fails with an actionable message and exit 1. |
| `npm run image:build` | **Not verified** — needs Podman |
| `npm run drill:agent -- <repo>` | **Not verified** — needs Podman and a built image |
| `npm run audit -- <workflow-id>` | **Not verified** — needs a real run. The script changed, so it must be exercised against a live workflow before being trusted. |

The repository is not production-ready and this pass does not claim it is.

---

## D. Risk register

| Risk | Severity | Impact | Next step |
|---|---|---|---|
| Audit changes unexercised | Medium | The message-scanning and credentialed-URL patterns are unrun against real history. A malformed pattern would fail open — the exact failure mode the script exists to prevent. | Run `npm run audit -- <id>` against a real workflow. |
| `expectCommitShas` is opt-in | Medium | `issueToPr` passes it; a future pipeline that forgets to gets the old, unsafe behaviour silently. | Consider making it required for any pipeline with an approval gate, or asserting its presence when a gate is detected. |
| Approval binds to commit shas, not content | Low | A force-push recreating identical shas would pass. Not reachable through this system — the agent only appends — but the guarantee is sha identity, not review identity. | Accept, or bind the approval to a signed tag. |
| `loadTemporalConfig` requires an `eyJ`-prefixed key | Medium | mTLS client certificates cannot be used. Blocks deployments with a cert-based Temporal Cloud setup. | Add an mTLS branch to the config loader. |
| `authenticated()` handles only `https://github.com/` | Medium | GitHub Enterprise and other hosts silently receive no credentials; a private clone fails at runtime rather than at config time. | Widen the host allow-list or fail fast on an unsupported host. |
| Drill and image build unverified here | Medium | The activity path has not run against real Podman in this pass. | Run `npm run image:build`, then `npm run drill:agent -- <repo>`, on a Podman host. |

Findings 1–2, 13, 14–15 and 21–22 are closed. `CLAUDE.md` section 8 now records the
mechanism for each so they are not silently undone.

---

## E. Production gap analysis

Still required before POC to production:

1. **Run the unverified gates.** Image build, agent drill, resume drill and a payload audit
   against a real run. Three of the seven validation commands have never run in this pass.
2. **Temporal authentication.** API-key-only today. mTLS is a common enterprise requirement.
3. **Git host coverage.** Only `https://github.com/` receives credentials.
4. **Concurrency limits are declared, not tuned.** `maxConcurrentActivities` now exists and
   defaults sensibly, but the right value is a property of the host and has not been measured.
5. **No metrics.** Temporal's own metrics are available but nothing is exported; the
   observability story is structured logs plus event history.
6. **Secret delivery.** Tokens reach containers as environment variables from the worker's
   own environment. Production wants a secret manager with rotation.

`docs/enterprise.md` holds the fuller priority list.

---

## F. Architecture summary

A coding agent runs inside a Podman container with a git worktree bind-mounted in.
Temporal orchestrates durably: it survives process and host death, retries with the
agent's conversation intact, parks at a human approval gate that can hold for days, and
records every step in an auditable event history.

Three invariants carry the design:

1. **Git is the durable store; the worktree is a cache.** Every run commits to
   `agent/<workflowId>`. Losing a worker costs re-work, never work.
2. **Workflow code never imports the runtime.** Workflow code runs in a deterministic V8
   isolate; `workflow.ts` and `activities.ts` share only `import type`. `check:bundle`
   enforces it.
3. **Payloads carry references, never content.** Activities return ids, paths, counts and
   shas — never diffs, transcripts or source. Enforced by `assertPayloadSize`, `tail()`,
   `sanitiseDetails()`, bounded Zod schemas and `prose()`.

`src/lib/` is the reusable core and knows nothing about issues or PRs; `src/lib/runtime/`
is the first-party sandbox runtime; `src/example/` holds the pipelines. A pipeline that
forces a `lib/` change means the core has leaked.

The design decision added by this pass: **an approval is valid only for the commits it was
shown.** Recovery re-invokes the whole workspace callback and the gate lives inside it, so
without that binding a worker lost after approval would re-run the agent and publish work
no reviewer saw.

---

## G. Runbook

```bash
# 1. Install
nvm use                       # Node 22, pinned via .nvmrc
npm install                   # also installs the secret-guard pre-commit hook
npm run hooks:install         # only if the hook did not install

# 2. Configure
cp .env.example .env          # fill in TEMPORAL_*, KIRO_API_KEY, GH_TOKEN
                              # WORKTREE_ROOT and REPO_ROOT must be on a
                              # Linux-native filesystem, not /mnt/c/...

# 3. Start
npm run temporal:dev          # local dev server, UI on :8233
npm run temporal:setup        # one-time: sdlc namespace + 4 search attributes
npm run check:connection      # both connection paths; names the failure if it cannot connect
npm run worker                # terminal 1
npm run start                 # terminal 2

# 4. Test
npm test                      # 96 tests, no Podman or Cloud needed

# 5. Build
npm run check:bundle          # workflow bundle is workflow-only (invariant 2)
npm run image:build           # agent sandbox image, ~2 min first time

# 6. Validate
npm run typecheck && npm run check:bundle && npm test
npm run drill:agent -- <repo>     # full agent path against real Podman
npm run drill:resume -- <repo>    # run 2 recalls run 1's secret
npm run audit -- <workflow-id>    # prove no source or secrets reached event history

# Approval
npm run approve -- --workflow-id <id> --status   # query live progress
npm run approve -- --workflow-id <id>            # approve
npm run approve -- --workflow-id <id> --reject   # reject
```
