# Demo runbook — issue to pull request, local stack

**Internal.** This demo shows a private GitHub repo and a live agent run. Treat the recording
accordingly.

One segment, **~6 minutes** including narration. Nothing is simulated — every command runs
against the local stack, and the pull request that appears at the end is real.

Runs entirely on this machine: Podman for the sandbox, the Kiro CLI as the agent, and a
Temporal dev server for orchestration. No cloud account, no fleet, no ECR.

---

## What the audience should take away

1. **An issue goes in, a reviewed pull request comes out.** No human touched the code.
2. **The test gate is the exit code, not the agent's opinion.** The agent says its tests
   pass; the harness runs them and believes the exit code. That difference is the point.
3. **The approval gate is durable.** It is not a process waiting in memory. It is server
   state, and it can hold for days across restarts.

---

## Before you hit record

### 1. Two terminals

```bash
# terminal 1 — the Temporal dev server
npm run temporal:dev

# terminal 2 — the worker
npm run worker
```

Leave both running. The worker prints its shared and pinned queues on boot; the pinned
queue is what workspace affinity addresses.

### 2. Run the preflight

```bash
./demo/00-preflight.sh
```

Eight checks. Each prevents a specific on-camera failure:

| Check | Catches |
|---|---|
| Node 22 + `node_modules` | Wrong shell, missing `nvm use` |
| `.env` present | Fresh clone nobody configured |
| `KIRO_API_KEY` set | **The expensive one.** An unauthenticated Kiro CLI does not error — it opens an interactive SSO login and hangs. A missing key looks like a slow agent, not a misconfiguration. |
| `GH_TOKEN` set | Run completes, then cannot push or open the PR — failure at the last second |
| `WORKTREE_ROOT` is Linux-native | A Windows path mounts, but drvfs refuses `chmod` from a non-root uid, so `git` cannot commit inside the container and invariant 1 fails |
| Agent image built | First run otherwise spends two minutes building on camera |
| Temporal reachable | Server not started, or namespace drift |
| Worker running | A workflow with no poller sits in Running forever and looks like thinking |
| Fixture clean | A previous take left PRs open or merged the fix away |

It prints `READY TO RECORD` or exits non-zero. Do not start recording on a red preflight.

### 3. Screen hygiene

- Large terminal font. One window is enough; the script pauses between beats.
- Close anything showing `.env` or unrelated tabs.
- Have the fixture repo's PR list open in a browser tab for the reveal at the end.

### 4. Pacing

The script pauses and waits for Enter between beats, so you control the tempo. Set
`DEMO_AUTO=1` to run unattended — use that for rehearsal, never for recording.

---

## The segment

```bash
./demo/01-run.sh
```

### Beat 1 — the bug

`splitAmount(totalCents, ways)` floors the division and discards the remainder, so
`splitAmount(100, 3)` returns `[33, 33, 33]` and a cent disappears.

Say plainly: this is a small bug on purpose. The demo is not "can a model write code" —
that question is settled. It is what happens around the model.

### Beat 2 — start the workflow

The client starts it and its job is done. Everything after this is durable server state,
not a process on this machine. The printed `watch` URL opens the run in the dev server UI.

### Beat 3 — live progress

Stage transitions stream in from the status Query: `provisioning`, `implementing`,
`testing`, `awaiting-approval`.

Worth saying out loud while it runs: a Query reads workflow state without appending to
history, so polling it costs nothing. Signals are the opposite — every one is a permanent
audit record. That is why approval is a Signal.

If the agent's first attempt fails the tests, you will see `attempt=2`. **Do not skip
past this** — the failure output is fed back into the next prompt, and the agent's
conversation is resumed rather than restarted. It is the most honest thing in the demo.

### Beat 4 — the report

What comes back is a bounded payload: a summary, a file list, a claim about tests. Not a
transcript, not a diff. Everything crossing that boundary lands in event history, so it
carries references, never content.

Point at `testsPass` in the report and say: this is the agent's claim, and the harness
does not trust it. The gate is the exit code of `npm test`.

### Beat 5 — the gate

The workflow is parked. Nothing is running. It can sit here for seven days across worker
restarts and deploys, because it is not a process holding memory.

### Beat 6 — approve

The Signal goes into history with the reviewer's name. The workflow wakes and publishes.

An approval is bound to the commits it was shown: if recovery had rebuilt the branch after
you approved, publish would refuse rather than ship work you never saw.

### Beat 7 — the pull request

The script prints the PR URL and branch. Switch to the browser tab and walk the diff.

Two things to land while the diff is on screen:

- The branch is `agent/<workflowId>`. The commits are the durable artifact; the worktree
  they came from is a cache that can be thrown away.
- `gh` ran **inside** the container. `GH_TOKEN` reached the agent as a container
  environment variable and was never on the host, never in a prompt, and never in a
  Temporal payload.

---

## Between takes

```bash
./demo/reset.sh
```

Closes the agent's open PRs and confirms the seeded bug is still on `main`. Branches are
workflow-scoped, so previous runs never collide with a retake.

If a take got merged, revert it on the fixture before recording again — `reset.sh` will
tell you, but it will not rewrite the fixture's history for you.

---

## If it goes wrong on camera

| Symptom | Cause | Recovery |
|---|---|---|
| Stuck in `provisioning` forever | No worker polling | Start `npm run worker`; the workflow picks up where it left off |
| Stuck in `implementing`, no output | `KIRO_API_KEY` missing — the CLI is sitting on an interactive login | Kill the take. Preflight exists to prevent exactly this |
| `CwdError` at start | `WORKTREE_ROOT` on a Windows filesystem | Move it to a Linux-native path |
| Tests fail three times, workflow fails | Genuine — the agent could not fix it | This is a legitimate outcome and not a bad demo. The gate held. |
| PR does not appear | `GH_TOKEN` lacks `repo` scope | Check the token, then `./demo/reset.sh` |

The honest recovery line, if you need one: the run is durable. Restarting the worker
resumes it. That is the thing being demonstrated.
