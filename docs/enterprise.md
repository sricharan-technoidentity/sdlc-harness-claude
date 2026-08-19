# Enterprise readiness

What changes when this stops being a POC and starts running against real repositories inside a
regulated organisation.

Ordered by what a security review will actually block on, not by implementation effort.

---

## The framing: where does the source code go?

This POC is careful about one egress path and silent about a bigger one.

| Path | Carries | Status |
|---|---|---|
| Worker → Temporal Cloud | Branch names, SHAs, exit codes, log paths. **2,780 bytes per run.** | Enforced and audited (invariant 3) |
| Container → model provider | **The repository.** Every file the agent reads, every diff it produces. | Unaddressed |

That second row is the deal you accept when you run a coding agent — it cannot read code without
receiving code. But it is the first thing a security architect asks about, and "we validated the
workflow payloads" is not an answer to it.

**This is the highest-priority change, and it is not a large one.** The agent provider is a single
injection point:

```ts
// src/lib/worker.ts — swap the endpoint, keep everything else
claudeCode(process.env.AGENT_MODEL, {
  env: {
    CLAUDE_CODE_USE_BEDROCK: '1',
    AWS_REGION: 'us-east-1',          // your region, your VPC, your data boundary
  },
})
```

Three options, in decreasing order of how easily they clear review:

1. **Bedrock or Vertex in your own cloud account and region.** Inference runs inside your existing
   compliance boundary and data-residency posture. Usually the shortest path to approval because it
   reuses controls that are already signed off.
2. **Direct API under an enterprise agreement with zero data retention.** Simpler operationally;
   requires the legal terms to exist and be cited.
3. **Consumer-tier API keys.** What this POC uses. Fine for a demo against a throwaway repo, not
   defensible against production source.

Whichever you pick, write it down as a stated control. The architecture already supports all three —
what's missing is the decision and the evidence.

---

## Workflow inputs are a payload surface too

Worth stating separately because it caught us: **workflow arguments land in event history exactly
like results do**, and payload guards naturally get written on the output side.

Passing a repo as `https://x-access-token:<pat>@github.com/org/repo.git` — the obvious way to make
cloning authenticate — put a GitHub PAT into Temporal Cloud. The size assertion never saw it, the
schema never saw it, the pre-commit secret scanner never saw it because no file was involved. Only
the history audit found it.

Now guarded: `repoUrl` with embedded credentials is rejected as non-retryable, the worker injects
the token at clone time from its own environment, the stored git remote is reset to the clean URL
(otherwise it persists in `.git/config`, which is bind-mounted into the container and readable by
the agent), and pushes authenticate through a credential helper reading the env var.

**The general rule for anyone extending this:** treat every workflow and activity argument as
published. Run `npm run audit -- <workflow-id>` against a real run of any new pipeline before
trusting it — and note that a leak like this leaves history that outlives the fix, so a leaked
credential must be rotated, not just stopped.

## Approver identity is self-asserted

Today:

```bash
npm run approve -- --workflow-id <id> --reviewer krishna
```

`krishna` is a string someone typed. Nothing verifies it. The event history faithfully records that
*somebody with the API key* claimed to be krishna.

For an audit trail intended to satisfy change-management control — the "who approved this change"
question — that is not sufficient. An auditor will ask how the identity was established, and
"the CLI accepted it" ends the conversation.

**What it needs:** approvals should arrive from a system that has already authenticated the human —
an internal approvals service behind SSO, a Slack/ServiceNow integration, or a signed token carried
in the signal payload and verified in the workflow. The Temporal client credential authorises
*sending a signal*; it does not establish *who* sent it.

Concretely, the signal payload grows:

```ts
export const approveSignal = defineSignal<[{
  approved: boolean;
  reviewer: string;          // subject from the identity provider
  assertion: string;         // signed JWT proving the human authenticated
  approvedAt: string;
}]>('approve');
```

…and the workflow verifies the assertion in an activity before honouring it. Separation of duties
also belongs here: the person who filed the ticket should not be able to approve its change.

---

## Prompt injection, with permissions bypassed

Two facts that are individually reasonable and jointly dangerous:

- Issue title and body are interpolated into the agent's prompt (`{{ISSUE_TITLE}}`, `{{ISSUE_BODY}}`)
- The agent runs with `permissionMode: 'bypassPermissions'`, network access, and `GH_TOKEN`

In an enterprise, anyone who can file a ticket can put text in front of an agent that has bypassed
its permission checks. The same applies to repository content — a `README` or comment in a cloned
repo is untrusted input the moment an agent reads it.

The container bounds the blast radius: the agent cannot reach the host, and its work lands on a
branch nobody merges without review. Those are real controls, and they are why this is a manageable
risk rather than a disqualifying one. But they are not sufficient alone:

- **Egress allow-listing.** Default bridge networking gives the agent the whole internet. A
  compromised prompt plus open egress is an exfiltration path that no amount of payload discipline
  addresses. Use `docker({ network })` with an allow-list covering the model endpoint, your package
  registry, and your git host — nothing else. *This single control removes most of the risk.*
- **Scope the token.** `GH_TOKEN` should reach only the target repo, with push rights and nothing
  else. Never an org-wide PAT.
- **Treat ticket text as data, not instruction.** Delimit it explicitly in the prompt and say so.
- **Review the diff, not the summary.** The approval gate must show what changed. Approving on the
  strength of the agent's own self-report is approving the narrator.

---

## Supply chain

The agent can `npm install` inside the container, and does so routinely. That is a dependency
introduction path that bypasses whatever review your organisation applies to dependencies.

- Point the container at your internal registry mirror, not the public one.
- Fail the pipeline on lockfile changes the ticket did not call for, or require explicit review.
- Pin the agent image by digest, not `:latest` — two workers on a floating tag can run different
  agents, which quietly breaks reproducibility.

---

## Reproducibility and the audit record

Change-management controls generally want a change to be explicable years later. Today the history
records the branch, the SHAs, the agent's summary, and the approval. It does not record **which
model produced it**.

Add to the `runAgent` result and therefore to history: model identifier, agent CLI version, image
digest, prompt file hash. All are small, reference-shaped, and invariant-3 safe. Without them,
"why did the system make this change in March" has no answer once the model has been updated.

Related: **retention becomes a compliance parameter.** It is 30 days today. If event history *is*
the audit record, retention must match the applicable retention schedule, and you need an answer for
legal hold. If the required period exceeds what Temporal Cloud offers, export completed histories to
your own archive.

---

## Multi-tenancy and blast radius

Once more than one team uses the fleet:

- **Repo allow-listing.** `provisionWorkspace` clones whatever URL it is handed. In a shared service
  that is both an SSRF-adjacent surface and a data-boundary hole. Validate against a registry of
  approved repositories.
- **Namespace per business unit** where data boundaries differ, connected by Nexus rather than
  shared credentials.
- **Per-caller rate limits** so one large migration cannot starve everyone else.
- **Cost attribution.** Agent inference is the dominant cost and it is per-workflow. Tag it or the
  first large bill becomes an argument instead of a decision.

---

## Where the existing design already helps

Worth knowing what you do *not* have to build, because these are the parts that usually get retrofitted
painfully:

- **The audit trail is a byproduct, not a feature.** Every step, retry, approval, and failure is in
  event history because Temporal put it there. Nobody has to remember to log.
- **Payload discipline is enforced, not intended.** `assertPayloadSize` fails loudly at 64 KB; the
  `prose()` schema rejects code blocks in agent-authored text; `npm run audit` proves it against a
  real run — decoding base64 first, which naive checks miss.
- **Secrets never enter payloads.** They reach the container as env vars and are never returned from
  an activity. The audit script checks for their shapes anyway.
- **Human-in-the-loop is durable, not a timeout.** The gate can hold for days across deploys and
  worker restarts, verified by killing a worker mid-gate.
- **Isolation is real.** Non-root container, host-matched uid/gid, work confined to a branch nobody
  merges unreviewed.

---

## Suggested order

1. **Move inference in-boundary** (Bedrock/Vertex, or ZDR terms). Blocks review otherwise.
2. **Egress allow-list on the container.** One config change, removes most exfiltration risk.
3. **Authenticated approver identity.** Without it the audit trail does not carry its own weight.
4. **Bound concurrency, add workflow versioning, pre-build the bundle** — operational,
   not security, but they will bite first in practice. (See the operational findings in
   [`code-review-2026-08.md`](code-review-2026-08.md).)
5. **Provenance in history** (model, image digest, prompt hash) and a retention decision.
6. **Repo allow-listing and per-caller limits** before opening the queue beyond one team.

Items 1–3 are the ones that decide whether this is adoptable. Everything else is engineering.
