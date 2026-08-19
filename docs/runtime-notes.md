> **SUPERSEDED.** This file recorded the behaviour of `@ai-hero/sandcastle` 0.12.0
> as verified against the real package — which API surfaces existed, which did
> not, and which claims in its docs were wrong. That dependency was removed at
> the phase 4 cutover; the runtime now lives in `src/lib/runtime/*`.
>
> It is kept because it is the evidence that justified owning the runtime, and
> because several of the notes below became requirements on the replacement.
> Nothing here describes current behaviour. For that, read `src/lib/runtime/*`
> and [`phase0-findings.md`](phase0-findings.md), which records what was measured
> on the first-party stack.

---

# Sandcastle API notes — verified against 0.12.0

Sandcastle is pre-1.0 and its README says the API is still moving. Everything below was read out of
the installed `.d.ts`, not the README, on 2026-08-12. **Re-verify these when bumping the pin.**

The version is pinned exactly (`"@ai-hero/sandcastle": "0.12.0"`, no caret) for this reason.

## Confirmed present — the four integration seams all exist

| Seam | API | Status |
|---|---|---|
| Cancellation | `SandboxRunOptions.signal?: AbortSignal` | ✅ as designed |
| Liveness | `logging: { type: 'file', path, onAgentStreamEvent }` | ✅ as designed |
| Resume | `SandboxRunOptions.resumeSession?: string`; `IterationResult.sessionId` / `.sessionFilePath` | ✅ with a caveat, below |
| Typed output | `Output.object({ tag, schema })` | ⚠️ not where we assumed, below |

## Deltas from the plan

### 1. `createSandbox()` does not clone — it needs a local repo

`CreateSandboxOptions` is `{ branch, baseBranch?, sandbox, cwd?, hooks?, copyToWorktree?, timeouts? }`.
There is **no `repoUrl`**. `cwd` is a *host repo directory* that already exists; worktrees are created
under `<cwd>/.sandcastle/worktrees/`.

**Consequence:** `provisionWorkspace` owns the clone. It must ensure a local checkout exists at a
known path (clone on first use, `git fetch` afterwards), then call `createSandbox({ cwd, branch })`.

### 2. Structured output is only on top-level `run()`, not `sandbox.run()`

`run()` has overloads accepting `output: OutputObjectDefinition<T>` and returns `RunResult & { output: T }`.
`SandboxRunOptions` has **no `output` field**.

This is a real fork in the road, because we need the long-lived `Sandbox` handle for worker affinity
and for `exec` (running tests against the same worktree). Top-level `run()` creates and destroys its
own sandbox per call.

**Resolution:** keep `createSandbox()` + `sandbox.run()`, and parse the tagged block out of
`SandboxRunResult.stdout` inside the activity, validating with the same Zod schema. The activity
returns only the parsed object — never the stdout — so invariant 3 holds either way. See
`src/lib/output.ts`.

### 3. Resume-on-retry is same-host only

`resumeSession` docs: *"The session JSONL must exist **on the host** (captured by a prior
`sandbox.run()`)."*

So the recovery story is **two layered mechanisms**, not one:

| Situation | Mechanism | What survives |
|---|---|---|
| Activity retried, worker still alive | `resumeSession` | Full agent conversation + commits |
| Worker died, re-provisioned elsewhere | git branch (invariant 1) | Commits only; conversation restarts |

Both are worth having, and the layering is honest about what a genuinely dead host costs. Worker
affinity is what keeps case 1 the common case.

### 4. Errors are Effect `TaggedError`s and mostly not exported

Only `CwdError`, `StructuredOutputError`, and `Output` are top-level error-ish exports.
`AgentIdleTimeoutError`, `ExecError`, `HookTimeoutError`, `WorktreeError`, `ContainerStartTimeoutError`
and ~20 others exist as classes but are **not exported**, so `instanceof` is unavailable from outside.

**Consequence:** match on the tag/name, and translate into Temporal `ApplicationFailure` with an
explicit `type` so `nonRetryableErrorTypes` can reference it. Do not rely on `instanceof`.
See `src/lib/errors.ts`.

## Other verified shapes

- `SandboxRunResult`: `{ iterations, completionSignal?, stdout, commits: {sha}[], logFilePath?, resume?, fork? }`
- `IterationResult`: `{ sessionId?, sessionFilePath?, usage? }` — `sessionId` is Claude-only
  ("extracted from the init line, or undefined for non-Claude agents")
- `Sandbox`: `{ branch, worktreePath, run, interactive, exec, close, [Symbol.asyncDispose] }`
- `Sandbox.exec()` returns full `ExecResult`; **non-zero `exitCode` is returned, not thrown**
- `Sandbox.close()` returns `{ preservedWorktreePath? }` — set when the worktree had uncommitted changes
- `Sandbox` supports `await using` via `Symbol.asyncDispose`
- Sandbox provider subpaths: `@ai-hero/sandcastle/sandboxes/{docker,podman,vercel,daytona,no-sandbox}`
  — note **daytona** is available too, which the README did not mention
- Package is **ESM-only** (`exports` declare `import` with no `require` condition)
