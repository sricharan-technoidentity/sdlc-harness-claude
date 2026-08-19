> **SCOPE NOTE (phase 5 verification refresh).** Everything below was measured on the
> PRE-MIGRATION stack: `@ai-hero/sandcastle` + Docker + Claude Code CLI + Temporal Cloud.
> None of it has been re-verified against the current runtime (rootless Podman + Kiro CLI
> + local dev server), and this document has deliberately NOT been rewritten to imply
> otherwise.
>
> Deploying the local-server topology — or a Podman fleet — is a separate decision and is
> explicitly out of scope for phase 5. Two things that would have to be settled first:
> rootless Podman inside a containerised worker (nested user namespaces), and where
> orchestration state lives once Temporal Cloud is no longer the default.
>
> Re-measured properties, and the ones that no longer hold, are in
> [`phase0-findings.md`](phase0-findings.md) and the README's proven-properties table.

---

# AWS verification: does this still work off the laptop?

The POC ran workers on a MacBook. Production runs them on someone else's Linux box, behind an egress
policy, with credentials from a broker, and with instances that vanish without warning. This
document is the record of moving the workers to EC2 and re-running the drills there.

**Scope.** Two workers, one account, one region. Not an autoscaling group, not Terraform — those
prove deployability, not runtime behaviour, and the runtime behaviour is what was unverified.

---

## What this can and cannot prove

Being honest about this up front, because a green run here is easy to over-read.

**Genuinely unprovable on a laptop:**

| Question | Why localhost cannot answer it |
|---|---|
| Does `publishBranch` work from a *deployed* worker? | The GitHub path has run from a laptop, with the token in `.env` and no egress control. From EC2 the token comes from Secrets Manager and `gh` must reach github.com through a security group. |
| Does the fleet survive an enterprise egress policy? | Needs 443 **and** 7233 outbound. `*.tmprl.cloud` cannot be expressed in a security group. |
| Does the agent image build correctly on Linux? | `docker/Dockerfile.agent` has fallback logic for macOS gid 20 colliding with Debian `dialout`. On AL2023 `ec2-user` is 1000:1000 — the other branch. |
| Does recovery work when the disk dies with the host? | `kill -9` leaves the worktree on disk, so the re-clone is skipped. Terminating an instance takes EBS with it. |
| Does affinity hold across *hosts*, not just processes? | One machine yields one hostname; `sandbox-<host>-<pid>` collisions are untestable with a single host. |

**Not proven by anything here** — these remain open regardless of where the worker runs, and are the
same three `docs/deployment.md` lists as must-fix:

- Concurrency is unbounded (`maxConcurrentActivityTaskExecutions` unset, so Temporal's default 100).
- No workflow versioning, and the 7-day approval gate guarantees a deploy lands mid-execution.
- The workflow bundle is built by webpack at every worker boot instead of at CI time.

A successful drill says "the design survives real infrastructure." It does not say "ready for
production."

---

## Layout

```
deploy/aws/
  build-image.sh      agent image -> ECR, tagged by Dockerfile hash, amd64
  provision.sh        secrets -> Secrets Manager, code -> S3, IAM, SG, N x EC2
  user-data.sh        docker + node 22 + npm ci + ECR pull + systemd unit
  sdlc-worker.service TimeoutStopSec is the drain window
  iam-policy.json     one secret, one bucket prefix, one ECR repo, nothing else
  teardown.sh         removes all of it (keeps the ECR repo unless DELETE_ECR=1)
```

Order matters: `build-image.sh` must run before `provision.sh`, which resolves the digest and
refuses to launch workers that would have no image to pull.

### Two deliberate security choices

**No inbound rules at all.** Temporal workers long-poll — the worker always initiates the
connection, so nothing ever needs to reach one. Shell access is SSM Session Manager, which also
dials out. There is no bastion, no key pair, and no port 22.

**`HttpPutResponseHopLimit=1`.** The agent runs untrusted model output inside a container on the
instance. A hop limit of 1 stops that container reaching IMDS, so a compromised agent cannot mint
instance-role credentials and read the secret it was deliberately not given.

### Where secrets live now

`.env` on a laptop becomes a Secrets Manager secret read by the instance role at boot and written to
`/etc/sdlc-harness.env` mode 0400. systemd reads it as root before dropping to `ec2-user`, so the
uid the agent shares never has read access to the file.

The boundary that already held still holds: the three secrets reach the sandbox container through
`docker({ env })` and are never returned from an activity, so they never enter event history.
Invariant 3 is unchanged by the move.

---

## Running it

```bash
aws sso login --profile temporal-sumo-eval        # tokens expire daily

WORKERS=2 ./deploy/aws/provision.sh               # ~6 min to a polling worker
```

Bootstrap continues after `instance-status-ok` returns — `npm ci` and the agent image build take
another few minutes. Watch it:

```bash
aws ssm start-session --profile temporal-sumo-eval --region us-east-1 --target <id> \
  --document-name AWS-StartInteractiveCommand \
  --parameters 'command=["tail -f /var/log/sdlc-bootstrap.log"]'
```

### Gate 1 — both workers register

Two distinct pinned queues must appear, one per host:

```
sandbox-ip-10-0-1-14-1234
sandbox-ip-10-0-2-91-1198
```

If both show the same hostname, affinity is broken and every drill below is meaningless.

### Gate 2 — issue to PR against a real remote

The fixture is `heinz-evil-inc/sdlc-personal` (private): a `splitAmount()` that drops remainder
cents, with issue #1 describing it.

```bash
npm run start -- --issue 1 \
  --repo https://github.com/heinz-evil-inc/sdlc-personal \
  --title "splitAmount() drops remainder cents"
npm run approve -- --workflow-id <id> --status
npm run approve -- --workflow-id <id>
```

This path already works from a laptop — PRs #2–#4 came from earlier local runs. What is being tested
here is the deployed variant of it: the clone is cold, `GH_TOKEN` arrives from Secrets Manager via
`/etc/sdlc-harness.env` rather than a developer's `.env`, and `gh` must egress through a security
group with only 443 open. A failure here is far more likely to be credential plumbing or egress than
workflow logic.

Note the branch names are workflow-scoped (`agent/issue-1-<workflowId>`), so a new run cannot collide
with the three branches already on the remote.

### Gate 3 — the termination drill

Start a run, wait for `stage=implementing`, identify the worker holding the sandbox from the pinned
queue name, then **hard-terminate that instance** — not a graceful stop, which would exercise drain
instead:

```bash
aws ec2 terminate-instances --profile temporal-sumo-eval --instance-ids <holder>
```

Expected sequence:

1. Activities addressed to the dead worker's pinned queue go unrouted.
2. After 60s `scheduleToStartTimeout`, `TimeoutFailure` surfaces as the sandbox-lost path.
3. The workflow re-provisions on the **surviving** worker, from `agent/<workflowId>`.
4. That worker has never seen the repo, so it performs a genuine cold clone — the step the laptop
   drill skipped because the worktree was still on disk.
5. The run completes. The result reports the surviving worker's `taskQueue`.

**Expected to degrade, not to work:** the agent's conversation does not resume. Session JSONL is
host-local, so the retry starts a fresh conversation. Commits already on the branch survive; the
reasoning that produced them does not. This is the documented cross-host limitation, and the drill's
job is to confirm it degrades cleanly rather than hanging.

### Gate 4 — drain on graceful stop

The complement to gate 3. `systemctl stop sdlc-worker` mid-run should let the in-flight activity
finish rather than killing it, bounded by the policy in `drainPolicy()`.

**This gate fails and the work is deferred — see F4.** The pass condition is worth stating anyway,
because it is what makes the test meaningful: measure how long `systemctl stop` *blocks*. A drain
that works takes as long as the agent needs; a drain that does not returns in about a second while
logging that it is draining. Never accept the log line as evidence.

---

## Findings

### F1 — the agent image could not build behind a 443-only egress policy

**Symptom.** Bootstrap died on both instances at `docker build`, step 2:

```
Ign:1 http://deb.debian.org/debian bookworm InRelease
ERROR: failed to solve: process "/bin/sh -c apt-get update && apt-get install …"
       did not complete successfully: exit code: 100
```

**Cause.** The worker security group permits egress on 443, 7233 and 53 only.
`node:22-bookworm-slim` ships apt sources as plain `http://`, i.e. port 80. Confirmed from the
instance rather than inferred:

| | |
|---|---|
| `curl http://deb.debian.org/debian/` | connection timed out after 6s |
| `curl https://deb.debian.org/debian/` | 200 |
| DNS | resolves |

The base image itself pulled fine, because registries are 443. Only the in-image `apt-get` reached
for port 80.

**The obvious fix does not work.** Rewriting the sources to `https://` fails differently — every
package becomes "unable to locate":

```
un  ca-certificates <none>  <none>          # not installed
ls: /etc/ssl/certs/ca-certificates.crt: No such file or directory
```

`node:22-bookworm-slim` ships no CA bundle, so apt cannot verify an https mirror, and apt is the
tool you would use to install the certificates. npm works over https in that image only because
Node carries its own CA store independent of the system one — which is why the gap is easy to miss.

**Fix applied — the image left the instance.** Rather than opening port 80, the agent image is now
built once by `deploy/aws/build-image.sh` and pushed to ECR; workers `docker pull` it by digest over
443. No worker runs `apt` at all, so port 80 stays shut.

Three things fell out of that change, all of which `docs/deployment.md` already wanted for unrelated
reasons:

- **The image is pinned by digest.** `sdlc-agent:latest` could resolve differently on two workers;
  `sdlc-agent@sha256:…` cannot.
- **The tag is the sha256 of `Dockerfile.agent`.** An unchanged recipe resolves to an image already
  in ECR and skips the build; an edited one produces a new tag rather than mutating an old one. The
  repository is created with `IMMUTABLE` tags, so an accidental overwrite is refused by the registry
  rather than by convention.
- **`--platform linux/amd64` is mandatory.** Workers are x86_64 and a developer Mac is arm64. A
  plain `docker build` would push an arm64 image that the fleet cannot execute, and the failure
  would first appear as an exec format error at the first agent run — far from its cause.

The trade-off is that the image now bakes `AGENT_UID`/`AGENT_GID` at build time (1000:1000, matching
`ec2-user`). `user-data.sh` asserts that rather than letting a mismatch surface later as
agent-written files the host cannot commit. Developers on macOS (commonly 501:20) still build
locally with `npm run image:build`.

**Why it matters beyond this repo.** This failure is structurally invisible on a developer machine,
where outbound 80 is always open — and the error text points at a Debian mirror, not at a firewall.
Any regulated environment restricting egress will hit it. It is a concrete instance of the general
risk `docs/deployment.md` flags under "container egress policy," and the first thing this whole
exercise found.

### F2 — the repo cache could not refresh a private repo

**Symptom.** The second workflow against the same repo on the same worker failed in
`provisionWorkspace` within four seconds:

```
fatal: could not read Username for 'https://github.com': No such device or address
```

The first workflow on that worker had succeeded and opened a PR.

**Cause.** `ensureRepo()` has two paths. The clone path injects credentials via
`authenticated(repoUrl)` and then resets `origin` to the clean url — deliberately, so no token
persists in `.git/config`, which is bind-mounted into every agent container. The fetch path (taken
on a cache hit) then ran a bare `git fetch --all` against that clean url, with nothing to
authenticate with.

So the security decision that protects the token is precisely what broke the cache path, and only
for private repos, and only from the second run onward.

**Why no one saw it.** A developer machine has a git credential helper — macOS keychain, or
`gh auth` — so the bare fetch silently succeeds. A worker has none. Three earlier local runs against
this same private repo all passed for that reason. The failure needs a private remote, a host with
no helper, and a repeat run: none of the three is present in local testing.

**Fix.** Pass the authenticated url and an explicit refspec on the fetch:

```
git -C <target> fetch --prune --quiet <authenticated-url> '+refs/heads/*:refs/remotes/origin/*'
```

The refspec is not decoration. `git fetch <url>` updates `FETCH_HEAD` only, and it is
`refs/remotes/origin/*` that the new branch is cut from — so omitting it would trade a loud failure
for a silent staleness bug.

**Test.** `test/repo.test.ts` now exercises the cache path against a `file://` remote. That covers
the refspec regression; it cannot cover the credential half, which requires a real private remote.
The deployed run stays the only check on that.

### F3 — live status does not say which worker holds the sandbox

Minor, but it made the drill harder than it should be and it would make an incident harder too.

`Status` (`src/example/workflows.ts:114`) carries `stage`, `attempt`, `testsPassing`, the report and
the failure tail. It does **not** carry the pinned task queue. Only the final `IssueToPrResult`
reports `taskQueue`, which is to say: you learn which host ran the work only once the work is over.

During a run, "which of my workers is holding this sandbox?" is answerable only by shelling onto
each instance and looking for a `sandcastle-*` container — which is what the drill script does.
On a two-worker fleet that is mildly annoying; on fifty it is the question you ask first when a run
is stuck.

Adding `taskQueue` to `Status` is a one-line change and is safe with respect to replay determinism
(it alters no command sequence). Not done here because it would have meant another
provision cycle mid-drill.

### F4 — the drain window was defeated by process supervision, not by code

**Symptom.** With an agent mid-run, `systemctl stop sdlc-worker` returned in **one second**, despite
a 600s grace policy. The worker did log the drain starting:

```
[worker] SIGTERM — draining 1 workspace(s); grace 600000ms, force 660000ms.
Stopped sdlc-worker.service          <- 1s later
```

So the application-level fix was working and something below it was killing the process anyway.

**First diagnosis — wrong.** `ExecStart` invoked the `tsx` CLI, which forks a child that is the real
worker, leaving systemd supervising a wrapper. That is a genuine latent defect and the fix was kept
(`ExecStart=/usr/local/node/bin/node --import tsx src/example/worker.ts`, verified single-process).
But eliminating the wrapper changed nothing: the second run still stopped in one second, this time
with `MainPID` provably the worker itself. Recorded because "I fixed the obvious thing and the
symptom persisted" is the useful part.

**Actual cause — a duplicated shutdown.** The unfiltered journal showed what the filtered one hid:

```
15:33:35.968  Worktree preserved at …                        <- registry.closeAll() ran
15:33:35.992  Main process exited, code=exited, status=1/FAILURE
```

`run()` rejected, so the `finally` tore down the workspace. The SDK explains why:

```js
// worker.js:616 — Worker.shutdown()
if (this.state !== 'RUNNING') throw new IllegalStateError(`Not running. Current state: ${this.state}`);

// runtime.js:320 — Runtime already listens for the signals
for (const signal of this.options.shutdownSignals) process.on(signal, this.startShutdownSequence);
```

The SDK turns SIGINT/SIGTERM/SIGUSR2 into `Worker.shutdown()` on its own. Our handler called
`shutdown()` too, moving both Workers `RUNNING -> DRAINING` first; the SDK's handler then ran against
Workers that were no longer `RUNNING`, threw `IllegalStateError`, rejected `run()`, and triggered the
`finally` that destroyed the agent we were trying to drain.

**Second diagnosis — also wrong.** The handler was changed to log only, leaving shutdown to the SDK.
The third run still stopped in **zero** seconds, and the journal showed no `STOPPING` transition at
all — so `shutdown()` was never called, yet `run()` still rejected and the `finally` still tore down
the workspace. The duplicate-shutdown theory does not survive contact with the SDK source either:
the callback is guarded (`worker.js:1627`).

```js
const shutdownCallback = () => { if (this.state === 'RUNNING') this.shutdown(); };
```

So something inside `merge(instantTerminateErrorSubject, forceShutdown$, activityHeartbeat$, …)`
(`worker.js:1643`) errors on SIGTERM, before any state transition, and no stack trace reaches the
journal. That is where the next person should start.

**Status: OPEN. Gate 4 fails.** After three attempts the code was reverted to the original
known-good behaviour — close workspaces, exit 0 — with the log message corrected to say plainly that
in-flight runs are *not* drained. `drainPolicy()` is retained and still passed to `Worker.create()`,
because the values are right and the policy decision is worth keeping; it is documented as inert.

**Why this was deprioritised rather than pursued.** Drain is a cost-and-latency feature, not a
correctness one. Gate 3 proved that killing a worker outright loses no work: the run re-provisions
from `agent/<workflowId>` and completes. A planned stop without drain therefore costs re-work — a
clone, a container, a restarted agent conversation, and the ~3m45s heartbeat detection — but never
the work itself. That is a bill worth paying at POC scale and worth eliminating at fleet scale.

**What to do next, concretely.** Reproduce locally rather than in 4-minute cloud round trips: run the
worker on a laptop, start `npm run start -- --smoke <repo> --pause 90` (which provisions and sleeps,
so it holds a pinned activity without spending agent tokens), then `kill -TERM` the worker and read
the stack trace that EC2's journal never showed.

**A note on the shape of this bug.** Three distinct mechanisms — `process.exit(0)`, a duplicated
`shutdown()`, and an unsubstituted `TimeoutStopSec` — all produce the same observable: a confident
log line about a 600-second drain, followed by a dead agent. That is exactly why drain must be
verified by *measuring* the stop, not by reading the log. `DRAIN_SECONDS=0` is falsifiable;
"draining 1 workspace(s)" is not.

**Why this one matters disproportionately.** It is silent. Every rolling deploy, every
`systemctl restart`, every ASG instance replacement would have discarded in-flight agent runs while
appearing to drain them politely — and the log line saying "draining 1 workspace(s)" would have been
right there in the journal, making it look like the mechanism worked. No test can catch this: the
bug lives in the seam between the unit file and the process model, which only exists once something
supervises the worker.

`KillMode=mixed` is kept deliberately. The worker shells out to `git` and `docker` while draining,
and `control-group` would signal those mid-operation. Agent containers are unaffected either way —
they belong to `docker.service`'s cgroup, not this unit's.

### F5 — a template placeholder rewrote its own substitution rule

Found while investigating F4. The deployed unit contained:

```
TimeoutStopSec=__DRAIN_SECONDS__
```

`provision.sh` substitutes tokens into `user-data.sh` with `sed -e "s|__DRAIN_SECONDS__|690|g"`.
That rewrites *every* occurrence — including the one inside the `sed` command that `user-data.sh`
itself later runs against the service file. So user-data's own substitution degraded to
`s/690/690/` and the service file kept its placeholder.

systemd cannot parse `TimeoutStopSec=__DRAIN_SECONDS__`, so it falls back to the 90s default: the
operator's chosen drain window is silently replaced by a shorter one. Not the cause of the
one-second stop, but it would have capped a working drain at 90s and nothing would have said so.

**Fix.** The service file uses a distinct token style (`@@DRAIN_SECONDS@@`) that provision.sh's
`__NAME__` pass cannot touch, and `user-data.sh` now refuses to start the service if any `@@` token
survives substitution. A placeholder that reaches production should fail the boot, not the drain.

---

## Results

_Gates 1–4 pending — the first provisioning attempt did not reach a running worker (F1)._

| Gate | Result | Notes |
|---|---|---|
| 1. Both workers register with distinct pinned queues | **pass** | `sandbox-ip-172-31-68-31-28650`, `sandbox-ip-172-31-73-143-28642` |
| 2. Issue to PR against a real GitHub remote | **pass** | PR #5, workflow `issue-1786547287667` |
| 3. Termination drill: re-provision on surviving worker | **pass** | PR #6, recovered in 3m47s |
| 4. Graceful drain honours the policy | **fail — open** | Stop returns in 0–1s regardless; see F4 |

**Gate 3 detail.** Workflow `issue-1786547905935`. The holder was identified by the running
`sandcastle-*` container and hard-terminated mid-agent at 15:18:43. The surviving worker logged:

```
[WARN] Worker holding the workspace is gone; re-provisioning from the branch.
[provision] … on agent/issue-1-issue-1786547905935
```

and drove the run to PR #6 at 15:22:58. The EBS volume died with the instance, so the survivor had
never seen the repo — this exercised `ensureRepo`'s clone path for real, which matters given F2 was
hiding in that function's other branch.

**Recovery took 3m47s, not the ~60s the README's failure table implies**, and the discrepancy is
worth internalising. `scheduleToStartTimeout: '60 seconds'` governs dispatch of a *retry*; it has no
effect on an attempt already in flight. When a host dies mid-`runAgent`, Temporal cannot know until
heartbeats stop, so the dominant term is `heartbeatTimeout: '2 minutes'`
(`src/lib/workflow.ts:37`). Real latency is heartbeat + scheduleToStart + retry backoff.

That is a tunable, not a defect: lowering `heartbeatTimeout` shortens recovery and raises the odds
of declaring a merely slow agent dead. But the README table should say so, because "60 seconds" sets
the wrong expectation for capacity planning and for anyone watching a stuck run.

**Gate 2 detail.** PR #5 on `heinz-evil-inc/sdlc-personal`, opened by `gh` running inside the agent
container on a deployed worker. The clone was cold, `GH_TOKEN` came from Secrets Manager via
`/etc/sdlc-harness.env`, and egress was 443-only — the three things a laptop run does not exercise.

Two behaviours worth noting, neither a defect:

- **The retry loop earned its keep.** Attempt 1 fixed `splitAmount()` correctly but `npm test`
  failed, because the fixture's own test script (`node --test test/`) is broken on Node 22 —
  the directory argument resolves as a module path. The capped failure tail was fed into attempt 2's
  prompt, the agent recognised the runner was at fault, fixed it, and tests went green. Nothing in
  the harness knows what a test runner is; the feedback channel alone was enough.
- **The harness correctly distrusts the agent.** Attempt 1's structured report claimed
  `testsPass: true` — it had verified by invoking the test file directly, and flagged the broken
  script under `caveats`. The gate is `exec('npm test')`'s exit code, not the agent's self-report,
  which is the right call. The cost is that a genuinely broken test command is indistinguishable
  from broken code until an attempt happens to fix it; the `caveats` field carries that signal today
  and nothing reads it.

**Gate 1 detail.** Both workers came up on the ECR image, pulled by digest
(`sdlc-agent@sha256:14b0b3f831…`) with the security group at 443/7233/53 — no port 80. ECR
authentication via the scoped instance role (`ecr:GetAuthorizationToken` account-wide, the three
pull actions on the repo ARN only) worked without adjustment.

The distinct hostnames are what makes this gate meaningful: `affinity.ts` derives the pinned queue
from `hostname().split('.')[0]` plus the pid, so two hosts are required to show that a collision is
not lurking. A single machine can only ever vary the pid.

---

## Teardown

```bash
PROFILE=temporal-sumo-eval ./deploy/aws/teardown.sh
```

Terminates instances, empties and removes the bucket, deletes the role, and schedules the secret for
deletion in 7 days (`FORCE_SECRET=1` to purge immediately).

Deleting the secret is not the same as rotating the credentials. At the end of the POC, rotate the
Temporal API key, the Anthropic key, and the GitHub PAT at their sources — the PAT is the
highest-risk of the three because it carries write access to real repositories.
