# Migration: from `@ai-hero/sandcastle` to a first-party, Temporal-native sandbox runtime — **Podman + Kiro CLI + local Temporal dev server**

**Status:** **cutover complete — all four phase gates passed.** `@ai-hero/sandcastle` is
removed. Phase 0's Kiro fixtures are still missing, so the agent and session work was
built and gated against a stand-in.

Phase 1 (container + worktree runtime, activities A2-A5 and D1-D3) is verified on
Podman + a local dev server inside WSL2: `sandboxSmoke` completes with A2-A5 as four
distinct events and D1-D3 as three, and `npm run audit` passes with a 316-byte largest
payload. Three defects the work order did not predict were found by running it and are
recorded in [`phase0-findings.md`](phase0-findings.md) (P1-a `podman exec --`, P1-b the
parent `.git` mount, P1-c teardown does not cover provisioning failures — open).

Phase 2 (agent runtime, B1 and B4) removes Sandcastle from the run path — proven by
running `drill:agent` to completion with the package physically absent from
`node_modules`. `issueToPr` completes end-to-end through `runIteration` with search
attributes upserted at every stage. Two deviations, both in `phase0-findings.md`: §11
item 3's watchdog rule cannot detect the measured auth hang and was amended to
meaningful lines plus a credential pre-flight (P2-a), and `issueToPr` produces no typed
report until B6 lands in phase 3 (P2-b).

Phase 3 completes the per-iteration chain (B2-B7) and the publish chain (C1-C4), and
deletes `runAgent`. `drill:resume` passes across two separate containers; a full
`issueToPr` run shows 17 distinct activity events. Two more defects found by running
it: `--userns=keep-id` leaves `HOME` empty so nothing can write to `~` (P3-a), and B2
was asking the container rather than the worker whether a session existed, which
silently downgraded every run to a fresh conversation (P3-b).

Phase 4 removed the dependency and fixed repo.ts credential handling, the §8.6 error
table, the image (Kiro, `podman build`) and the env renames. Its gate found two more
defects, both invisible to every test: recovery collided with the orphaned worktree it
was recovering from (P4-a), and the label-based reaper had never actually reaped
anything because `{{.Labels}}` renders a Go map the parser could not read (P4-b). Both
fixed and verified live.

| Phase 0 part | State (2026-08-18) |
|---|---|
| (a) Local dev server, `sdlc` namespace, search attributes, `connection.ts` local profile | **done** — `npm run check:connection` reports `profile : local` against `localhost:7233`, retention 30 days |
| (b) Podman verification + mount-visibility drill | **pass** — failed first on a `/mnt/c` worktree (`git` unusable for any non-root container user), which resolved §15 decision 2 to **WSL2**; re-run green on Ubuntu-24.04 ext4 with rootless podman. Surfaced a §3.3 correction: `--user` requires `--userns=keep-id` |
| (c) Kiro headless characterization fixtures (§4.2) | **partly answered** — real Kiro CLI 2.18.1 installed in WSL2 and its flag surface verified against §4.1; §4.2 items 1, 4, 5 still need an authenticated run. A development stand-in (`scripts/dummy-kiro.mjs`) covers both branches of the open questions |

Evidence and the full deviation list: [`phase0-findings.md`](phase0-findings.md). Three
statements in this document are contradicted by it — §3.2's path-translation requirement,
§4.1's Windows-support claim, and the assumption behind §11 item 8's uid/gid assertion.

Per §16 rule 3 no runtime file is written until (b) and (c) produce evidence. The env
renames in §9 (`ANTHROPIC_API_KEY` → `KIRO_API_KEY`, `SANDCASTLE_IMAGE` → `AGENT_IMAGE`,
`CONTAINER_BIN`) are deliberately **not** applied yet: they belong to phases 2–4, and
applying them during Phase 0 would break the Sandcastle path that the §12 rollback posture
keeps selectable until cutover.
**Scope:** remove the Sandcastle dependency; own the sandbox runtime (containers, worktrees,
agent invocation, sessions) inside `src/lib/`, orchestrated by Temporal. The three invariants,
the two pipelines, and the verified durability properties must survive the move.

**This revision changes four things at once, deliberately:**

| Axis | From | To |
|---|---|---|
| Sandbox runtime | `@ai-hero/sandcastle` (library) | First-party `src/lib/runtime/*` |
| Container engine | Docker | **Podman** (rootless-first, CLI-compatible) |
| Coding agent | Claude Code CLI | **Kiro CLI** (headless mode) |
| Temporal service | Temporal Cloud | **Local dev server** via the Temporal CLI (`temporal server start-dev`) |

It also changes the *shape* of the activity layer: instead of five coarse-grained activities
(`provisionWorkspace`, `runAgent`, `execInSandbox`, `publishBranch`, `teardownWorkspace`), the
runtime is decomposed into **many small, single-purpose Temporal activities** (§6), so that
every step — clone, worktree, container start, prompt render, session restore, agent invocation,
session capture, commit collection, push, PR — is independently visible, retried, timed, and
auditable in event history and the Web UI.

The proposed loop stays **Ralph-shaped but not Ralph-identical**: the workflow owns the loop,
the branch is the memory, and each pass is a sequence of explicit, durable, heartbeated
activities instead of library internals.

**Intended executor:** this document is written to be handed directly to Claude Code (or any
single coding agent) as a complete work order. §16 is the execution protocol: strict phase
order, explicit gates, **no subagents — the implementing agent does all work itself, in the
main loop, one file at a time.**

---

## 1. Why migrate at all

| Driver | Evidence |
|---|---|
| Sandcastle is pre-1.0 and moving | Pinned to `0.12.0` exactly; the Sandcastle API surface was recorded in `docs/runtime-notes.md` (removed at cutover — the runtime is now first-party in `src/lib/runtime/*`) |
| The seams we need are already ours | Cancellation, heartbeats, resume, and typed output are all bridged by hand in `activities.ts`; the library adds an opaque layer *between* two systems we control |
| The error taxonomy doesn't fit | ~20 unexported Effect `TaggedError`s matched by string tag — no `instanceof`, no types, translation table in `errors.ts` exists solely to cope |
| The findings cluster at the boundary | Findings 13–16, 20–22, 27–30 in the prior `Findings.md` ledger (removed at cutover; status assessed in `docs/code-review-2026-08.md`) lived in or around Sandcastle's internals, which we cannot change |
| The feature set we use is a small slice | One sandbox provider, one agent, one branch strategy (`branch`), one run mode (AFK, single-iteration) — the rest is surface we carry but never call |
| **We want Podman, not Docker** | Rootless-by-default, daemonless, no Docker Desktop dependency; Sandcastle's `docker()` provider assumes the Docker CLI/daemon |
| **We want Kiro CLI, not Claude Code** | Headless mode (`kiro-cli chat --no-interactive --trust-all-tools`), API-key auth (`KIRO_API_KEY`), native Windows support since CLI 2.0 — a better fit for this machine and for CI-style automation |
| **We want a local Temporal first** | No Cloud account needed to develop; `temporal server start-dev` ships server + Web UI + persistence in one binary; Cloud remains a config profile, not a code change |

What Sandcastle silently does for us today must not be silently lost. §8 is the parity
inventory; §11 is the list of easy-to-miss behaviours — both updated for Podman and Kiro.

---

## 2. The local Temporal development server

All initial development and verification runs against a local Temporal dev server on this
machine, driven by the Temporal CLI. (Reference: <https://docs.temporal.io/cli> and
<https://docs.temporal.io/develop/run-a-development-server>.)

### 2.1 Bootstrap commands

```bash
# Start the dev server WITH persistence. Without --db-filename all state is
# in-memory and dies with the process — unacceptable here, because the approval
# gate can park a workflow for 7 days and the audit argument needs history to
# outlive the runs.
temporal server start-dev --db-filename .temporal/temporal.db

# Server:  localhost:7233 (gRPC)
# Web UI:  http://localhost:8233
```

Add `.temporal/` to `.gitignore`.

### 2.2 Namespace with adequate retention

The dev server pre-registers only the `default` namespace. Create a dedicated one with
retention above the 7-day approval gate:

```bash
temporal operator namespace create --namespace sdlc --retention 720h   # 30 days
```

`TEMPORAL_NAMESPACE=sdlc` in `.env`. Note the Cloud-format check in
`src/lib/connection.ts` ("namespace must contain a dot") no longer applies locally —
see §9 (`connection.ts` change).

### 2.3 Search attributes for observability (one-time setup)

Workflows upsert these at stage transitions (§7.4); the local server supports them once
created:

```bash
temporal operator search-attribute create --namespace sdlc --name SdlcRepo        --type Keyword
temporal operator search-attribute create --namespace sdlc --name SdlcBranch      --type Keyword
temporal operator search-attribute create --namespace sdlc --name SdlcStage       --type Keyword
temporal operator search-attribute create --namespace sdlc --name SdlcIssueNumber --type Int
```

Then, e.g.:

```bash
temporal workflow list --namespace sdlc --query "SdlcStage = 'awaiting-approval'"
```

### 2.4 Day-to-day CLI traceability

These replace the Cloud UI for local inspection and are the observability baseline every
activity in §6 is designed to feed:

```bash
temporal workflow list    --namespace sdlc
temporal workflow show    --namespace sdlc --workflow-id <id>   # full event history, incl. every activity + heartbeat detail
temporal workflow describe --namespace sdlc --workflow-id <id>  # pending activities, retry state, search attributes
temporal workflow query   --namespace sdlc --workflow-id <id> --name status
temporal workflow signal  --namespace sdlc --workflow-id <id> --name approve --input '{"approved": true, "reviewer": "me"}'
temporal workflow cancel  --namespace sdlc --workflow-id <id>
temporal workflow result  --namespace sdlc --workflow-id <id>
```

`npm run audit -- <id>` (event-history payload scanner) works unchanged against the local
server — it reads history through the same client API.

### 2.5 Cloud is a config profile, not a code path

`loadTemporalConfig()` gains a **local profile** (§9): when `TEMPORAL_ADDRESS` is a
loopback address, TLS and the API key are skipped. The Cloud profile is preserved verbatim
for a later deployment decision; nothing in this migration forecloses it.

---

## 3. Podman instead of Docker

### 3.1 Why Podman fits this design

- **Daemonless**: no long-lived root daemon to hold container state; container metadata lives
  in the user's own storage — which matches our "the worker process owns its containers"
  model and the label-based reaper (§11).
- **Rootless by default**: containers run as the invoking user; a compromised agent container
  does not imply root on the host. This strengthens the isolation half of the project.
- **CLI-compatible**: `podman run|exec|rm|inspect|ps` accept the same flags we need
  (`--label`, `--env`, `--workdir`, `--volume`, `--user`, `--network`, `--cpus`), so
  `runtime/podman.ts` is a thin, fully-owned wrapper — no socket client library, no daemon
  assumption. The binary name is injectable (`CONTAINER_BIN=podman`), which is also how a
  future Docker fallback stays possible.

### 3.2 Windows/WSL2 constraint (this machine)

Podman on Windows runs containers inside `podman machine` (a WSL2 VM). Bind mounts only work
for host paths the machine actually exposes. **Consequences, stated as requirements:**

- `WORKTREE_ROOT` and `AGENT_LOG_ROOT` must live under a path visible to the podman machine
  (the machine mounts the Windows user profile by default; verify with
  `podman machine inspect`). The recommended arrangement is to run the worker and its
  worktrees **inside WSL2** next to the machine, removing the translation layer entirely.
- Path arguments passed to `podman run --volume <host>:<container>` must be machine-side
  paths, not `C:\...` paths. `runtime/podman.ts` must resolve and validate this at container
  creation and fail fast (`CwdError`-class, non-retryable) rather than producing an
  empty-looking mount at runtime.
- Phase 1's acceptance gate includes an explicit mount-visibility drill (§12) before any
  agent code is touched.

### 3.3 The container module

`src/lib/runtime/podman.ts` (replaces the planned `runtime/docker.ts`) owns:

- `createContainer(opts)`: `podman create` (not `run`) with:
  - `--name sdlc-agent-<workspaceId>` (cosmetic; **labels are the authority**)
  - `--label sdlc.owner=<bootId>`, `sdlc.workspace=<workspaceId>`, `sdlc.repo=<repoPath>`,
    `sdlc.branch=<branch>` — this is what the reaper queries (§11, fixes findings 15/16)
  - `--volume <worktreePath>:/home/agent/workspace` (+ uid/gid via `--user`, matching the
    image's `agent` user; `provision.ts` asserts alignment — §11 item 8)
  - `--env KIRO_API_KEY`, `--env GH_TOKEN` (secrets exist only in the container env — the
    injection point moves from Sandcastle's `docker({ env })` to here, unchanged in role)
  - `--network`, `--cpus` passthrough options; `--workdir /home/agent/workspace`
  - then `podman start`; `ContainerStartTimeoutError` after a bounded wait
- `exec(containerId, argv | shell, opts)`: streaming `podman exec` built on
  `runtime/exec.ts`; **argv form preferred** (fixes finding 29); the shell form retained only
  where interpolation is genuinely needed
- `killOnCancel`: cancellation sends `podman kill --signal SIGKILL <container>`-scoped
  process kill for the exec'd process tree (§11 item 5)
- `removeContainer(containerId)`: `podman rm -f`, idempotent
- `listByOwner(bootId)`: `podman ps -a --filter label=sdlc.owner=<bootId> --format json`
- `inspect(containerId)`: liveness/state for `verifyWorkspace` and the reaper

### 3.4 Image

`docker/Dockerfile.agent` builds unchanged with `podman build` (OCI format). Rename it to
`docker/Containerfile.agent` for honesty; keep the directory name to avoid churn. Contents
change (§9): Claude Code CLI out, Kiro CLI in
(`curl -fsSL https://cli.kiro.dev/install | bash`), `git` and `gh` stay. `npm run
image:build` switches to `podman build -t sdlc-agent:latest -f docker/Containerfile.agent docker/`.

---

## 4. Kiro CLI instead of Claude Code

### 4.1 The headless invocation

Kiro CLI's headless mode (<https://kiro.dev/docs/cli/headless/>) is the whole integration
surface:

```bash
KIRO_API_KEY=... kiro-cli chat --no-interactive --trust-all-tools "<prompt>"
```

| Flag / env | Role in this design |
|---|---|
| `KIRO_API_KEY` | Container env var, injected exactly where `ANTHROPIC_API_KEY` was — never in a payload (invariant 3). Requires a Kiro Pro/Pro+/Power subscription tier that can issue API keys |
| `--no-interactive` | Print the response to stdout and exit — the AFK mode the fleet uses |
| `--trust-all-tools` | Headless equivalent of `bypassPermissions`: no human at the keyboard, so nothing may prompt (today's worker.ts comment carries over verbatim) |
| `--trust-tools=read,grep,...` | Finer-grained trust when a pipeline wants it — an option on the runner, no caller yet |
| `--resume-id <sessionId>` | Session resume — the replacement for Claude's `--resume`; drives Seam 3 |
| `--list-sessions` | Session discovery for `findKiroSessionOnHost` (§8.3) |
| `--require-mcp-startup` | Exit code 3 when an MCP server fails to start — classified non-retryable (`McpStartupError`), since retrying a broken MCP config is pointless |
| `--agent <name>` | Named agent profile; future per-pipeline agent selection |
| `--effort <level>` | Reasoning effort (`low|medium|high|xhigh|max`); maps from `AGENT_EFFORT` if set |

### 4.2 What must be established in Phase 0 (characterization)

Unlike Claude Code's `--output-format stream-json`, Kiro's headless output shape is **not
yet verified against this design**. Phase 0 captures fixtures from real runs and answers,
with evidence committed under `test/fixtures/kiro/`:

1. **Stream shape** — does `--no-interactive` emit incremental lines (parseable per-line for
   heartbeats), or a single buffered response at exit? If buffered, the per-token heartbeat
   seam degrades to periodic liveness heartbeats (see §6.2, `invokeAgent`); that is
   acceptable but must be known, not discovered.
2. **Session store** — where Kiro persists sessions on disk, what `--list-sessions` prints,
   and whether a session id can be captured programmatically *during* a run (the way the
   NDJSON init line carries Claude's session id — §11 item 6). If not, capture is
   post-hoc via `--list-sessions` diffing, and `captureSession` (§6.2) absorbs the delta.
3. **Prompt delivery at size** — whether a bare stdin prompt is supported
   (`cat prompt.md | kiro-cli chat --no-interactive ...`); the fallback (render to a file in
   the worktree, `sh -c 'kiro-cli chat ... "$(cat .sdlc/prompt-N.md)"'`) is specified in §6.2
   `renderPrompt`/`invokeAgent` either way, because the 128 KB single-argv limit applies
   regardless (§11 item 1).
4. **Completion token behaviour** — that a prompt-instructed `<promise>COMPLETE</promise>`
   appears verbatim in stdout; the workflow-side loop gates on it exactly as today.
5. **Usage accounting** — whether token usage is reported anywhere in headless output or the
   session store; if absent, `parseSessionUsage` is dropped from the port list and
   cost-accounting groundwork is re-scoped.

`runtime/agents/kiro.ts` implements the `AgentRunner` interface (build argv, deliver prompt,
stream stdout line-by-line, detect completion token, surface session id, classify exit
codes). The interface keeps a Claude adapter *possible* later; none is ported now (§15,
decision 1).

---

## 5. Current state: where the replaced pieces are touched

| File | Sandcastle / Docker / Claude usage | Notes |
|---|---|---|
| `src/lib/activities.ts` | `createSandbox()`, `findClaudeSessionOnHost()`, `AgentProvider`/`SandboxProvider` types; `sandbox.run()` / `.exec()` / `.close()` | The only file that calls the library's runtime — becomes the composition root for the §6 activity set |
| `src/lib/worker.ts` | `docker()` provider, `claudeCode()` agent, env injection | Constructs providers; the secrets boundary lives here — becomes `podman` runtime + `kiro` agent construction |
| `src/lib/registry.ts` | `Sandbox` handle type; `close()` semantics (dirty-worktree preservation) | In-process map + idle sweeper — entry type changes to `SandboxHandle` |
| `src/lib/reaper.ts` | Matches containers by `/home/agent/workspace` bind-mount source — because Sandcastle exposes **no container id and accepts no labels** | This indirection disappears the moment we create the containers ourselves with labels |
| `src/lib/errors.ts` | Tag-name matching against Sandcastle's unexported Effect errors | Becomes a plain classification of our own error classes |
| `src/lib/repo.ts` | None — cloning is already ours | Unchanged in role; gains the credential/scheme fixes (§10) |
| `src/lib/output.ts` | None — extraction already reimplemented here | Unchanged |
| `src/lib/connection.ts` | Temporal Cloud only (TLS + API key + namespace-suffix checks) | Gains the local profile (§2.5, §9) |
| `src/lib/schemas.ts`, `workflow.ts`, `fanout.ts`, `affinity.ts` | None | Workflow-clean side; `workflow.ts` gains the activity-grouping helpers (§7) |
| `docker/Dockerfile.agent` | Built to Sandcastle's expectations; Claude Code installed | Renamed `Containerfile.agent`; Kiro CLI installed instead (§3.4) |
| `test/`, `scripts/` | `ActivityDeps` injection seams; drills exercise the real path | Fakes move to our interfaces; drills run against Podman + the local server |
| `.env.example`, `README.md`, `docs/*` | Cloud/Sandcastle/Claude references | Updated per §9 |

`ActivityDeps` is the seam that makes this migratable at all: providers were always
injectable. The seam narrows to our own interfaces (`SandboxHandle`, `AgentRunner`).

---

## 6. The activity inventory (fine-grained — the core of this revision)

The design rule: **anything an operator might want to see, time, retry, or blame on its own
line in event history is its own activity.** Sixteen activities replace the current five.
Each entry below specifies: queue, input, result (references only — invariant 3), timeouts,
retry posture, and heartbeats. All types land in `src/lib/types.ts`; all implementations in
`src/lib/activities.ts` (thin, composing `src/lib/runtime/*`); all workflow-side sequencing
in `src/lib/workflow.ts` and `src/example/workflows.ts`.

Two task-queue rules are unchanged and load-bearing:

- **Shared queue** (`sdlc-agents`): host-independent placement. Only `ping` and
  `prepareRepo` run here; `prepareRepo` is what *discovers* the owning worker and returns
  its pinned queue.
- **Pinned queue** (`sandbox-<host>-<bootId>`): everything touching the worktree or
  container. `scheduleToStartTimeout: 60s` remains the dead-worker detector (unchanged
  semantics; pid → boot UUID per §10).

Default retry/timeout posture (overridden per activity where noted):

| Group | scheduleToStart | startToClose | heartbeatTimeout | attempts |
|---|---|---|---|---|
| shared (`ping`, `prepareRepo`) | — | 15 min | 2 min | 3 |
| pinned (everything below) | 60 s | 1 h (4 h for `invokeAgent`) | 2 min | 3 |

### 6.1 Provisioning chain

| # | Activity | Queue | Input → Result | Heartbeats | Retry notes |
|---|---|---|---|---|---|
| A1 | `ping(label)` | shared | `string → string` | — | unchanged; worker-identity probe |
| A2 | `prepareRepo({ repoUrl })` | shared | `→ { repoPath, taskQueue, defaultBranch }` | `{ stage }` per clone/fetch stage | Clone/fetch failures retryable (`NetworkError`); bad URL non-retryable (`CwdError`-class). **This activity replaces `provisionWorkspace`'s affinity-discovery role**: whichever worker serves it owns everything downstream; it returns `uniqueTaskQueue()` |
| A3 | `createWorktree({ repoPath, branch, baseRef })` | pinned | `→ { workspaceId, worktreePath, branch }` | one: `{ stage: 'worktree' }` | `WorktreeError` retryable (transient git lock), dirty-target collision non-retryable. Registers the workspace in `registry` in a `provisioning` state |
| A4 | `startContainer({ workspaceId })` | pinned | `→ { containerId, containerWorkdir }` | `{ stage }` at create / start / wait-ready | `ContainerStartTimeoutError`, image-pull failures retryable; `ImageNotFoundError` and mount-path validation (`CwdError`) non-retryable — a misconfigured worker should fail loudly, not burn three attempts |
| A5 | `verifyWorkspace({ workspaceId })` | pinned | `→ { podmanVersion, gitVersion, kiroVersion, uidGidOk }` | — | The explicit "ready" marker in history. Runs `git --version`, `kiro-cli --version`, uid/gid assertion, `safe.directory` check inside the container. Any failure non-retryable (image/host defect) |

Workflow-visible effect: provisioning now occupies **four distinct events** in history
(clone, worktree, container, verify) instead of one opaque `provisionWorkspace`.

### 6.2 Per-iteration chain (one full set per workflow loop pass)

| # | Activity | Queue | Input → Result | Heartbeats | Retry notes |
|---|---|---|---|---|---|
| B1 | `renderPrompt({ workspaceId, promptFile, promptArgs, iteration })` | pinned | `→ { promptPath, promptBytes }` | — | `PromptError` non-retryable (missing template). Writes the rendered prompt to `<worktree>/.sdlc/prompt-<iteration>.md` (gitignored) — **returns path + byte count only** (invariant 3). This makes prompt construction, previously invisible inside Sandcastle, an auditable step |
| B2 | `resolveResumeSession({ workspaceId, requestedSessionId? })` | pinned | `→ { sessionId?, source: 'input'\|'heartbeat'\|'none' }` | — | Never fails on a missing session: degrades to `source: 'none'` (fresh conversation), exactly the current `runAgent` fallback — now a **visible decision in history** instead of a log line |
| B3 | `restoreSession({ workspaceId, sessionId })` | pinned | `→ { sessionFilePath }` | — | Only scheduled when B2 returns a session id. Copies the session store into the container with the **cwd rewrite** (§11 item 4). `SessionNotFoundError` → workflow catches and re-runs B2/B3-skipped fresh path; not retried |
| B4 | `invokeAgent({ workspaceId, promptPath, sessionId?, idleTimeoutSeconds? })` | pinned | `→ { exitCode, completionSignal?, sessionId?, logPath }` | **Per output line** (or every 15 s if Kiro's output proves buffered — §4.2): the `AgentCheckpoint` `{ sessionId?, iteration, commitCount, updatedAt, linesSeen }` | `AgentIdleTimeoutError` retryable; cancellation kills the in-container process (§11 item 5); `McpStartupError` (exit 3 with `--require-mcp-startup`) non-retryable. `startToCloseTimeout: 4h` — the only activity whose ceiling is raised |
| B5 | `captureSession({ workspaceId, expectedSessionId? })` | pinned | `→ { sessionId, sessionFilePath, usage? }` | — | Copies the session store container→host, extracts the id (and usage if Kiro exposes it — §4.2 item 5). A missing store after a successful run is a warning, not a failure: commits are on the branch (invariant 1), continuity is a bonus |
| B6 | `extractReport({ logPath, tag, schemaName })` | pinned | `→ { output }` | — | Reads the on-disk transcript, extracts the tagged block, validates against the named Zod schema. `StructuredOutputError` retryable *once* by the workflow's attempt loop (the next iteration feeds the failure back), not by Temporal |
| B7 | `collectCommits({ workspaceId, baseRef? })` | pinned | `→ { commitShas, baseRef }` | — | `git log <base>..HEAD` via `detectBaseRef` (§11 item 11, moved with its comment) |

Sequencing per pass: `B1 → B2 → (B3)? → B4 → B5 → B6? → B7`, composed by the workflow.
The old single `runAgent` disappears; `RunAgentResult` is assembled workflow-side from
B4/B5/B6/B7 results. `input.output` (tag + schemaName) routes to B6.

### 6.3 Publish chain

| # | Activity | Queue | Input → Result | Heartbeats | Retry notes |
|---|---|---|---|---|---|
| C1 | `detectPublishBase({ workspaceId })` | pinned | `→ { baseRef, commitShas }` | — | Reuses `detectBaseRef`; separates "what did the agent do" from "did the push work" |
| C2 | `checkRemote({ workspaceId })` | pinned | `→ { hasRemote, isGitHub }` | — | The current local-mode/`gh`-resolvable branching, made explicit and queryable |
| C3 | `pushBranch({ workspaceId })` | pinned | `→ { pushed: true }` | `{ stage: 'pushing' }` | `PushError` retryable; `PushDeniedError` non-retryable (the current 403-classification logic moves here unchanged) |
| C4 | `openPullRequest({ workspaceId, title, body })` | pinned | `→ { prUrl, prNumber }` | `{ stage: 'opening-pr' }` | `PullRequestError` retryable; argv-form exec (§11, finding 28/29) |

The workflow composes C1–C4 into the old `PublishResult` shape (`mode: 'github'|'local'`
falls out of C2). `PinnedWorkspace.publish()` remains as a convenience helper that runs the
chain, so `src/example/` pipelines barely change.

### 6.4 Teardown chain

| # | Activity | Queue | Input → Result | Heartbeats | Retry notes |
|---|---|---|---|---|---|
| D1 | `stopContainer({ workspaceId })` | pinned | `→ { stopped: true }` | — | Idempotent; already-gone is success |
| D2 | `removeWorktree({ workspaceId, preserveDirty: true })` | pinned | `→ { preservedWorktreePath? }` | — | Idempotent; dirty-worktree preservation ported verbatim (§8.4) |
| D3 | `unregisterWorkspace({ workspaceId })` | pinned | `→ void` | — | Registry removal as its own event — closes the trace opened by A3 |

Teardown semantics are unchanged and **must stay so**: run in a non-cancellable scope,
never fail the workflow (log + let the reaper collect). The three-way split exists purely
for observability — a teardown that half-ran now shows *which* third it reached.

### 6.5 What stays coarse, on purpose

`execInSandbox` (the test-gate command) remains a single generic exec activity: its
granularity is caller-defined (one call per command), and splitting it further would
invent structure the caller already provides. `ping` stays trivial.

---

## 7. Workflow changes

### 7.1 `src/lib/workflow.ts`

- `pinnedActivities(taskQueue)` and `sharedActivities` remain the two proxy groups, but the
  `Activities` type now has the §6 surface. Per-group overrides: `invokeAgent` gets its own
  proxy with `startToCloseTimeout: '4 hours'`.
- `withWorkspace()` is re-sequenced to the granular chain:

```ts
// shared
const repo = await sharedActivities.prepareRepo({ repoUrl });
const pinned = pinnedActivities(repo.taskQueue);
// pinned
const wt  = await pinned.createWorktree({ repoPath: repo.repoPath, branch, baseRef });
await pinned.startContainer({ workspaceId: wt.workspaceId });
await pinned.verifyWorkspace({ workspaceId: wt.workspaceId });
// ... body(workspace) ...
// finally, non-cancellable: D1 → D2 → D3 (each failure logged, never thrown)
```

- `PinnedWorkspace` grows the iteration helpers used by pipelines:

```ts
interface PinnedWorkspace {
  workspaceId: string; branch: string; taskQueue: string;
  runIteration(input: RunIterationInput): Promise<IterationResult>; // B1→B7 composed
  exec(command: string): Promise<ExecResult>;                        // execInSandbox
  publish(input: { title: string; body?: string }): Promise<PublishResult>; // C1→C4 composed
}
```

- `isSandboxLost()` is unchanged in logic (both `ApplicationFailure(SandboxLostError)` and
  `TimeoutFailure(SCHEDULE_TO_START)`); it now also applies per-activity — a dead worker
  surfaces at whichever §6 step was in flight, which is the point of the decomposition.
- Recovery (`recoverOnSandboxLost`) re-runs A3–A5 on a fresh worker — cheaper and more
  precise than today's opaque re-provision.

### 7.2 `src/example/workflows.ts` (`issueToPr`)

- The attempt loop calls `ws.runIteration(...)` instead of `ws.runAgent(...)`; the report
  array, `priorSession` threading, and the `TestsFailing` terminal failure are unchanged.
- Stage transitions additionally **upsert search attributes** (§7.4).
- The approval gate (`condition()` + `approveSignal` + `statusQuery`) is untouched —
  durable state on the local server, survives restarts because of `--db-filename`.

### 7.3 `src/example/cve-workflows.ts`

`remediateRepo` / `remediateFleet`: import/renames only; the deterministic pre-check and
risk-proportionate auto-approve are untouched. If either pipeline forces a `lib/` change,
the core has leaked — same rule as today.

### 7.4 Search attributes (observability)

At each stage transition, workflows upsert (TS SDK: `upsertSearchAttributes` from
`@temporalio/workflow`, keys created per §2.3):

- `SdlcRepo` ← `input.repoUrl`, `SdlcBranch` ← branch, at start
- `SdlcIssueNumber` ← `input.issueNumber` (issueToPr)
- `SdlcStage` ← `'provisioning' | 'implementing' | 'testing' | 'awaiting-approval' | 'publishing' | 'done' | 'failed'` at each transition

This makes `temporal workflow list --query "SdlcStage = 'awaiting-approval'"` the fleet
dashboard, and gives the Web UI filterable rows at <http://localhost:8233>.

---

## 8. Feature parity inventory (updated)

**Port** = reimplement in `runtime/`. **Defer** = interface leaves room, not built now.
**Drop** = deliberately excluded.

### 8.1 Sandbox providers

| Feature | Used today | Disposition |
|---|---|---|
| `docker()` — bind-mount provider | ✅ the fleet | **Port** → `runtime/podman.ts` (Podman CLI; `CONTAINER_BIN` injectable) |
| Container options: uid/gid, env, network, mounts, cpus | partially | **Port** uid/gid/env/network/cpus; **defer** groups/devices/SELinux |
| `maxOutputTailChars` (64 KiB tail bound) | implicit | **Port** — applied to *process memory*, not just the returned tail (finding 30) |
| `podman()` | no | **Subsumed** — Podman is now the primary, not the afterthought |
| `vercel()`, `daytona()` (remote providers) | no | **Drop** — remote sandboxes break host-disk affinity |
| `noSandbox()` | no | **Drop** — tests use fakes against `SandboxHandle` |
| provider factories | no | **Drop** — one provider, owned |

### 8.2 Agent providers

| Feature | Used today | Disposition |
|---|---|---|
| `claudeCode()` | ✅ | **Replaced** → `runtime/agents/kiro.ts` behind `AgentRunner`; a Claude adapter is **deferred**, not ported (§15.1) |
| NDJSON stream parsing (text / tool_call / session_id / usage) | ✅ heartbeat seam | **Port, contingent on §4.2 item 1** — golden-file tested against captured Kiro output; if Kiro's headless output is plain text, the parser is line-based liveness + completion-token scan, and typed events are dropped |
| Prompt via **stdin** / file (128 KB argv limit) | yes, invisibly | **Port** — `renderPrompt` (B1) makes it explicit; stdin-vs-file settled in Phase 0 (§4.2 item 3) |
| `codex()`, `cursor()`, `opencode()`, etc. | no | **Defer** — `AgentRunner` leaves the seam |
| `buildInteractiveArgs` / TUI | no | **Drop** — AFK fleet, no TTY |

### 8.3 Sessions

| Feature | Used today | Disposition |
|---|---|---|
| Capture session store sandbox → host | ✅ | **Port** → `runtime/session.ts` (`captureSession`, B5) — on-disk layout TBD by §4.2 item 2 |
| Resume with `cwd` rewrite | ✅ | **Port** (`restoreSession`, B3) — if Kiro's store is path-sensitive; verified in Phase 3 by `drill:resume` |
| Locate by id | ✅ | **Port** as `findKiroSessionOnHost` built on `--list-sessions` (`resolveResumeSession`, B2) |
| `parseSessionUsage` | no | **Conditional port** — only if §4.2 item 5 finds usage data |
| `forkSession` | no | **Defer** |

### 8.4 Worktrees and lifecycle

| Feature | Disposition |
|---|---|
| `createSandbox({ cwd, branch, baseBranch })` | **Port** → `runtime/provision.ts`, split across A3/A4/A5 |
| Branch strategy `{ type: 'branch' }` only | **Port**; `head`/`merge-to-head` stay **dropped** (invariant 1) |
| Dirty-worktree preservation | **Port** (D2) |
| `copyToWorktree`, hooks | **Defer** |
| In-image git setup (`safe.directory`, identity) | **Keep in image**; asserted by A5 instead of assumed (§11 item 8) |
| Commit-collection timeout | **Port** (B7) |

### 8.5 Run semantics

| Feature | Disposition |
|---|---|
| Workflow-owned loop, one activity-set per pass | **Keep and deepen** — the §6.2 chain *is* the Ralph shape with full observability |
| `completionSignal` detection + 60 s grace window | **Port** (B4; §11 item 2) |
| `idleTimeoutSeconds` | **Port** (`runtime/exec.ts` watchdog; §11 item 3) |
| File logging + per-line event callback | **Port** — full transcript at `logPath`, never in a payload |
| Cancellation kills the in-container process | **Port** (§11 item 5; Podman variant specified in §3.3) |
| `Output.object` extraction | **Port as-is** → B6 (`output.ts` unchanged) |
| Prompt `{{KEY}}` substitution | **Port** → B1 |
| Prompt shell-expression preprocessing | **Drop** |

### 8.6 Errors

Replace the ~25 matched-by-string Effect tags with our own small class set (same `name`s so
`errors.ts`'s table and the workflow's `nonRetryableErrorTypes` stay stable):

`CwdError`, `PromptError`, `AgentIdleTimeoutError`, `ContainerStartTimeoutError`,
`ImageNotFoundError`, `WorktreeError`, `ExecError`, `SessionNotFoundError`,
`McpStartupError`, `PushError`, `PushDeniedError`, `PullRequestError`,
`StructuredOutputError`, `SandboxLostError`, `ApprovalRejectedError`.

---

## 9. File-by-file change list

| File | Change |
|---|---|
| `package.json` | Remove `@ai-hero/sandcastle`. Keep `zod`, `@standard-schema/spec`, `@temporalio/*` ^1.14. New scripts: `temporal:dev` (`temporal server start-dev --db-filename .temporal/temporal.db`), `temporal:setup` (namespace + search attributes, §2.2–2.3). `image:build` switches to `podman build` |
| `.env.example` | Local profile: `TEMPORAL_ADDRESS=localhost:7233`, `TEMPORAL_NAMESPACE=sdlc`, `TEMPORAL_API_KEY` blank/commented. `ANTHROPIC_API_KEY` → `KIRO_API_KEY`. `SANDCASTLE_IMAGE` → `AGENT_IMAGE` (one release of back-compat read). New: `CONTAINER_BIN=podman`, `AGENT_EFFORT` (optional) |
| `src/lib/connection.ts` | **Local profile**: if `TEMPORAL_ADDRESS` is loopback (`localhost`/`127.0.0.1`), skip TLS, skip API-key and namespace-suffix validation; `Connection.connect({ address })` / `NativeConnection.connect({ address })` plaintext. Cloud path preserved verbatim behind the same functions. `check:connection` prints which profile it used |
| `src/lib/types.ts` | Add the §6 input/result types (`PrepareRepoResult`, `CreateWorktreeInput/Result`, `StartContainerResult`, `VerifyWorkspaceResult`, `RenderPromptInput/Result`, `ResolveResumeSessionInput/Result`, `RestoreSessionResult`, `InvokeAgentInput/Result`, `CaptureSessionResult`, `ExtractReportInput/Result`, `CollectCommitsResult`, `DetectPublishBaseResult`, `CheckRemoteResult`, `OpenPullRequestInput/Result`, `RemoveWorktreeResult`, …). `RunAgentInput/Result` removed once pipelines move to `runIteration`. `AgentCheckpoint` gains `linesSeen`. All reference-shaped, all bounded — invariant 3 |
| `src/lib/runtime/podman.ts` | **New** — §3.3 |
| `src/lib/runtime/worktree.ts` | **New** — `git worktree add/remove`, dirty detection, preservation (D2's guts) |
| `src/lib/runtime/exec.ts` | **New** — spawn-and-stream: argv **and** shell forms, per-line callbacks, 64 KiB retained tail (finding 30), idle watchdog, abort → in-container kill, `onLine` errors swallowed (§11 item 10) |
| `src/lib/runtime/provision.ts` | **New** — composes worktree + podman into a `SandboxHandle`; asserts uid/gid alignment (§11 item 8) |
| `src/lib/runtime/agent.ts` | **New** — `AgentRunner` interface |
| `src/lib/runtime/agents/kiro.ts` | **New** — §4 |
| `src/lib/runtime/session.ts` | **New** — capture/locate/rewrite/copy per §8.3 |
| `src/lib/activities.ts` | Rewrite to the §6 inventory: sixteen thin activities composing `runtime/*`; Sandcastle import gone; `assertPayloadSize`/`tail` kept and applied to every new result; per-activity structured log lines (§7.4 companion, below in §13) |
| `src/lib/registry.ts` | Entry stores `SandboxHandle` (with `containerId`); workspace states `provisioning → ready → closing` so the sweeper and D3 agree on lifecycle |
| `src/lib/reaper.ts` | Rewrite around `podman ps --filter label=sdlc.owner=<bootId>`; delete ownership files entirely (findings 15/16) |
| `src/lib/affinity.ts` | pid → per-boot UUID: `sandbox-<host>-<bootId>` (finding 14) |
| `src/lib/errors.ts` | Classify our own classes; add `message` redaction (finding 21); table per §8.6; `McpStartupError` + `ImageNotFoundError` non-retryable |
| `src/lib/repo.ts` | Credential-helper auth instead of URL splicing, `--` separator, scheme allow-list (findings 20/21/27) |
| `src/lib/worker.ts` | Construct `podman` runtime + `kiro` agent; secrets injection point unchanged in role (`KIRO_API_KEY`, `GH_TOKEN`); `createSandcastleWorkers` → `createAgentWorkers` (alias one release); drain policy comments carried over verbatim (F4 stays open) |
| `src/lib/workflow.ts` | §7.1 — granular sequencing, `invokeAgent`-specific proxy group, search-attribute helper |
| `src/lib/output.ts`, `schemas.ts`, `fanout.ts` | Unchanged |
| `docker/Dockerfile.agent` → `docker/Containerfile.agent` | Kiro CLI instead of Claude Code (§3.4); uid/gid, `safe.directory`, credential helper kept |
| `src/example/*` | `runAgent` → `runIteration`; search-attribute upserts at stage transitions; otherwise untouched |
| `scripts/agent-drill.ts`, `resume-drill.ts` | Point at the new deps; **run against Podman + the local dev server**; drills are the acceptance gate |
| `scripts/build-image.ts` | `podman build` |
| `scripts/audit-history.ts` | Unchanged (works against the local server through the client API) |
| `test/` | Fakes against `SandboxHandle`/`AgentRunner`; new unit tests: Kiro stream parser (golden files from Phase 0), completion token + grace window, idle watchdog, session locate/rewrite, exec tail bound, podman argv/label construction, worktree dirty-preserve, connection local profile |
| `docs/runtime-notes.md` | Removed at cutover — the runtime is now first-party in `src/lib/runtime/*` |
| `docs/AGENT_CONTEXT.md`, `README.md`, `docs/*.md` | Updated alongside (Cloud→local dev server, Docker→Podman, Claude→Kiro; "four seams" → "four properties") |
| `.gitignore` | Add `.temporal/` |

---

## 10. What the migration fixes by design

Carried over from the prior revision (all still valid), plus the Podman-specific gains:

| Finding (removed `Findings.md` ledger) | Fix that falls out |
|---|---|
| 14 — queue name collides across restarts (pid 1 in containers) | `affinity.ts` uses a per-boot UUID |
| 15 — reaper's `kill(pid, 0)` liveness meaningless in containers | Label query (`sdlc.owner=<bootId>`) + boot-id liveness; **Podman's daemonless storage makes the label set the single source of truth** |
| 16 — ownership files non-atomic, under `logRoot` | Mechanism deleted; container state is in Podman, where it belongs |
| 30 — unbounded exec output in memory | `runtime/exec.ts` 64 KiB retained tail; full stream to disk |
| 20/21 — `GH_TOKEN` in clone URL, copied into `ApplicationFailure.message` | Credential-helper auth in `repo.ts`; `errors.ts` redacts `message` too |
| 27 — `git clone` without `--`, no scheme allow-list | `repo.ts` gains both |
| 29/28 — shell-string-only exec | argv-form exec; C3/C4 use it |

Not in scope (unchanged): approval-bound-to-artifact (1–2), drain (13), fan-out
cancellation (10–12), workflow versioning.

---

## 11. Easy-to-miss behaviours (risk register, updated)

1. **Long prompts must not ride in argv.** 128 KB single-argument cap. `renderPrompt`
   writes to a file; `invokeAgent` feeds it via stdin or in-container `cat` (§4.2 item 3).
2. **The completion grace window.** After `<promise>COMPLETE</promise>`, subprocesses
   (`gh`, git, MCP servers) can hold stdout open; force-complete after 60 s, resetting on
   any further line.
3. **Idle timeout resets on any output line**, parseable or not.
4. **Session resume is path-sensitive** — if Kiro's session store keys on cwd (to be
   established in Phase 0), the store must be rewritten when the worktree path changes, or
   resume is silently ignored.
5. **Cancellation must kill the in-container process**, not just the host-side
   `podman exec` client.
6. **Session id capture timing** — whatever Kiro's mechanism turns out to be (§4.2 item 2),
   the id must be heartbeated as soon as it exists so the next attempt can resume even if
   this one dies before returning. Ordering: capture → heartbeat → continue.
7. **`podman exec` output gets the same 64 KiB tail bound** (finding 30 applies verbatim).
8. **uid/gid alignment on the bind mount** — `provision.ts`/A5 *asserts* the match instead
   of assuming it. Rootless Podman shifts the arithmetic (container uid maps through the
   user namespace); A5's assertion is where a mismatch is caught, not a silent
   permission-denied at commit time.
9. **`safe.directory` and git identity stay in the image**, not per-run setup.
10. **`onLine` callback errors are swallowed** — a throwing heartbeat callback must not kill
    the stream reader.
11. **Commit collection diffs against the right base** — `detectBaseRef` moves with its
    comment intact.
12. **NEW — Podman machine path translation (Windows).** A `C:\...` worktree path passed to
    `podman --volume` either fails opaquely or mounts the wrong thing. `runtime/podman.ts`
    validates machine-side visibility at container creation (§3.2) and throws `CwdError`
    (non-retryable) with the remediation in the message.
13. **NEW — Kiro headless output may be buffered, not streamed** (§4.2 item 1). If so, a
    per-line heartbeat loop silently becomes a no-heartbeat loop and the activity dies at
    `heartbeatTimeout` looking "hung". `invokeAgent` must fall back to timed liveness
    heartbeats when no line has arrived, and Phase 0 must record which mode is real.
14. **NEW — `--no-interactive` may still write prompts/warnings to stdout.** The completion
    token scan and report extraction must be robust to non-agent lines in the stream
    (golden files, Phase 0).

---

## 12. Phased plan

Each phase ends green on: `npm run typecheck`, `npm run check:bundle`, `npm test`.
Phases 1+ additionally require the local dev server running (`temporal:dev`) and Podman
available (`podman info`, `podman machine inspect` clean).

| Phase | Work | Acceptance gate |
|---|---|---|
| **0. Environment + characterization** | (a) Bootstrap the local dev server: `temporal server start-dev --db-filename .temporal/temporal.db`; create the `sdlc` namespace and the four search attributes (§2.2–2.3); wire `connection.ts`'s local profile and prove `npm run check:connection` against `localhost:7233`. (b) Verify Podman: `podman machine` running, mount-visibility drill (bind-mount a worktree, write inside the container, read on the host). (c) Capture Kiro fixtures per §4.2 — real headless runs answering all five questions, committed under `test/fixtures/kiro/` with a short findings note. No production code changes beyond `connection.ts` | `check:connection` passes locally; mount drill passes; the five §4.2 questions have written answers |
| **1. Container + worktree runtime** | `runtime/podman.ts`, `worktree.ts`, `exec.ts`, `provision.ts`; activities A2–A5, D1–D3; registry/reaper/affinity changes. Sandcastle still provides the agent run behind `ActivityDeps` so the diff stays reviewable | `sandboxSmoke` end-to-end on Podman + local server: A2–A5 visible as four events in `temporal workflow show`; `npm test` green |
| **2. Agent runtime** | `runtime/agent.ts`, `agents/kiro.ts`; B1, B4; completion token + grace, idle watchdog, cancellation kills in-container process; `issueToPr` runs end-to-end with `runAgent` shimmed over B1/B4 | `drill:agent` passes with **zero** Sandcastle imports on the run path; `npm run audit` of a run < 4 KB payloads |
| **3. Sessions + output + publish decomposition** | `runtime/session.ts`; B2, B3, B5, B6, B7; C1–C4; `runAgent` deleted, `runIteration` is the pipeline API | `drill:resume` passes — run 2 recalls run 1's secret; `issueToPr` event history shows every §6 step on its own line |
| **4. Cutover + cleanups** | Remove `@ai-hero/sandcastle` and the `ActivityDeps` fallback; label-based reaper, boot-UUID affinity, `repo.ts` auth fixes, error-message redaction; search-attribute upserts (§7.4); docs sweep (AGENT_CONTEXT, README) | Full suite + both drills + a 7-day-gate workflow parked, server **restarted** (`--db-filename` persistence), gate released, run completes |
| **5. Verification refresh** | Re-run `npm run audit` on a real run; update README's proven-properties table only with measurements taken on the new runtime; re-assess the AWS deployment docs against Podman (deployment of the local-server topology is a separate decision) | No claim in the README cites the old implementation |

**Rollback posture:** phases 1–3 keep Sandcastle installed and selectable via
`ActivityDeps`. Phase 4 is the point of no return and lands only after its gate passes.

---

## 13. Logging and observability requirements (normative)

Every implementer-touching rule in one place:

1. **Every activity emits one structured start line and one end line** on the worker log:
   `[<activity>] workspaceId=<id> key=value …` / `[<activity>] ok|fail durationMs=<n>`.
   No content, only references (paths, shas, ids, sizes) — the logs are not exempt from
   invariant 3 by courtesy; they're just not in event history.
2. **Heartbeats carry `stage`** everywhere, plus the `AgentCheckpoint` in B4. Pending-activity
   inspection (`temporal workflow describe`) must always answer "what is it doing right now".
3. **Workflow `log.info/warn` at every stage transition** (these land in history as marker
   events and in worker output with workflow context), paired with the §7.4 search-attribute
   upsert.
4. **Retryable vs non-retryable is a decision, not a default** — every error class in §8.6
   appears in exactly one of the two sets in `errors.ts`, and any unclassified error logs a
   warning (existing behaviour, kept).
5. **The Web UI (<http://localhost:8233>) and `temporal workflow show` are the primary
   trace surface.** The §6 decomposition exists so that a failed run's event history reads
   like a checklist with exactly one unchecked box.
6. **`npm run audit -- <workflow-id>` runs after every pipeline change** that touches a
   payload path (unchanged rule, now against the local server).
7. **Full transcripts and exec output stay on disk** under `AGENT_LOG_ROOT`; payloads carry
   `logPath`. `assertPayloadSize` is applied to *every* new §6 result type, not just the
   old three.

---

## 14. What does not change

- The three invariants, and every guard that enforces them (`assertPayloadSize`, `tail`,
  `prose()`, `assertNoEmbeddedCredentials`, the audit script).
- Worker affinity (shared + pinned queues) and the recovery design around it.
- The approval gate, the test-gate-on-exit-code principle, the report-schema pattern.
- The two pipelines' *behaviour* — the proof of reuse must not be touched by the migration.
- The prompt files (modulo any Kiro-specific phrasing discovered in Phase 0), the demo's
  intent, and the finding-status record in `docs/code-review-2026-08.md` (the prior
  `Findings.md` ledger has been removed).

---

## 15. Open decisions

| # | Question | Recommendation |
|---|---|---|
| 1 | Parity scope: Kiro-on-Podman only, or also port a Claude adapter? | **Kiro-on-Podman only.** `AgentRunner`/`SandboxHandle` keep the seams; the Claude adapter is written when a caller exists. Porting unused providers is speculative work against a moving target |
| 2 | Worker location on this Windows machine: native with podman machine mounts, or inside WSL2? | **Inside WSL2** if the Phase 0 mount drill shows any friction; the drill decides with evidence (§3.2) |
| 3 | Container name prefix | `sdlc-agent-*`; reaper matches **labels**, never names |
| 4 | Env rename | `SANDCASTLE_IMAGE` → `AGENT_IMAGE`, one release of back-compat; `CONTAINER_BIN=podman` new |
| 5 | Interactive Kiro TUI | Drop — no TTY on a worker |
| 6 | Wire-compatible activity names | **No longer a constraint** — the §6 decomposition renames everything, and we target the local dev server with no parked production workflows to replay. Cloud redeployment later implies Worker Versioning as its own work item |
| 7 | Keep Temporal Cloud config path in `connection.ts`? | **Yes**, as an explicit profile — the enterprise path (Bedrock/Vertex-era concerns aside) will want it back |
| 8 | `invokeAgent` startToClose at 4h | Provisional. If Phase 2 fixtures show typical runs ≪ 1h, tighten to reduce blast radius of a wedged run |

---

## 16. Execution protocol for the implementing agent (Claude Code)

This document is the work order. Rules for the agent executing it:

1. **No subagents.** Do all work in the main loop, sequentially. Do not spawn Task/parallel
   agents for any part of this migration; the phases are ordered because later work depends
   on earlier evidence.
2. **Work phase by phase (§12), in order.** A phase is not done until its acceptance gate
   passes and `npm run typecheck && npm run check:bundle && npm test` are all green.
3. **Phase 0 is evidence, not code.** The five §4.2 questions must be answered from real
   Kiro runs and real Podman commands on this machine, with fixtures committed, before any
   runtime file is written. If a Phase 0 answer contradicts this document (e.g. Kiro streams
   nothing until exit), stop and surface the contradiction rather than coding around it
   silently.
4. **Read before write.** Before editing any file in §9, read it and its neighbours; mimic
   the existing conventions (load-bearing comments, error-boundary style, no emojis,
   reference-shaped payloads).
5. **One concern per commit**, in the order §9 lists them within each phase. Commit message
   says *why*, per the repo's git conventions.
6. **Invariants are gates, not guidelines.** After any change touching `lib/`: re-run
   `check:bundle` (invariant 2). After any change touching a payload path: run a real
   workflow on the local server and `npm run audit -- <id>` it (invariant 3).
7. **Do not weaken timeouts or retry tables to make a gate pass.** If a gate fails, the
   failure is information — fix the cause or escalate with evidence.
8. **Ask before Phase 4.** Cutover (dependency removal) is irreversible within the repo;
   confirm with the operator that phases 1–3 gates passed on the real path.
9. **Keep this document and `docs/AGENT_CONTEXT.md` truthful.** Any deviation discovered
   during implementation is edited into both files in the same commit as the code that
   deviates.
10. **Done means:** all §12 gates green, the full §6 inventory visible in a real run's
    `temporal workflow show` output, both drills passing, and no Sandcastle import anywhere
    outside `test/fixtures/` historical captures.
