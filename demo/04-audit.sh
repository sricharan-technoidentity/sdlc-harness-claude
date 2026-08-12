#!/usr/bin/env bash
# Segment 4 — what Temporal Cloud actually holds. The compliance segment.
set -uo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

WFID="${1:-$(cat "${TMPDIR:-/tmp}/demo-wfid" 2>/dev/null)}"
[ -z "$WFID" ] && { bad "usage: ./demo/04-audit.sh <workflow-id>"; exit 1; }

banner "4. WHAT LEAVES YOUR NETWORK"

step "The boundary"
echo
echo "    Workers run on your infrastructure. Temporal Cloud stores"
echo "    orchestration state and schedules work — it never runs your code,"
echo "    and it never sees your source."
echo
echo "    Activities return references:"
echo "      { branch, commitShas, exitCode, logPath, summary }"
echo
echo "    Full agent transcripts and diffs stay on the worker's disk."
echo
pause

step "Audit the entire event history of ${WFID}"
note "Temporal base64-encodes payload data. Grepping the raw JSON finds"
note "nothing and looks like a pass — this decodes everything first."
echo
npm run audit --silent -- "$WFID" 2>&1 | grep -v '^>' | sed 's/^/    /'
echo
note "Read the byte count out loud. A complete agent run — clone, agent, tests,"
note "human approval, PR — leaves a few kilobytes of references in Cloud."
note "The transcript, the diff and the source never left the worker."
echo
pause

step "Enforced, not merely intended"
echo
echo "    64 KB   cap on any activity result          assertPayloadSize()"
echo "    4 KB    cap on command output, keeps tail   tail()"
echo "    1 KB    cap on error detail strings         sanitiseDetails()"
echo "    reject  credentials embedded in a repo URL  assertNoEmbeddedCredentials()"
echo
note "That last one exists because it happened: a PAT reached Cloud inside a"
note "repo URL. A URL is a workflow INPUT, and inputs land in history exactly"
note "like results — the output-side guards never see them."
echo
