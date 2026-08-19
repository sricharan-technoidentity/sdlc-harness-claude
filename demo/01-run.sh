#!/usr/bin/env bash
# Issue -> pull request, with a durable human gate. The whole demo.
#
# Nothing here is simulated. The workflow runs on the local Temporal dev server,
# the agent runs in a Podman container, and the pull request that appears at the
# end is real.
set -uo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_env

LOG="${TMPDIR:-/tmp}/demo-run.log"; : > "$LOG"
ISSUE="${DEMO_ISSUE:-1}"
TITLE="${DEMO_TITLE:-splitAmount() drops remainder cents}"

banner "ISSUE -> PULL REQUEST"

step "The bug on main"
echo
echo "    splitAmount(totalCents, ways) must account for every cent."
echo "    It floors the division and discards the remainder:"
echo
echo "      const base = Math.floor(totalCents / ways);"
echo "      return Array.from({ length: ways }, () => base);"
echo
note "splitAmount(100, 3) returns [33,33,33] — one cent vanishes."
pause

step "Start the workflow"
( npm run start -- --issue "$ISSUE" --repo "$FIXTURE_URL" --title "$TITLE" > "$LOG" 2>&1 ) &

WFID=""
for _ in $(seq 1 20); do
  WFID=$(grep -oE 'issue-[0-9]+' "$LOG" | head -1); [ -n "$WFID" ] && break; sleep 2
done
[ -z "$WFID" ] && { bad "could not start — is the worker running?"; cat "$LOG"; exit 1; }
echo
grep -E '^started|^watch' "$LOG" | sed 's/^/    /'
echo
note "The client's job is done. Everything from here is durable server state."
echo "$WFID" > "${TMPDIR:-/tmp}/demo-wfid"

step "Live progress via the status Query"
# A Query reads workflow state without appending to history, so polling it is
# free. Signals are the opposite — every one is a permanent audit record.
LAST=""
for _ in $(seq 1 180); do
  S=$(wf_field "$WFID" stage)
  A=$(wf_field "$WFID" attempt)
  if [ "$S" != "$LAST" ] && [ -n "$S" ]; then
    printf "    [%s]  stage=%-18s attempt=%s\n" "$(date -u +%T)" "$S" "${A:-0}"
    LAST="$S"
  fi
  case "$S" in awaiting-approval|done|failed) break ;; esac
  sleep 2
done
echo
note "provisioning  clones the repo and cuts a worktree on agent/<workflowId>"
note "implementing  the Kiro CLI running inside a Podman container"
note "testing       the harness runs npm test and trusts the EXIT CODE,"
note "              not the agent's own claim that its tests pass"
pause

step "What the agent reported — a bounded payload, not a transcript"
npm run approve --silent -- --workflow-id "$WFID" --status 2>/dev/null | sed 's/^/    /'
pause

step "The workflow is parked, durably, waiting for a human"
echo
echo "    This gate can sit for 7 days. Across worker restarts. Across deploys."
echo "    It is not a process holding memory — it is durable state in Temporal."
echo
pause

step "Approve — this is a Temporal Signal, recorded in history"
npm run approve -- --workflow-id "$WFID" 2>&1 | grep -v '^>' | sed 's/^/    /'

for _ in $(seq 1 60); do
  S=$(wf_field "$WFID" stage)
  printf "    [%s]  stage=%s\n" "$(date -u +%T)" "$S"
  case "$S" in done|failed) break ;; esac
  sleep 5
done

echo
step "The pull request"
echo
open_prs | while read -r num url branch; do
  echo "    #${num}  ${url}"
  echo "    branch: ${branch}"
done
echo
note "Opened by gh running INSIDE the container — the token was never on this host."
note "The branch is agent/<workflowId>: the commits are the durable artifact,"
note "and the worktree they came from is just a cache."
echo
echo "    workflow id: $WFID"
echo
