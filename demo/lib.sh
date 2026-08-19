#!/usr/bin/env bash
# Shared helpers for the demo scripts. Sourced, not run.
#
# Everything here exists to make the terminal legible on camera: wide banners so
# cuts are obvious, short lines that survive a large font, and no raw JSON blobs
# unless the JSON is the point.
#
# This suite drives the LOCAL stack — Podman, the Kiro CLI, and a Temporal dev
# server on this machine. There is no fleet to address and no cloud to reach.

# Only reach for nvm if the node already on PATH is too old. Sourcing nvm.sh
# activates nvm's DEFAULT version, so an unconditional switch can downgrade a
# perfectly good ambient node (v24 -> v18) when the pinned version is not
# installed — and `nvm use` failing leaves that downgrade in place.
if [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -lt 22 ]; then
  export NVM_DIR="$HOME/.nvm"
  # shellcheck disable=SC1091
  [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1 && nvm use >/dev/null 2>&1
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT" || exit 1

# The fixture the agent works on. Override to demo against your own repo.
FIXTURE="${FIXTURE_REPO:-heinz-evil-inc/sdlc-personal}"
FIXTURE_URL="https://github.com/${FIXTURE}"

BLUE='\033[1;36m'; GREEN='\033[1;32m'; RED='\033[1;31m'; DIM='\033[2m'; OFF='\033[0m'

banner() { printf "\n${BLUE}%s${OFF}\n\n" "── $1 ─────────────────────────────────────────────"; }
step()   { printf "${BLUE}▸${OFF} %s\n" "$1"; }
ok()     { printf "${GREEN}  ✓${OFF} %s\n" "$1"; }
bad()    { printf "${RED}  ✗${OFF} %s\n" "$1"; }
note()   { printf "${DIM}    %s${OFF}\n" "$1"; }
pause()  { [ -n "${DEMO_AUTO:-}" ] || { printf "\n${DIM}    [enter to continue]${OFF}"; read -r _; }; }

# Load .env without echoing it. Every script needs GH_TOKEN and KIRO_API_KEY.
load_env() { set -a; . ./.env 2>/dev/null; set +a; }

# Read one field out of the live status Query. Returns empty on any failure,
# so callers must treat empty as "not known yet" rather than as a value.
wf_field() {
  npm run approve --silent -- --workflow-id "$1" --status 2>/dev/null \
    | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
        const i=s.indexOf('{'); if(i<0){console.log('');return}
        try{console.log(JSON.parse(s.slice(i))['$2']??'')}catch(e){console.log('')}})"
}

# GitHub REST, authenticated from GH_TOKEN. Used only by the demo scripts on the
# HOST for setup and verification — the run itself opens its PR from inside the
# container, which is the whole point of the token never being on this machine.
gh_api() {
  local method="$1" path="$2" body="${3:-}"
  if [ -n "$body" ]; then
    curl -sS -X "$method" -H "Authorization: Bearer $GH_TOKEN" \
      -H "Accept: application/vnd.github+json" \
      "https://api.github.com${path}" -d "$body"
  else
    curl -sS -X "$method" -H "Authorization: Bearer $GH_TOKEN" \
      -H "Accept: application/vnd.github+json" \
      "https://api.github.com${path}"
  fi
}

# Open pull requests on the fixture, as "<number> <url> <branch>" lines.
open_prs() {
  gh_api GET "/repos/${FIXTURE}/pulls?state=open" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
        try{JSON.parse(s).forEach(p=>console.log(`${p.number} ${p.html_url} ${p.head.ref}`))}catch(e){}})'
}

# Is the Temporal dev server answering on the configured address?
temporal_up() { npm run check:connection >/dev/null 2>&1; }

# Has the agent image been built?
image_present() {
  local img="${AGENT_IMAGE:-sdlc-agent:latest}"
  "${CONTAINER_BIN:-podman}" image exists "$img" 2>/dev/null
}
