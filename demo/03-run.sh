#!/usr/bin/env bash
# Segment 3 — issue to pull request, with a durable human gate.
set -uo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

REPO_URL="https://github.com/heinz-evil-inc/sdlc-personal"
LOG="${TMPDIR:-/tmp}/demo-run.log"; : > "$LOG"

banner "3. ISSUE -> PULL REQUEST"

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

step "Start the workflow (this machine is only a client)"
( npm run start -- --issue 1 --repo "$REPO_URL" \
    --title "splitAmount() drops remainder cents" > "$LOG" 2>&1 ) &

WFID=""
for _ in $(seq 1 20); do
  WFID=$(grep -oE 'issue-[0-9]+' "$LOG" | head -1); [ -n "$WFID" ] && break; sleep 2
done
[ -z "$WFID" ] && { bad "could not start"; cat "$LOG"; exit 1; }
echo
grep -E '^started|^watch' "$LOG" | sed 's/^/    /'
echo
note "The client's job is done. Everything from here runs on the fleet."
echo "$WFID" > "${TMPDIR:-/tmp}/demo-wfid"

step "Live progress via the status Query"
LAST=""
for _ in $(seq 1 90); do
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
note "provisioning  clones the PRIVATE repo, authenticated from Secrets Manager"
note "implementing  agent running inside the ECR container"
note "testing       harness runs npm test and trusts the EXIT CODE"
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

for _ in $(seq 1 40); do
  S=$(wf_field "$WFID" stage)
  printf "    [%s]  stage=%s\n" "$(date -u +%T)" "$S"
  case "$S" in done|failed) break ;; esac
  sleep 5
done
echo
step "The pull request"
set -a; . ./.env 2>/dev/null; set +a
curl -sS -H "Authorization: Bearer $GH_TOKEN" \
  "https://api.github.com/repos/heinz-evil-inc/sdlc-personal/pulls?state=open" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      JSON.parse(s).forEach(p=>console.log(`    #${p.number}  ${p.title}\n    ${p.html_url}\n    branch: ${p.head.ref}`))})'
echo
note "Opened by gh running INSIDE the sandbox — the token never exists on the host."
echo
echo "    workflow id: $WFID"
echo
