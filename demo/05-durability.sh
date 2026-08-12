#!/usr/bin/env bash
# Segment 5 — destroy the machine mid-run; the work still ships.
set -uo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

REPO_URL="https://github.com/heinz-evil-inc/sdlc-personal"
LOG="${TMPDIR:-/tmp}/demo-durability.log"; : > "$LOG"

banner "5. KILL THE MACHINE, KEEP THE WORK"

step "Start a run"
( npm run start -- --issue 1 --repo "$REPO_URL" \
    --title "splitAmount() drops remainder cents" > "$LOG" 2>&1 ) &
WFID=""
for _ in $(seq 1 20); do
  WFID=$(grep -oE 'issue-[0-9]+' "$LOG" | head -1); [ -n "$WFID" ] && break; sleep 2
done
[ -z "$WFID" ] && { bad "could not start"; cat "$LOG"; exit 1; }
echo "    workflow: $WFID"

step "Wait until an agent is genuinely mid-flight"
# Resolve the holder as soon as a container exists — which is during
# provisioning, before the agent starts. Discovering it only after
# stage=implementing costs a ~9s SSM round trip, and the agent can finish inside
# that window: the kill then lands on the publish step instead, and the recovery
# reads as `publishing -> implementing` on screen, which looks like the workflow
# running backwards. Correct behaviour, terrible narration.
HOLDER=""
for _ in $(seq 1 60); do
  S=$(wf_field "$WFID" stage)
  printf "    [%s]  stage=%-16s holder=%s\n" "$(date -u +%T)" "$S" "${HOLDER:-searching}"
  [ -z "$HOLDER" ] && HOLDER=$(holder_instance)
  [ "$S" = "implementing" ] && [ -n "$HOLDER" ] && break
  case "$S" in done|failed) bad "finished before we could kill it"; exit 1 ;; esac
  sleep 2
done
[ -z "$HOLDER" ] && { bad "no live sandbox found"; exit 1; }

echo
step "This instance holds the live sandbox"
aws ec2 describe-instances --instance-ids "$HOLDER" \
  --query 'Reservations[].Instances[].[InstanceId,PrivateDnsName]' --output text | sed 's/^/    /'
on_workers 'docker ps --filter name=sandcastle- --format "{{.Names}}  ({{.Status}})"'
pause

printf "\n${RED}    TERMINATING %s — not a graceful stop.${OFF}\n" "$HOLDER"
printf "${RED}    The EBS volume goes with it. The worktree is gone.${OFF}\n\n"
KILLED_AT=$(date -u +%T)
aws ec2 terminate-instances --instance-ids "$HOLDER" \
  --query 'TerminatingInstances[].[InstanceId,CurrentState.Name]' --output text | sed 's/^/    /'
echo
note "killed at ${KILLED_AT}"
echo

step "Recovery — narrate this as it happens"
echo
echo "    1. Heartbeats stop. Temporal cannot know the host is gone until they do."
echo "       heartbeatTimeout is 2 minutes — that is the dominant term."
echo "    2. The retry is addressed to a pinned queue with no poller,"
echo "       so the 60s scheduleToStartTimeout fires."
echo "    3. The surviving worker re-provisions FROM THE BRANCH."
echo
for _ in $(seq 1 90); do
  S=$(wf_field "$WFID" stage)
  printf "    [%s]  stage=%s\n" "$(date -u +%T)" "$S"
  case "$S" in
    awaiting-approval) ok "recovered on the surviving worker"; break ;;
    done|failed) break ;;
  esac
  sleep 8
done

echo
step "What the survivor logged"
# Scope to THIS workflow. A bare `tail -2` picks up provision lines from earlier
# runs and shows the wrong branch — which reads as the recovery having
# re-provisioned something unrelated.
on_workers "journalctl -u sdlc-worker --no-pager | grep -E 're-provisioning|${WFID}' | tail -3 | sed 's/.*sdlc-worker\[[0-9]*\]: //'"
note "It had never seen this repo — that clone was cold, from scratch."
pause

step "Approve and finish"
npm run approve -- --workflow-id "$WFID" 2>&1 | grep -v '^>' | sed 's/^/    /'
for _ in $(seq 1 40); do
  S=$(wf_field "$WFID" stage)
  printf "    [%s]  stage=%s\n" "$(date -u +%T)" "$S"
  case "$S" in done|failed) break ;; esac
  sleep 5
done

echo
step "The pull request — from a run whose machine we deleted"
# Show only THIS workflow's PR; earlier takes leave others open and the point is
# lost if the viewer has to work out which one is ours.
set -a; . ./.env 2>/dev/null; set +a
curl -sS -H "Authorization: Bearer $GH_TOKEN" \
  "https://api.github.com/repos/heinz-evil-inc/sdlc-personal/pulls?state=open" \
  | WFID="$WFID" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      const mine=JSON.parse(s).filter(p=>p.head.ref.includes(process.env.WFID));
      (mine.length?mine:[]).forEach(p=>console.log(`    #${p.number}  ${p.title}\n    ${p.html_url}\n    branch: ${p.head.ref}`));
      if(!mine.length) console.log("    (no PR for this workflow — check the run)")})'
echo
printf "${GREEN}    We destroyed the host mid-agent-run and lost minutes, not work.${OFF}\n"
note "Invariant 1: git is the durable store; the worktree is only a cache."
note "Every attempt commits to agent/<workflowId>, so losing a worker costs a checkout."
echo
note "NOTE: the fleet is down to one worker. Before another take:"
note "  WORKERS=2 ./deploy/aws/provision.sh"
echo
