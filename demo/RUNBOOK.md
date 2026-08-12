# Demo runbook — Sandcastle × Temporal, running in AWS

**Internal.** This demo shows a live Temporal Cloud namespace, an AWS account id, a private GitHub
repo, and an ECR registry URI. Treat the recording accordingly.

Five segments, **~12 minutes** including narration. Claude drives the terminal; you record. Nothing
is simulated or pre-recorded — every command runs against the deployed fleet, and the pull requests
that appear are real.

Every command and every sample output in this document was rehearsed end to end on
**2026-08-12** against the live fleet. Timings are measured, not estimated.

---

## Why this order

1. **Establish it is real and locked down** — otherwise everything after looks like a toy.
2. **Show it do the job** — issue in, reviewed pull request out.
3. **Show what leaves your network** — the question a regulated buyer actually asks.
4. **Break it on purpose** — the claim nobody else can make.

Segments 4 and 5 are what distinguish this from a demo of an agent writing code. Do not rush them.

---

## Before you hit record

### 1. Run the preflight

```bash
./demo/00-preflight.sh
```

Seven checks, each of which has genuinely failed at least once during development:

| Check | Catches |
|---|---|
| AWS credentials | Expired SSO token (they expire daily) |
| Two instances running | A worker terminated by a previous segment 5 |
| Units active, **distinct** pinned queues | Affinity broken / a worker that failed to boot |
| Security group has zero inbound rules | Someone "helpfully" added SSH |
| ECR digest matches what instances pulled | Fleet running a stale image |
| Temporal Cloud reachable, both paths | Namespace/key drift |
| Fixture has no open PRs, bug still on main | A previous take left the repo dirty |

It prints `READY TO RECORD` or exits non-zero. Do not start recording on a red preflight — every
one of these failures is more expensive to discover on camera.

### 2. Screen hygiene

- Large terminal font. One window is enough; the scripts pause between beats.
- Close anything showing `.env`, `~/.aws/credentials`, or unrelated tabs.
- The audit script deliberately matches credential **shapes**, never values, so its output is safe
  to show and safe to paste.

### 3. Pacing

Scripts pause between beats and wait for Enter, so you control the tempo. Set `DEMO_AUTO=1` to run
unattended (used for rehearsal, not for recording).

---

## Segment 1 — The fleet is real, and it is locked down

```bash
./demo/01-fleet.sh
```

**Runtime:** ~1 min 30 s. Five beats.

**Beat 1 — two workers in a VPC.** Two `t3.large`, distinct private DNS names.

**Beat 2 — inbound rules: there are none.**

```
  inbound:
    (empty — no SSH, no bastion, no key pair)

  outbound:
    tcp  7233  7233  Temporal Cloud gRPC
    udp    53    53  DNS
    tcp   443   443  TLS: Anthropic, GitHub, S3, SSM, registries
```

> **Say:** Temporal workers long-poll — the worker always dials out, so nothing ever needs to reach
> it. Shell access is SSM Session Manager, which also dials out. There is no bastion and no key pair
> because there is nothing to connect to.

**Beat 3 — the agent cannot reach instance credentials.** `HttpTokens=required`,
`HttpPutResponseHopLimit=1`.

> **Say:** hop limit 1 means IMDS is unreachable from inside a container. The agent runs untrusted
> model output; a compromised agent cannot mint instance-role credentials and read the secret it was
> deliberately not given.

**Beat 4 — the image is pinned by digest.**

```
SANDCASTLE_IMAGE=752192503730.dkr.ecr.us-east-1.amazonaws.com/sdlc-agent@sha256:14b0b3f831…
```

Identical on both hosts.

> **Say:** built once in CI, pushed to ECR, pulled by digest. `:latest` could resolve differently on
> two workers; a digest cannot. This is also why the security group needs no port 80 — workers never
> run `apt`.

**Beat 5 — secrets come from a broker.**

```
-r--------. 1 root root 1010 /etc/sdlc-harness.env
sdlc-harness/worker   arn:aws:secretsmanager:us-east-1:…:secret:sdlc-harness/worker-76VyOU
```

> **Say:** mode 0400, root-owned, written from Secrets Manager at boot. systemd reads it as root and
> then drops to `ec2-user` — the uid the agent shares never has read access to that file.

---

## Segment 2 — Two workers, and why the queue names matter

```bash
./demo/02-workers.sh
```

**Runtime:** ~1 min.

```
i-0eb65fd8bfb38ce93   shared queue : sdlc-agents
                      pinned queue : sandbox-ip-172-31-70-169-28638
i-0b5e62d5870f4b812   shared queue : sdlc-agents
                      pinned queue : sandbox-ip-172-31-65-150-28645
```

> **Say:** a sandbox is a running container plus a git worktree on one host's local disk. It cannot
> be serialized and handed to another worker. `provisionWorkspace` runs on the shared queue and
> returns its own pinned queue name; every step after that is addressed to that queue, which is what
> keeps it landing on the process that holds the worktree.
>
> Go's Temporal SDK ships a Sessions API for exactly this. TypeScript has none — the pinned queue
> *is* the session. And note the two names differ by host: on a single machine you can only ever vary
> the pid, so this is a property you cannot test without a fleet.

---

## Segment 3 — Issue to pull request, with a human gate

```bash
./demo/03-run.sh
```

**Runtime:** rehearsed at **~40 seconds** start to PR when the agent succeeds first time and the
worker has the repo cached. Budget 2 minutes to allow for a retry loop.

> It is fast enough that you should slow *yourself* down. The approval gate is the beat worth
> holding on, not the agent writing code.

**Beat 1 — the bug.** `splitAmount(totalCents, ways)` must account for every cent. It floors the
division and discards the remainder, so `splitAmount(100, 3)` returns `[33,33,33]` and one cent
vanishes. The docstring states the contract the code violates.

**Beat 2 — start the workflow.** The script prints the workflow id and Temporal Cloud URL.

> **Say:** this laptop is only a client. It hands Temporal a request and its job is done; everything
> from here runs on the fleet. You could close this terminal.

**Beat 3 — live progress via the status Query.**

```
[16:00:50]  stage=implementing       attempt=1
[16:01:10]  stage=awaiting-approval  attempt=1
```

> **Say:** `testing` runs `npm test` and the gate is its **exit code**, not the agent's own claim
> that its tests pass. An agent grading its own homework is worth nothing. During development an
> attempt reported `testsPass: true` while the suite was red — the harness caught it and fed the
> failure back into the next attempt's prompt, and the agent fixed the real problem.

**Beat 4 — the agent's report.** A bounded, structured payload — summary, files changed, caveats —
not a transcript.

**Beat 5 — the gate.**

> **Say:** the workflow is now parked, durably, waiting for a human. This can sit for seven days,
> across worker restarts and deploys, because it is not a process holding memory — it is durable
> state in Temporal.

**Beat 6 — approve.**

> **Say:** that approval is a Temporal Signal. It lands in event history with the reviewer's name and
> a timestamp. It is not a Slack message someone remembers sending. That is the difference between an
> audit trail and an anecdote.

**Beat 7 — the pull request.**

> **Say:** opened by `gh` running *inside* the sandbox, so the GitHub token never has to exist on the
> host filesystem at all.

---

## Segment 4 — What Temporal Cloud actually holds

```bash
./demo/04-audit.sh <workflow-id>      # id is printed by segment 3, and cached
```

**Runtime:** ~1 min 30 s. **This is the segment that matters to a regulated buyer.**

```
workflow : issue-1786550444250
payloads : 12
decoded  : 3856 bytes

  [ok]   Anthropic key
  [ok]   GitHub PAT
  [ok]   JWT / Temporal key
  [ok]   AWS key id
  [ok]   Fenced code block
  [ok]   Unified diff hunk
  [ok]   Multi-line source

largest payloads:
     872 bytes  {"exitCode":0,"tail":"\n> sdlc-personal@1.0.0 test…
     707 bytes  {"title":"Fix #1: splitAmount() drops remainder cents"…
     644 bytes  {"branch":"agent/issue-1-issue-1786550444250","attempts":1…

AUDIT PASSED — event history carries references only.
```

> **Say — and read the number aloud:** that is the *complete* record this run left in Temporal Cloud.
> Under four kilobytes. Clone, agent execution, test run, human approval, pull request — all of it.
> The transcript, the diff and the source never left the worker.
>
> Note the decode step. Temporal base64-encodes payload data, so grepping the raw JSON finds nothing
> and looks like a pass. That would be a false negative that sails straight through a review, so the
> audit decodes everything first.

**Then the enforcement list:**

| Guard | What it does |
|---|---|
| `assertPayloadSize()` | 64 KB cap on any activity result |
| `tail()` | 4 KB cap on command output, keeping the tail |
| `sanitiseDetails()` | 1 KB cap on error detail strings |
| `assertNoEmbeddedCredentials()` | Rejects a repo URL containing credentials |

> **Say:** that last one exists because it happened. A PAT reached Temporal Cloud embedded in a repo
> URL. A URL is a workflow **input**, and inputs are serialized into event history exactly like
> results — the output-side guards never see them. So the fix was not "sanitize the URL", it was
> "the worker supplies the token itself, from an environment the workflow cannot see".

---

## Segment 5 — Kill the machine, keep the work

```bash
./demo/05-durability.sh
```

**Runtime:** ~5 minutes, most of it the recovery window. **This is the finale.**

The script starts a fresh run, waits until an agent is genuinely mid-flight, identifies **which**
instance holds the live sandbox, and hard-terminates it — `terminate-instances`, not a graceful stop.
The EBS volume goes with it, so the worktree is genuinely destroyed.

**Narrate the recovery as it happens. Measured at ~3 min 45 s, so you need this material:**

1. **Heartbeats stop.** Temporal cannot know the host is gone until they stop arriving.
   `heartbeatTimeout` is 2 minutes — that is the dominant term, *not* the 60s
   `scheduleToStartTimeout`, which only bounds dispatch of the retry.
2. **The retry has nowhere to go.** It is addressed to a pinned queue whose only poller is dead, so
   `scheduleToStartTimeout` fires and surfaces as the sandbox-lost path.
3. **The survivor takes over.**

```
[WARN] Worker holding the workspace is gone; re-provisioning from the branch.
[provision] … on agent/issue-1-issue-1786550558571
```

4. **The clone is cold.** That worker has never seen this repo. This is the moment the "worktree is
   only a cache" claim gets tested for real.
5. **The run completes and the PR lands.**

**Rehearsed result:** PR #10 opened from `agent/issue-1-issue-1786550558571` — a workflow whose host
was deleted mid-run. It works.

**One timing hazard, now handled.** The agent finishes in ~25 s, and resolving which instance holds
the sandbox costs a ~9 s SSM round trip. In the first rehearsal the kill therefore landed just as the
agent completed, so recovery happened at the *publish* step instead. On screen that read
`publishing → publishing → … → implementing → done` — correct behaviour (the pinned publish activity
had nowhere to run, so the whole workspace re-provisioned and the agent re-ran) but it looks like the
workflow running backwards and it undercuts the "mid-agent-run" line.

The script now resolves the holder during `provisioning`, before the agent starts, so termination
fires the moment `stage=implementing` appears. If you ever *do* see `publishing` stall for ~2 minutes
and then drop back to `implementing`, that is this same behaviour — narrate it as "the publish step
was pinned to the dead host too, so the whole workspace came back", not as an error.

> **Say:** we deleted the machine out from under a running agent and lost a few minutes, not the
> work. That is invariant 1 — git is the durable store, the worktree is only a cache. Every attempt
> commits to a named branch, so losing a worker costs a local checkout and nothing else.

**Close on:**

> Sandcastle solves isolation and has no durability. Temporal solves durability and has no sandbox.
> Neither covers the other's gap, and each exposes the seam needed to connect them. That connection
> is what you just watched survive having its host deleted underneath it.

---

## Troubleshooting

Real failures seen during development, and what they look like.

| Symptom | Cause | Fix |
|---|---|---|
| `Token has expired and refresh failed` | SSO token expired (daily) | `aws sso login --profile temporal-sumo-eval` |
| Preflight: `active=0 distinct-queues=0` | Workers still bootstrapping (~4 min from launch) | Wait, re-run preflight |
| Preflight: only 1 instance | Segment 5 terminated one | `WORKERS=2 ./deploy/aws/provision.sh` — **before** recording |
| Workflow fails instantly on `git fetch` | Repo cache refresh unauthenticated | Fixed; if it recurs see `docs/aws-verification.md` F2 |
| Agent stuck at `implementing` past ~5 min | Retry loop on a failing test | Let it run — `attempt=2` on screen is a *feature*, narrate it |
| A stage never appears on screen | Run finished faster than the poll | Expected on a warm cache; the stage list in the notes still applies |

**If someone asks about graceful drain:** it does not work today, and it is documented. A planned
stop discards in-flight agent runs. It costs re-work, never work — the commits are on the branch, so
the run re-provisions and completes exactly as in segment 5. Details, including three failed fix
attempts, are in `docs/aws-verification.md` F4. Don't volunteer it; don't pretend otherwise if asked.

---

## Retakes

```bash
./demo/reset.sh
```

Closes open agent PRs, verifies the seeded bug is still on `main`, and reports fleet size. It does
**not** rebuild the fleet — that takes ~4 minutes and you do not want to discover you need it
mid-session.

Branches are workflow-scoped (`agent/issue-1-<workflowId>`), so runs never collide and a retake never
requires a rebuild. The only state that needs resetting between takes is the open PR list.

After a segment 5 take, you are down one worker:

```bash
WORKERS=2 PROFILE=temporal-sumo-eval ./deploy/aws/provision.sh   # ~4 min
```

---

## Teardown

```bash
PROFILE=temporal-sumo-eval ./deploy/aws/teardown.sh
```

Terminates instances, empties and removes the code bucket, deletes the IAM role, and schedules the
secret for deletion in 7 days. The ECR repository is **kept** by default (rebuilding the image under
emulation is the slowest step in the pipeline); `DELETE_ECR=1` removes it.

Deleting the secret is not the same as rotating the credential. When the POC wraps, rotate all three
at their sources — the Temporal API key, the Anthropic key, and the GitHub PAT. The PAT is the
highest-risk of the three because it carries write access to real repositories.

---

## File map

```
demo/
  RUNBOOK.md          this file
  lib.sh              shared helpers (banners, SSM fan-out, status queries)
  00-preflight.sh     7 checks; run before recording
  01-fleet.sh         segment 1
  02-workers.sh       segment 2
  03-run.sh           segment 3
  04-audit.sh         segment 4  (takes a workflow id)
  05-durability.sh    segment 5
  reset.sh            between takes
```

Supporting detail lives in `docs/aws-verification.md` (what was verified in AWS, and the five
findings that came out of it) and `docs/deployment.md` (who runs what, and what changes for a real
deployment).
