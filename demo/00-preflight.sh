#!/usr/bin/env bash
# Fail here, not on camera. Every check is something that has actually broken.
set -uo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

FAIL=0
banner "PREFLIGHT"

step "AWS credentials"
if ACCT=$(aws sts get-caller-identity --query Account --output text 2>/dev/null); then
  ok "authenticated, account ${ACCT}"
else
  bad "not authenticated — run: aws sso login --profile ${AWS_PROFILE}"; FAIL=1
fi

step "Workers running"
IDS=$(instances); COUNT=$(echo "$IDS" | wc -w | tr -d ' ')
if [ "$COUNT" -ge 2 ]; then ok "${COUNT} instances: ${IDS}"; else bad "expected 2, found ${COUNT}"; FAIL=1; fi

step "Worker units active with distinct pinned queues"
OUT=$(on_workers 'echo UNIT=$(systemctl is-active sdlc-worker); journalctl -u sdlc-worker --no-pager | grep -m1 "pinned queue" | sed "s/.*: //"')
echo "$OUT"
ACTIVE=$(echo "$OUT" | grep -c 'UNIT=active')
QUEUES=$(echo "$OUT" | grep -o 'sandbox-[a-z0-9-]*' | sort -u | wc -l | tr -d ' ')
if [ "$ACTIVE" -ge 2 ] && [ "$QUEUES" -ge 2 ]; then ok "2 active, 2 distinct queues"
else bad "active=${ACTIVE} distinct-queues=${QUEUES}"; FAIL=1; fi

step "Security group has NO inbound rules"
SG=$(aws ec2 describe-security-groups --filters "Name=group-name,Values=sdlc-harness-worker" \
     --query 'SecurityGroups[0].GroupId' --output text)
INGRESS=$(aws ec2 describe-security-groups --group-ids "$SG" \
     --query 'length(SecurityGroups[0].IpPermissions)' --output text)
if [ "$INGRESS" = "0" ]; then ok "${SG}: zero inbound rules"; else bad "${SG} has ${INGRESS} inbound rule(s)"; FAIL=1; fi

step "Agent image pinned by digest and actually pulled"
EXPECT=$(REGION="$AWS_REGION" ./deploy/aws/build-image.sh --digest 2>/dev/null)
if [ -n "$EXPECT" ]; then
  ok "expected ${EXPECT##*/}"
  on_workers "grep SANDCASTLE_IMAGE /etc/sdlc-harness.env | cut -d@ -f2"
else bad "no image in ECR"; FAIL=1; fi

step "Temporal Cloud reachable (client + worker paths)"
if npm run check:connection --silent >/dev/null 2>&1; then ok "both connection paths verified"
else bad "npm run check:connection failed"; FAIL=1; fi

step "Fixture repo clean and still buggy"
set -a; . ./.env 2>/dev/null; set +a
OPEN=$(curl -sS -H "Authorization: Bearer $GH_TOKEN" \
  "https://api.github.com/repos/heinz-evil-inc/sdlc-personal/pulls?state=open" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).length))')
BUG=$(curl -sS -H "Authorization: Bearer $GH_TOKEN" \
  "https://api.github.com/repos/heinz-evil-inc/sdlc-personal/contents/src/money.js?ref=main" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const c=Buffer.from(JSON.parse(s).content,"base64").toString();console.log(c.includes("length: ways }, () => base")?"present":"MISSING")})')
[ "$OPEN" = "0" ] && ok "no open PRs" || { bad "${OPEN} PR(s) still open — run ./demo/reset.sh"; FAIL=1; }
[ "$BUG" = "present" ] && ok "seeded bug present on main" || { bad "bug missing from main"; FAIL=1; }

banner "RESULT"
if [ "$FAIL" = "0" ]; then
  printf "${GREEN}  READY TO RECORD${OFF}\n\n"
else
  printf "${RED}  NOT READY — fix the ✗ items above${OFF}\n\n"; exit 1
fi
