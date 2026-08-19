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

# Deploying this, and how others consume it

Three questions this answers: do you always need workers running, what changes when you deploy for
real, and how someone actually uses `src/lib/`.

---

## 1. Who runs what

The thing that surprises people about Temporal: **Temporal Cloud never executes your code.** It
stores workflow state, schedules tasks, and keeps history. Your code runs only in *workers* you
operate.

```
    Client (any language, anywhere)
      │  startWorkflow / signal / query
      ▼
 ┌─────────────────────────┐
 │   Temporal Cloud        │   durable state + task queues
 │   (they run this)       │   NEVER runs your code
 └───────────┬─────────────┘
             │ workers long-poll for tasks
             ▼
 ┌─────────────────────────┐
 │   Your worker fleet     │   your infra, your Docker
 │   (you run this)        │   sandcastle + containers live here
 └─────────────────────────┘
```

So yes — **the library only does work when a worker is running.** That is Temporal's architecture,
not a limitation we introduced.

### What happens with no workers running

Less than people expect, and that is the point:

| Action | With zero workers |
|---|---|
| Start a workflow | **Succeeds.** It is recorded and durable. |
| Workflow progress | Pauses. Tasks queue up. |
| Send a signal (approve) | **Succeeds.** Recorded in history, applied when a worker returns. |
| Run a query (status) | **Fails.** Queries execute *in* a worker, so they need one alive. |
| Existing state | Safe. Nothing is lost. |
| Start a worker later | Everything resumes from where it stopped. |

We proved the middle rows by accident: killing the worker at the approval gate left the workflow
intact, and `--status` returned nothing until a worker came back. State was durable; *reading* it
needed a worker.

This is why "always need workers running" is the wrong frame. You need workers to make **progress**.
You do not need them for durability, and a fleet that is down for ten minutes costs you ten minutes,
not the work.

---

## 2. Our specific wrinkle: these workers are stateful

Most Temporal workers are fungible — any worker can serve any task, so you autoscale them freely.
**Ours are not**, and this is the single most important deployment constraint.

A `Sandbox` is a running container plus a git worktree on *one host's local disk*. It cannot be
serialized. That is why `provisionWorkspace` returns a `sandbox-<host>-<pid>` queue and everything
downstream is pinned to it.

Consequences you must design around:

- **Do not autoscale aggressively on CPU.** Scaling in mid-run destroys live workspaces. It is
  recoverable — the workflow re-provisions from the branch (invariant 1) — but you pay a fresh
  clone, a fresh container, and a restarted agent conversation each time.
- **Drain before terminating.** SIGTERM is handled: the worker closes its workspaces before exit. It
  needs *time*. On Kubernetes set `terminationGracePeriodSeconds` above your longest agent run, or
  accept re-provisioning.
- **A worker down longer than 60s triggers recovery.** That is `scheduleToStartTimeout` doing its
  job. Rolling restarts are safe; flapping is expensive.
- **Workers need a Docker daemon.** They cannot be plain serverless functions. VMs with Docker are
  the simplest fit; on Kubernetes you need a mounted socket, sysbox, or rootless Podman.
- **Worker identity must change across restarts.** It does — the queue includes the pid. A restarted
  worker must not inherit the old queue, because its registry is empty and it would accept work for
  workspaces it does not hold.

---

## 3. What changes for a real deployment

Ordered by how much they will hurt if skipped.

### Must fix — known gaps in this POC

**Concurrency is unbounded.** `createSandcastleWorkers()` sets no limits, so Temporal's default of
100 concurrent activities applies. Each `runAgent` is a container plus an agent process; a hundred
of those will exhaust any host. Set it from what the host can actually carry:

```ts
Worker.create({
  maxConcurrentActivityTaskExecutions: 4,   // = max concurrent sandboxes on this host
  maxConcurrentWorkflowTaskExecutions: 40,  // cheap; workflow tasks are pure computation
})
```

Pick the activity number from memory and CPU per container, not from throughput hopes.

**Workflow versioning is absent, and the approval gate makes it urgent.** A workflow parked for
7 days *will* span a deploy. Temporal replays workflow history against your current code — change
the sequence of activity calls and in-flight executions fail with a non-determinism error. Either:

- use **Worker Versioning** (pin builds; old workers drain old executions), or
- guard every workflow-logic change with `patched()`:

```ts
import { patched } from '@temporalio/workflow';
if (patched('add-lint-step')) {
  await ws.exec('npm run lint');
}
```

Anything under `src/example/workflows.ts` and `src/lib/workflow.ts` is subject to this. Activity code
is not — it does not replay.

**Pre-build the workflow bundle.** `workflowsPath` runs webpack at every worker boot (~400 ms here,
worse in a bigger repo) and needs the TypeScript sources on the image. Build once at CI time:

```ts
// build step
const { code } = await bundleWorkflowCode({ workflowsPath });
await writeFile('dist/workflow-bundle.js', code);

// worker
Worker.create({ workflowBundle: { code: await readFile('dist/workflow-bundle.js', 'utf8') } })
```

Temporal's docs call this the recommended production path.

### Should fix

- **Secrets.** `.env` becomes Vault / AWS Secrets Manager / equivalent. Note the token only needs to
  reach the *container* env (`docker({ env })`), never a Temporal payload — that boundary already
  holds.
- **Agent image by digest.** `sdlc-agent:latest` must become `registry/sdlc-agent@sha256:…` in a
  real registry. A floating tag means two workers can run different agents.
- **Repo cache persistence.** One clone per repo per worker. On ephemeral workers that is a cold
  clone every time; on a monorepo that dominates wall clock. Use a persistent volume, or seed from
  a bare mirror.
- **Structured logging and metrics.** Console logging goes; Temporal exposes Prometheus metrics,
  and worker task-slot saturation is the number that tells you when to add hosts.
- **Retention.** Currently 30 days. Match it to the audit requirement — if history *is* the audit
  record, retention is a compliance parameter, not a default.

### Consider

- **Rate-limit per caller** if more than one team uses the queue, so one migration cannot starve
  everyone else.
- **Repo allow-listing.** `provisionWorkspace` clones whatever URL it is given. In a shared service
  that is an SSRF-adjacent surface.
- **Container egress policy.** The agent has network access by default. `docker({ network })` can
  constrain it.
- **Encrypting payloads** with a custom Data Converter — only needed if you relax invariant 3.

---

## 4. How someone uses this

Two genuinely different models. Pick by whether the consumer should run infrastructure.

### Model A — they run their own workers (clone the repo)

For a team that wants their own pipeline, their own repos, their own isolation.

They keep `src/lib/`, replace `src/example/`:

```ts
// their-workflows.ts
import { withWorkspace } from '#lib/workflow';

export async function dependencyBump(input: { repoUrl: string; pkg: string }) {
  return withWorkspace(
    { repoUrl: input.repoUrl, branch: `agent/bump-${input.pkg}` },
    async (ws) => {
      await ws.runAgent({
        promptFile: 'prompts/bump.md',
        promptArgs: { PACKAGE: input.pkg },
        output: { tag: 'report', schemaName: 'implementReport' },
      });
      const tests = await ws.exec('npm test');
      return { branch: ws.branch, green: tests.exitCode === 0 };
    },
  );
}
```

```ts
// their-worker.ts
import { createSandcastleWorkers } from '#lib/worker';
import { connectWorker, loadTemporalConfig } from '#lib/connection';

const config = loadTemporalConfig();
const workers = await createSandcastleWorkers({
  connection: await connectWorker(config),
  namespace: config.namespace,
  sharedTaskQueue: config.taskQueue,
  workflowsPath: require.resolve('./their-workflows'),
});
await workers.run();
```

`withWorkspace` gives them provisioning, queue pinning, non-cancellable teardown, and one
re-provisioning attempt on worker loss. They never touch affinity or the registry.

Two rules: register output schemas by name in `lib/schemas.ts` (a Zod schema cannot be serialized
into a payload), and keep those schemas reference-shaped, because whatever they validate lands in
event history.

### Model B — you run the workers, they just call (recommended at scale)

The natural unit of reuse in Temporal is not a package — it is a **task queue**. A worker fleet
polling `sdlc-agents` *is* the shareable artifact. Consumers install nothing, run no Docker, hold no
`ANTHROPIC_API_KEY`, and need not be writing TypeScript:

```python
# a consuming team, in Python, having installed nothing of ours
handle = await client.start_workflow(
    "issueToPr",
    {"repoUrl": "...", "issueNumber": 42, "issueTitle": "..."},
    id=f"issue-42",
    task_queue="sdlc-agents",
)
status = await handle.query("status")
await handle.signal("approve", {"approved": True, "reviewer": "alice"})
```

What you publish is a **contract**, not code: workflow name, input shape, the `approve` signal, the
`status` query. Temporal Nexus formalises this across namespace boundaries so consumers do not need
access to yours.

This is the better end state for a regulated environment: one hardened sandbox fleet with one audit
trail, rather than N teams each running containers with their own credentials.

Before opening it up, the "Consider" list above stops being optional — particularly per-caller rate
limits and repo allow-listing.

---

## Summary

- **Workers are required for progress, not for durability.** No workers means paused, not lost.
- **Our workers are stateful**, unlike typical Temporal workers. Drain them; do not autoscale them
  hard; give them a Docker daemon.
- **Three things to fix before production**: bound concurrency, add workflow versioning (the 7-day
  gate guarantees deploys mid-flight), pre-build the workflow bundle.
- **Consumption is either "clone and run your own workers" or "call our task queue."** The second
  scales better and is the stronger audit story.
