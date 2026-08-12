#!/usr/bin/env bash
# Shared helpers for the demo scripts. Sourced, not run.
#
# Everything here exists to make the terminal legible on camera: wide banners so
# cuts are obvious, short lines that survive a large font, and no raw JSON blobs
# unless the JSON is the point.

export AWS_PROFILE="${PROFILE:-temporal-sumo-eval}"
export AWS_REGION="${REGION:-us-east-1}"
export NVM_DIR="$HOME/.nvm"
# shellcheck disable=SC1091
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1 && nvm use 22 >/dev/null 2>&1

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT" || exit 1

BLUE='\033[1;36m'; GREEN='\033[1;32m'; RED='\033[1;31m'; DIM='\033[2m'; OFF='\033[0m'

banner() { printf "\n${BLUE}%s${OFF}\n${BLUE}%s${OFF}\n\n" "── $1 ─────────────────────────────────────────────" ""; }
step()   { printf "${BLUE}▸${OFF} %s\n" "$1"; }
ok()     { printf "${GREEN}  ✓${OFF} %s\n" "$1"; }
bad()    { printf "${RED}  ✗${OFF} %s\n" "$1"; }
note()   { printf "${DIM}    %s${OFF}\n" "$1"; }
pause()  { [ -n "${DEMO_AUTO:-}" ] || { printf "\n${DIM}    [enter to continue]${OFF}"; read -r _; }; }

instances() {
  aws ec2 describe-instances \
    --filters "Name=tag:Stack,Values=sdlc-harness" "Name=instance-state-name,Values=running" \
    --query 'Reservations[].Instances[].InstanceId' --output text
}

# Send a shell snippet to instances. The parameter payload is built as real
# JSON via node rather than interpolated into `commands=[...]` — a remote script
# containing a double quote otherwise breaks the CLI's shorthand parser, which
# fails as an opaque "Expected: ','" and looks like the command itself is wrong.
_send() {
  local script="$1"; shift
  local tmp; tmp=$(mktemp)
  node -e 'require("fs").writeFileSync(process.argv[1],JSON.stringify({commands:[process.argv[2]]}))' \
    "$tmp" "$script"
  aws ssm send-command --instance-ids "$@" --document-name AWS-RunShellScript \
    --parameters "file://$tmp" --query Command.CommandId --output text 2>/dev/null
  rm -f "$tmp"
}

# Run a shell snippet on every worker; print each instance's output.
on_workers() {
  local script="$1" ids cid
  ids=$(instances)
  [ -z "$ids" ] && { bad "no running workers"; return 1; }
  # shellcheck disable=SC2086
  cid=$(_send "$script" $ids) || return 1
  [ -z "$cid" ] && { bad "send-command failed"; return 1; }
  sleep 9
  for id in $ids; do
    printf "${DIM}    %s${OFF}\n" "$id"
    aws ssm get-command-invocation --command-id "$cid" --instance-id "$id" \
      --query StandardOutputContent --output text 2>/dev/null | sed 's/^/      /'
  done
}

# Which instance is running an agent container right now?
holder_instance() {
  local ids cid out
  ids=$(instances); [ -z "$ids" ] && { echo ""; return; }
  # shellcheck disable=SC2086
  cid=$(_send 'docker ps --filter name=sandcastle- --format {{.Names}} | head -1' $ids) || { echo ""; return; }
  [ -z "$cid" ] && { echo ""; return; }
  sleep 9
  for id in $ids; do
    out=$(aws ssm get-command-invocation --command-id "$cid" --instance-id "$id" \
          --query StandardOutputContent --output text 2>/dev/null | tr -d '[:space:]')
    [ -n "$out" ] && { echo "$id"; return; }
  done
  echo ""
}

wf_field() {
  npm run approve --silent -- --workflow-id "$1" --status 2>/dev/null \
    | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
        const i=s.indexOf('{'); if(i<0){console.log('');return}
        try{console.log(JSON.parse(s.slice(i))['$2']??'')}catch(e){console.log('')}})"
}
