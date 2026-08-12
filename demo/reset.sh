#!/usr/bin/env bash
# Return to a clean pre-demo state between takes.
#
# Does NOT rebuild the fleet — that takes ~4 minutes and you do not want to
# discover you need it mid-session. If segment 5 terminated a worker, run
# `WORKERS=2 ./deploy/aws/provision.sh` yourself and wait.
set -uo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

banner "RESET"
set -a; . ./.env 2>/dev/null; set +a

step "Closing open agent PRs on the fixture"
# Guard the parse: a malformed snippet here returns empty, which reads as
# "nothing open" and silently leaves stale PRs up during a take.
RAW=$(curl -sS -H "Authorization: Bearer $GH_TOKEN" \
  "https://api.github.com/repos/heinz-evil-inc/sdlc-personal/pulls?state=open")
OPEN=$(printf '%s' "$RAW" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s);console.log(a.map(p=>p.number).join(" "))})') || {
  bad "could not list PRs — check GH_TOKEN"; exit 1; }
if [ -z "$OPEN" ]; then
  ok "none open"
else
  for n in $OPEN; do
    curl -sS -X PATCH -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/vnd.github+json" \
      "https://api.github.com/repos/heinz-evil-inc/sdlc-personal/pulls/$n" \
      -d '{"state":"closed"}' >/dev/null && ok "closed #$n"
  done
fi

step "Verifying the seeded bug is still on main"
BUG=$(curl -sS -H "Authorization: Bearer $GH_TOKEN" \
  "https://api.github.com/repos/heinz-evil-inc/sdlc-personal/contents/src/money.js?ref=main" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      const c=Buffer.from(JSON.parse(s).content,"base64").toString();
      console.log(c.includes("length: ways }, () => base")?"present":"MISSING")})')
if [ "$BUG" = "present" ]; then ok "bug present — the agent has something to fix"
else bad "bug missing from main — the demo has no work to do"; fi

step "Fleet"
IDS=$(instances); COUNT=$(echo "$IDS" | wc -w | tr -d ' ')
if [ "$COUNT" -ge 2 ]; then ok "${COUNT} workers running"
else bad "only ${COUNT} worker(s) — run: WORKERS=2 ./deploy/aws/provision.sh (~4 min)"; fi

echo
note "Branches are workflow-scoped, so previous runs never collide with a retake."
echo
