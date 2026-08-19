# Phase 0 findings — environment and characterization

Evidence gathered on the development machine (Windows 11 Pro 26200) for
[`temporal-native-migration.md`](temporal-native-migration.md) §12 Phase 0.
Recorded per §16 rule 3: where a result contradicts the work order it is stated
here rather than coded around.

Date: 2026-08-18. Tool versions: temporal CLI 1.8.1 (server 1.31.2), podman 5.8.3,
node v24.18.0, git 2.54.0.windows.1.

---

## 0(a) Local Temporal dev server — PASS

| Step | Result |
|---|---|
| `temporal server start-dev --db-filename .temporal/temporal.db` | running; gRPC `localhost:7233`, Web UI `http://localhost:8233` |
| `sdlc` namespace at 720h retention | created; `describe` reports `WorkflowExecutionRetentionTtl 720h0m0s` |
| Search attributes `SdlcRepo`/`SdlcBranch`/`SdlcStage` (Keyword), `SdlcIssueNumber` (Int) | all four registered |
| `connection.ts` local profile | added; profile derived from a loopback `TEMPORAL_ADDRESS` |
| `npm run check:connection` | `profile : local`, both client and worker paths connect, retention 30 days |

Gate met. `npm run temporal:dev` and `npm run temporal:setup` (idempotent) were added
so the bootstrap is reproducible after a `.temporal/temporal.db` wipe.

---

## 0(b) Podman mount-visibility drill on Windows paths — file I/O passes, **git fails**

> Superseded as the target configuration by 0(b2), which passes. Kept because it is the
> evidence that decided §15 decision 2.

Podman 5.8.3 installed on the Windows host; `podman machine` initialized as a WSL2 VM
and started **rootless**. The VM auto-mounts the Windows drive at `/mnt/c`.

Drill: bind-mount a directory under the real `WORKTREE_ROOT`
(`…\Desktop\sdlc-harness-claude\worktrees\mountdrill` — a path with spaces, under
OneDrive), write on the host, read in the container, write in the container, read back
on the host.

### Result 1 — plain file I/O round-trips in both directions

Both the `C:\…` form and the machine-side `/mnt/c/…` form worked, host→container and
container→host.

### Result 2 — **`C:\…` paths do not need translating** (contradicts §3.2)

§3.2 states that paths passed to `podman run --volume` "must be machine-side paths, not
`C:\...` paths", and requires `runtime/podman.ts` to validate this and fail fast. Podman
5.8.3 translates Windows paths itself; both forms mounted the same directory correctly.

*Consequence:* the fail-fast validation in §3.2/§11 item 12 is not needed to make mounts
work. A cheap post-create assertion that the mount is non-empty is still worth keeping,
but it should not reject `C:\…` inputs.

### Result 3 — **git fails on the drvfs mount as a non-root user** (the blocking finding)

| Mount | Container user | `git init` + `git commit` |
|---|---|---|
| `/mnt/c/…` (drvfs, Windows path) | root (uid 0) | works |
| `/mnt/c/…` (drvfs, Windows path) | uid 1000 | **fails** |
| machine-native ext4 (`/home/user/…`) | uid 1000 | works |

The non-root failure:

```
error: chmod on /work/.gitconfig.lock failed: Operation not permitted
error: chmod on /work/gitprobe/.git/config.lock failed: Operation not permitted
fatal: could not set 'core.filemode' to 'false'
```

drvfs synthesizes permissions — the mount presents as `0:0` mode `0777` regardless of
the real owner — and does not support `chmod` from a non-root uid. git requires it.

This is decisive because it strikes two invariants at once:

- **Invariant 1** ("git is the durable store") depends on the agent committing inside
  the container. On a Windows-path worktree it cannot, unless the container runs as root.
- **§3.1's rootless-first rationale** and the image's `agent` user (§11 item 8) are the
  reason to prefer Podman at all. Running the agent as root to dodge the chmod failure
  would discard the isolation gain the migration is being made for.

### Result 4 — uid/gid alignment is unassertable on drvfs

§11 item 8 and activity A5 (`verifyWorkspace`) assert that the container uid/gid matches
the bind-mount owner. On drvfs that assertion is vacuous: every file reports `0:0 0777`
whatever the host owner is. A5's check is meaningful only on a machine-native filesystem
— another reason the worktree must not live on `/mnt/c`.

### Conclusion — §15 decision 2 resolves to **inside WSL2**

§15 decision 2 said: "**Inside WSL2** if the Phase 0 mount drill shows any friction; the
drill decides with evidence." The drill showed friction that cannot be configured away
on the Windows side. `WORKTREE_ROOT` (and the worker that owns it) must live on a
machine-native Linux filesystem, not under `/mnt/c`.

Acted on: a general-purpose WSL2 distro was stood up (0b1) and the drill was **re-run
green** in that target configuration (0b2).

### Drill artifact left on disk

`worktrees/mountdrill/` (gitignored) still holds the drill files; removal was declined
during the session and is safe to delete by hand.

---

## 0(b1) WSL2 environment — built

Acting on the 0(b) conclusion, `Ubuntu-24.04` was installed as a WSL2 distro
(`wsl --install -d Ubuntu-24.04 --no-launch`) and provisioned:

| Component | Version |
|---|---|
| Ubuntu | 24.04.4 LTS, kernel 6.18.33.2-microsoft-standard-WSL2 |
| podman | 4.9.3 (distro package) |
| git | 2.43.0 |
| node / npm | v22.23.2 / 10.9.8 (NodeSource) — matches `.nvmrc` |
| user | `sdlc`, uid/gid 1000, passwordless sudo, set as WSL default |

Note the podman version split: 5.8.3 on the Windows host, 4.9.3 inside Ubuntu. The
runtime wrapper must not assume 5.x-only flags, or must pin the binary it targets.

---

## 0(b2) Mount drill re-run on ext4 — PASS, and it fixes the `--user` flag

Same drill, target configuration: worktree at `/home/sdlc/worktrees/mountdrill` on the
Ubuntu ext4 filesystem, rootless podman 4.9.3, image `docker.io/alpine/git`.

Rootless prerequisites were already in place: `/etc/subuid` and `/etc/subgid` both carry
`sdlc:100000:65536`, cgroups v2, `podman info` reports `Rootless=true`. (One benign
warning: `"/" is not a shared mount`.)

| Variant | `git init` + commit | Container identity |
|---|---|---|
| A. default | **COMMIT_OK** | `uid=0(root)` — maps to host uid 1000 under rootless |
| B. `--user 1000:1000` | **fails** — `Permission denied` on every `.git/` path | container uid 1000 maps to subuid **100999**, which does not own the mount |
| C. `--userns=keep-id` | **COMMIT_OK** | `uid=1000(sdlc)` — the host user, correctly |

Round-trip confirmed: host-written file read in the container, container-written file
read back on the host, and the host view shows real ownership and modes
(`-rw-r--r-- 1 1000 1000`) instead of drvfs's synthetic `0:0 0777`. Result 4's complaint
is resolved — A5's uid/gid assertion is meaningful again on this filesystem.

**Design requirement for §3.3 that the work order does not state.** §3.3 specifies
`--user` for uid/gid alignment but says nothing about `--userns`. Variant B shows that
`--user` *alone* is not merely suboptimal under rootless podman — it makes the bind mount
unwritable, which would fail every commit and therefore every run. `runtime/podman.ts`
must pair `--user` with **`--userns=keep-id`**, or omit `--user` and rely on the rootless
root-maps-to-invoking-user default. This is precisely the "rootless Podman shifts the
arithmetic" case §11 item 8 anticipated, now demonstrated rather than assumed.

Drill artifacts remain at `/home/sdlc/worktrees/mountdrill` inside the distro.

---

## 0(c) Kiro CLI characterization — PARTLY ANSWERED

### The CLI installs on Linux, not Windows

§4.1's "native Windows support since CLI 2.0" is **false for the CLI's own installer**.
`https://cli.kiro.dev/install` (fetched and read, 588 lines) accepts only Darwin and
Linux:

```sh
case "$(uname -s)" in
    Darwin) os="darwin" ;;
    Linux)  os="linux" ;;
    *) error "Unsupported operating system: $(uname -s)" ;;
esac
```

Published artifacts are `…-linux.zip`, `…-linux-musl.zip` and a macOS bundle. winget's
`Amazon.Kiro` is the IDE, not the CLI. Inside Ubuntu the installer succeeded
(`bash install.sh --force`), producing **kiro-cli 2.18.1** at `~/.local/bin/` as three
binaries: `kiro-cli` (114 MB), `kiro-cli-chat` (703 MB), `kiro-cli-term` (87 MB).

This is the second independent reason the dev loop belongs in WSL2.

### §4.1's flag table — verified against `kiro-cli chat --help`

| §4.1 flag | Real CLI 2.18.1 | Note |
|---|---|---|
| `--no-interactive` | confirmed | "run without expecting user input" |
| `--trust-all-tools` | confirmed | also `-a` |
| `--resume-id <SESSION_ID>` | confirmed | |
| `--list-sessions` | confirmed | also `-l` |
| `--require-mcp-startup` | confirmed | help text states **exit code 3** verbatim, as §4.1 predicted |
| `--agent <name>` | confirmed | |
| `--effort <level>` | confirmed | low, medium, high, xhigh, max |
| `--trust-tools=<names>` | confirmed | but the tool names are `fs_read,fs_write`, not §4.1's `read,grep` |

### Undocumented-in-§4.1 surface that matters

- **`-f/--format plain\|json\|json-pretty`** for `--list-sessions`. Machine-readable
  session discovery — this is what `findKiroSessionOnHost` (§8.3, activity B2) should
  use instead of diffing human output.
- **`--list-sessions` lists sessions "for the current directory".** Sessions are keyed
  by cwd, so **§11 item 4's path-sensitivity risk is real, not hypothetical**: moving a
  worktree invalidates resume unless the store is rewritten.
- **Two session stores** — `--session-source <v1|v2>`, plus `--delete-session`. Capture
  and restore (§8.3) must know which store it is handling.
- `--model <MODEL>` — where `AGENT_MODEL` maps.
- `--agent-engine <v1|v2|v3>`, `--v3`, `--mode <default|spec>` — engine selection.
- **`--cloud`** runs the session "in a cloud sandbox". This directly contradicts the
  project's isolation model (the agent must run in *our* container on *our* worktree) and
  must be explicitly never set.
- State directory is `~/.kiro`.

### The blocking finding: auth is SSO device-code, and failure is a hang

§4.1 assumes `KIRO_API_KEY` env-var auth. In practice an unauthenticated
`kiro-cli chat --list-sessions` — a read-only command — **starts an interactive AWS SSO
device-code login and blocks indefinitely**:

```
Confirm the following code in the browser
Code: RNDC-KCJT
Open this URL: https://view.awsapps.com/start/#/device?user_code=RNDC-KCJT
▰▰▰▱▱▱▱ Logging in...
```

It did not exit, did not detect the absent TTY, and had to be killed. **This is the worst
possible failure shape for an activity:** a missing credential would not raise
`AuthError`, it would consume `invokeAgent`'s 4h `startToCloseTimeout` while heartbeating
nothing, presenting as a wedged run. Two requirements fall out:

1. `runtime/agents/kiro.ts` must **pre-flight credentials** and fail fast, non-retryably,
   before spawning the agent — never rely on the CLI to reject an unauthenticated run.
2. The idle watchdog (§11 item 3) must cover the *pre-first-line* window, not just gaps
   between lines. The hang above produced continuous spinner output on stdout, so a naive
   "any output resets the timer" watchdog would treat this hang as healthy activity —
   a heartbeat must require *meaningful* lines, not bytes.

### Still unanswered (need an authenticated run)

§4.2 items 1 (stream vs buffered), 4 (completion-token behaviour) and 5 (usage
accounting) cannot be answered without a `KIRO_API_KEY`-tier subscription or an SSO
login. `test/fixtures/kiro/` remains empty; no real headless transcript has been captured.

---

## Dummy Kiro CLI (development stand-in — NOT evidence)

`scripts/dummy-kiro.mjs` emulates the headless surface so `runtime/agents/kiro.ts` can be
built and tested before real fixtures exist. It is explicitly **not** characterization
evidence and must never be committed under `test/fixtures/kiro/` as if it were.

Where §4.2 asks an open question the stub refuses to pick an answer and simulates **both**
branches, so the runtime is forced to handle either:

| Env var | Simulates |
|---|---|
| `DUMMY_KIRO_MODE=stream\|buffer` | §4.2 item 1 / §11 item 13 — per-line output vs nothing until exit |
| `DUMMY_KIRO_SILENT_MS` | dead air before first output — idle-watchdog and the hang shape above |
| `DUMMY_KIRO_COMPLETE`, `DUMMY_KIRO_REPORT`, `DUMMY_KIRO_TAG` | completion token and tagged-report extraction |
| `DUMMY_KIRO_NOISE` | §11 item 14 — non-agent chatter interleaved in stdout |
| `DUMMY_KIRO_FAIL=mcp` | `--require-mcp-startup` exit 3 |
| `DUMMY_KIRO_EXIT`, `DUMMY_KIRO_TOUCH` | arbitrary exit codes; a real file change to commit |

Verified working: `--version`; streamed and buffered runs; prompt via argv **and** via
stdin; `--resume-id` accumulating a second turn into an existing session
(`turns=2 | fix the failing test -> second turn`); `--list-sessions`; MCP failure exiting 3.

---

## Phase 1 — found by running it (not predicted by the work order)

Three defects that only a real run surfaced. All three are fixed; each is
recorded because the reasoning that missed them is reusable.

### P1-a. `podman exec` rejects the `--` separator

§3.3 and findings 28/29 push argv-form exec, and the natural way to write it is
`podman exec <id> -- <argv>`. `docker exec` tolerates that; **podman 4.9.3 does
not** — it forwards `--` to the OCI runtime as the executable:

```
Error: crun: executable file `--` not found in $PATH
```

Podman stops parsing its own flags at the container argument, so the separator is
both unnecessary and fatal. Symptom was A5 failing with "git is not available
inside the workspace container" — the exec never ran at all.

### P1-b. A bind-mounted worktree is not a usable git repository

The blocking one. A linked worktree's `.git` is a **file**:

```
gitdir: /home/sdlc/demo-repo/.git/worktrees/probe
```

— an absolute HOST path. Mount only the worktree and every git command inside
the container fails with `fatal: not a git repository`, while `git --version`
succeeds. The fix is to mount the parent clone's `.git` at the **same absolute
path** inside the container (git resolves the pointer verbatim, so a tidier
mount point does not work), read-write because commits write objects into
`.git/objects` and refs under `.git/worktrees/<id>`.

This is not cosmetic: without it the agent can edit files but cannot commit,
which is exactly the state invariant 1 forbids. Sandcastle did this silently,
and §8.4's parity inventory does not mention it — the clearest example so far of
"what Sandcastle silently does for us must not be silently lost" (§1).

Verified end-to-end: a commit made inside the container is visible on the host
branch.

`verifyWorkspace` (A5) now resolves `HEAD` rather than only checking that git
exists, so this class of failure is caught at the ready-marker instead of
half-way through a run.

### P1-c. Provisioning failures leak the container

`withWorkspace` provisions BEFORE entering the `try/finally` that owns teardown
(§7.1's sequence, followed literally). So a failure in A4 or A5 skips D1-D3
entirely and leaves the container running — observed after the P1-a failure.

Bounded rather than unbounded: the next worker's label-based reaper collects it
(that is the mechanism working as designed). Still, teardown should cover a
partially-provisioned workspace. **Not fixed in this phase** — the fix changes
`withWorkspace`'s structure, which §7.1 specifies, so it wants a decision rather
than a quiet edit.

---

## Phase 2 — deviations

### P2-a. Risk register item 3 is wrong for the failure Phase 0 measured

Item 3 says the idle watchdog resets on "ANY output line, parseable or not". That
is right for the case it was written for — a process that is talking is alive
even when nothing it says is understood.

It is wrong for the auth hang. An unauthenticated Kiro CLI does not fail; it
opens an SSO login and emits a spinner indefinitely. Under item 3 as written that
hang resets the timer forever and `invokeAgent` burns its full four-hour ceiling
while looking healthy.

**Amended, with the operator's agreement:** a line resets the watchdog only if it
still has content once spinner glyphs and ANSI sequences are stripped, AND it is
not a verbatim repeat of the previous line. Both refinements are conservative —
real work produces varied output. Implemented in `runtime/exec.ts`
(`strippedContent`), overridable per call via `isProgress`.

Paired with a **credential pre-flight** in `runtime/agents/kiro.ts`: a bounded
`--list-sessions` probe that fails fast and non-retryably. A read-only command
that does not answer in 30s is the signal, and it needs no knowledge of where
credentials live — which matters, because that is exactly what differs between an
API key and a cached SSO session.

### P2-b. `issueToPr` temporarily produces no typed report

`runIteration` composes B1 and B4 only. Report extraction is B6, which lands in
phase 3, so nothing parses the agent's tagged block and `status.report` /
`IssueToPrResult.reports` stay empty. The PR body already handles this ("The
agent produced no structured report"), and `test/workflow.test.ts` asserts the
absence explicitly rather than quietly dropping the assertion. **Restore with B6.**

This is a real functional regression for the window between phases 2 and 3, not
a test relaxation.

### P2-c. Phase 2 was built and gated against a stand-in, not Kiro

`test/fixtures/kiro/` still does not exist and §4.2 items 1, 4 and 5 remain
unanswered, so `runtime/agents/kiro.ts` assumes as little as possible about the
output: it never requires a structured format, works whether output streams or
arrives all at once, and tolerates non-agent chatter. Its flag construction IS
evidence-based — every flag was verified against a real `kiro-cli chat --help`
(CLI 2.18.1). Its **stream handling is not**. The gates were run against
`scripts/dummy-kiro.mjs`, which exercises both branches of every open question.

What this does not prove: that Kiro emits the completion token verbatim, what its
session id looks like in real output, or whether usage data exists at all.

---

## Phase 3 — found by running it

### P3-a. `--userns=keep-id` leaves `HOME` empty in the container

The fix that made the bind mount writable (0b2) breaks something else. keep-id
injects a passwd entry for the HOST uid, and that displaces the image's
`ENV HOME`. Measured: `podman exec <id> printenv HOME` returns **empty**, and
`podman run --env HOME=...` does **not** survive into `podman exec` either — the
exec re-derives its environment.

Consequence: anything writing to `~` fails. Kiro's session store is `~/.kiro`,
so resume would have broken with no visible cause — the agent runs fine, the
store is silently never written, and every later run starts cold.

Fixed by setting `HOME` explicitly at BOTH container creation and every exec
(`CONTAINER_HOME` in `runtime/podman.ts`). Nothing may rely on the image's
default.

### P3-b. "find session on host" means the HOST, not the container

First implementation of B2 asked the container whether it knew the session. A
freshly-provisioned container never does — that is precisely what B3 is for — so
B2 always answered `none` and every run silently degraded to a fresh
conversation. The drill caught it: `B2 source : none` with a capture sitting on
disk.

What decides whether resume is possible is whether an earlier run's B5 left a
capture on THIS worker. `findSessionOnHost` now checks the host path. Worth
noting because the failure is invisible without a decisive drill — the run
succeeds, the report is fine, only continuity is quietly gone.

### What the phase 3 gate does and does not prove

`drill:resume` passes: run 2 recalled a number told only to run 1, across two
separate containers, with the store captured (B5), resolved (B2) and restored
(B3) in between. That proves the capture/restore **plumbing** and the store
contract in `runtime/session.ts` hold together.

It does not prove Kiro's real store looks like that contract. §4.2 item 2 is
still unanswered and `test/fixtures/kiro/` is still empty. The contract is
confined to `SESSION_DIR` and `rewriteStoredCwd`, so replacing it is a one-file
change.

Two §6 steps did not fire in the gate run, both because their conditions were
not met rather than because they are missing: **B3** (attempt 1 has no prior
session, so B2 correctly returned `none`) and **C4** (the drill remote is a bare
repo, not GitHub, so C2 correctly skipped the PR). B3 is proven by
`drill:resume`; C4 remains unexercised until a real GitHub remote is available.

---

## Phase 4 — found by the cutover gate

### P4-a. Recovery collided with the orphan it was recovering from

The park-restart-release gate exposed this. Sequence, from event history:

```
SIGNAL approve
detectPublishBase   -> TIMEOUT (schedule-to-start)
stopContainer       -> TIMEOUT
removeWorktree      -> TIMEOUT
unregisterWorkspace -> TIMEOUT
prepareRepo + createWorktree -> ACTIVITY_TASK_FAILED -> WORKFLOW FAILED
```

The restarted worker has a new bootId, so the old pinned queue has no poller and
every pinned activity times out at 60s — the dead-worker detector working
correctly. `isSandboxLost()` then triggers recovery, which re-provisions the SAME
branch. But the dead worker's worktree is still on disk holding that branch,
because its teardown was addressed to the queue that no longer answers. git:

```
fatal: 'agent/issue-4-park-p4' is already used by worktree at '/…/<old-id>'
```

`WorktreeError` is retryable, so it burned three attempts and failed the run. **A
recoverable worker loss became an unrecoverable workflow** — the exact property
the design exists to provide.

Fixed by ADOPTING the existing worktree (A3 / `runtime/worktree.ts`). Adoption
rather than prune-and-recreate because the orphan may hold uncommitted work, the
same work D2's preserve rule protects; the commits are on the branch either way.
The A3 result carries `adopted`, so inheriting another worker's directory is
visible in history rather than silent.

Verified: the re-run completed, with the worker logging
`[createWorktree] adopted the existing worktree at … for agent/issue-5-park-p5`.

### P4-b. The label-based reaper had never reaped anything

Found while diagnosing P4-a, and the more serious of the two. `podman ps
--format '{{.Labels}}'` renders a Go **map** — `map[sdlc.owner:abc
sdlc.branch:x]`, colon-separated — and the parser written in phase 1 split on
`,` and `=`. It matched nothing, on every container, always.

So the reaper listed containers, found an owner label on none of them, removed
zero, and logged nothing. **Findings 15/16 have only appeared fixed since phase
1.** The `--filter` was always correct (it is evaluated server-side); only the
parsing was wrong, which is why the mechanism looked healthy.

`{{.Label "k"}}` is not available on podman 4.9.3, so `--format json` is used
instead. Verified live: the next worker start logged
`[reaper] removed orphaned container 2ffadeeaffc5 (owner 11b…)`, collecting the
orphan it had been ignoring. The regression test asserts the Go-map form parses
to nothing, so the old bug cannot return quietly.

**Worth generalising:** both defects were invisible to every test and to normal
operation. One made recovery fail only when an orphan existed; the other made a
cleanup mechanism silently do nothing. Neither would have been found without
running the full park-restart-release cycle against real Podman.

---

## Phase 5 — found by re-measuring

The verification refresh was supposed to be documentation work. Re-measuring the
recovery claim instead of restating it found a defect and contradicted a headline
number.

### P5-a. Cancelling one exec kills the whole container (OPEN)

`runtime/podman.ts` implements §11 item 5 — "cancellation must kill the in-container
process, not just the host-side `podman exec` client" — by calling
`podman kill --signal SIGKILL <container>`. That kills the CONTAINER, not the process.

The consequence is not theoretical. Any exec that produces no output for longer than
`heartbeatTimeout` (2 min) is cancelled by Temporal, which tears down the workspace's
container, and every later activity in the run fails with:

```
can only create exec sessions on running containers: container state improper
```

Reproduced with `testCommand: "sleep 150 && npm test"`, but a real quiet build step — a
long compile that prints nothing — behaves identically. The workflow ran its whole
recovery correctly and then died on this.

Not fixed: phase 5 is scoped to no new production code. The fix is to kill the exec'd
process inside the container (`podman exec <id> kill <pid>`, or run the command under a
wrapper whose pid is known) rather than the container itself.

### P5-b. Recovery is ~6m12s, not ~3m45s

The old README claimed "host terminated mid-agent-run → the PR still lands, ~3m45s
recovery", measured on AWS + Docker + Claude Code + Temporal Cloud. Re-measured here
(worker SIGKILLed mid-run, replacement started 11s later):

```
06:30:51  worker killed
06:33:57  in-flight activity declared lost   (~3m06s — heartbeat detection dominates)
06:33:57  stopContainer        -> TIMEOUT 06:34:58
06:34:58  removeWorktree       -> TIMEOUT 06:36:00
06:36:00  unregisterWorkspace  -> TIMEOUT 06:37:03
06:37:03  recovery begins: createWorktree (adopting the orphan) + startContainer
```

~6m12s to re-provision. The extra ~3m over the old number is a **direct cost of the §6.4
teardown split**: each of D1/D2/D3 is separately addressed to the dead worker's pinned
queue, so each independently waits out its own 60s `scheduleToStartTimeout`. The old
single `teardownWorkspace` paid that once.

Worth stating plainly because the decomposition was justified on observability grounds
and this is its price. Bounding it would mean skipping teardown when the workspace is
already known lost, rather than discovering it three times.

The full claim — "the PR still lands" — does NOT hold on this runtime today, because of
P5-a. It is removed from the README rather than restated with a worse number.

---

## Summary of deviations to fold into the work order

1. §3.2 / §11 item 12 — `C:\…` volume paths work; the fail-fast path-translation
   validation is unnecessary as specified.
2. §3.2 — the real Windows blocker is not path visibility but **drvfs `chmod`**, which
   breaks git for any non-root container user.
3. §4.1 — "native Windows support since CLI 2.0" is not true of the CLI's own installer;
   Kiro CLI is Linux/macOS only.
4. §15 decision 2 — now decided by evidence: **WSL2**.
5. §4.1 — auth is **AWS SSO device-code**, not a `KIRO_API_KEY` env var, and an
   unauthenticated run **hangs on an interactive prompt** instead of failing. Add a
   non-retryable credential pre-flight to `runtime/agents/kiro.ts`, and require the idle
   watchdog to key on meaningful lines rather than raw bytes (a spinner is not progress).
6. §11 item 4 — confirmed real, not hypothetical: `--list-sessions` is scoped to the
   current directory, so the session store is cwd-keyed.
7. §8.3 — there are **two** session stores (`--session-source v1|v2`); capture/restore
   must say which. `--list-sessions --format json` is the supported discovery path.
8. §4.1 — `--trust-tools` names are `fs_read,fs_write`-style, not `read,grep`.
9. New — `--cloud` runs the session in Kiro's own cloud sandbox, which would move
   execution off our worktree entirely. It must never be set.
10. New — podman is 5.8.3 on the Windows host but 4.9.3 inside Ubuntu; do not assume
    5.x-only flags.
11. New, and load-bearing — §3.3's `--user` must be paired with **`--userns=keep-id`**
    under rootless podman. Without it the bind mount is unwritable and every commit fails
    (0b2 variant B).
12. §3.3 / findings 28-29 — argv-form exec must NOT use a `--` separator on podman (P1-a).
13. §3.3 / §8.4 — the container needs the parent clone's `.git` mounted at its own
    absolute path, or the worktree is not a git repository inside the container (P1-b).
    §8.4's parity inventory should name this explicitly.
14. §7.1 — the provisioning chain sits outside `withWorkspace`'s teardown scope, so an
    A4/A5 failure leaks the container until the reaper runs (P1-c, open).
15. §11 item 3 — "any output line" cannot detect the auth hang, which emits output
    continuously. Amended to meaningful lines plus a credential pre-flight (P2-a).
16. §6.2 — `runIteration` is B1+B4 until phase 3, so `issueToPr` produces no typed
    report in the meantime (P2-b). RESOLVED in phase 3 by B6.
17. §3.3 — `--userns=keep-id` leaves HOME empty, at creation AND at exec. Set it
    explicitly or every write to `~` fails, including Kiro's session store (P3-a).
18. §6.2 / §8.3 — B2's "find session on host" must check the WORKER's captured store,
    not the container's; asking the container always answers no (P3-b).
19. §7.1 — recovery must ADOPT an existing worktree for the branch; a dead worker's
    orphan otherwise makes `git worktree add` refuse and fails the run (P4-a).
20. §3.3 — container labels must be read via `--format json`; the `{{.Labels}}` Go-map
    form is unparseable as `k=v` and made the reaper inert (P4-b).
21. §11 item 5 — cancellation must kill the in-container PROCESS. Killing the container
    means one cancelled exec destroys the workspace (P5-a, OPEN).
22. §6.4 — the three-way teardown split costs ~3m of extra recovery latency after worker
    loss, because each step waits out its own scheduleToStartTimeout (P5-b).
