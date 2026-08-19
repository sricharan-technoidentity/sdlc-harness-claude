#!/usr/bin/env bash
# Return to a clean pre-demo state between takes.
#
# Closes the agent's pull requests and confirms the seeded bug is still on main.
# Branches are workflow-scoped, so previous runs never collide with a retake —
# only the open PRs and a merged fix need undoing.
set -uo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_env

banner "RESET"

if [ -z "${GH_TOKEN:-}" ]; then bad "GH_TOKEN empty — cannot reach the fixture"; exit 1; fi

step "Closing open pull requests on ${FIXTURE}"
# Guard the parse: a malformed response here returns empty, which reads as
# "nothing open" and would silently leave stale PRs up during a take.
RAW=$(gh_api GET "/repos/${FIXTURE}/pulls?state=open")
OPEN=$(printf '%s' "$RAW" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  try{console.log(JSON.parse(s).map(p=>p.number).join(" "))}catch(e){process.exit(1)}})') || {
  bad "could not list pull requests — check GH_TOKEN"; exit 1; }

if [ -z "$OPEN" ]; then
  ok "none open"
else
  for n in $OPEN; do
    gh_api PATCH "/repos/${FIXTURE}/pulls/$n" '{"state":"closed"}' >/dev/null && ok "closed #$n"
  done
fi

step "Verifying the seeded bug is still on main"
BUG=$(gh_api GET "/repos/${FIXTURE}/contents/src/money.js?ref=main" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      try{const c=Buffer.from(JSON.parse(s).content,"base64").toString();
      console.log(c.includes("Math.floor(totalCents / ways)")?"present":"MISSING")}
      catch(e){console.log("UNREADABLE")}})')
case "$BUG" in
  present) ok "bug present — the agent has something to fix" ;;
  MISSING) bad "bug missing from main — a previous take was merged. Revert it on the
       fixture before recording; the demo has no work to do otherwise." ;;
  *)       bad "could not read src/money.js — check GH_TOKEN scope" ;;
esac

step "Local containers left behind"
LEFT=$("${CONTAINER_BIN:-podman}" ps -a --filter "label=sdlc.owner" --format "{{.ID}}" 2>/dev/null | wc -l | tr -d ' ')
if [ "$LEFT" = "0" ]; then
  ok "none"
else
  note "${LEFT} sdlc container(s) still present"
  note "The next worker boot reaps them by label — no action needed unless you are"
  note "short on disk."
fi

echo
