#!/usr/bin/env bash
# Preflight for the local demo. Run this BEFORE you hit record.
#
# Each check below has a specific on-camera failure it prevents. The expensive
# ones are the silent failures: an unauthenticated Kiro CLI does not error, it
# opens an interactive login and hangs, so a missing key looks like a slow agent
# for four hours rather than a misconfiguration in ten seconds.
set -uo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

banner "PREFLIGHT — local stack"
FAIL=0
fail() { bad "$1"; FAIL=1; }

step "Node and dependencies"
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
if [ "$NODE_MAJOR" -ge 22 ]; then ok "node $(node -v)"; else fail "node 22 required (found $(node -v 2>/dev/null || echo none)) — run: nvm use"; fi
if [ -d node_modules ]; then ok "node_modules present"; else fail "dependencies missing — run: npm install"; fi

step "Environment"
if [ -f .env ]; then ok ".env present"; else fail ".env missing — run: cp .env.example .env"; fi
load_env
# Presence only. Never print a token, and never print its length either — that
# is still information about the secret.
[ -n "${KIRO_API_KEY:-}" ] && ok "KIRO_API_KEY set" \
  || fail "KIRO_API_KEY empty — the agent will HANG on an interactive login, not fail"
[ -n "${GH_TOKEN:-}" ] && ok "GH_TOKEN set" \
  || fail "GH_TOKEN empty — the run cannot push or open a pull request"

step "Worktree filesystem"
WT="${WORKTREE_ROOT:-}"
case "$WT" in
  /mnt/[a-z]/*|[A-Za-z]:[\\/]*)
    fail "WORKTREE_ROOT=$WT is on a Windows filesystem — drvfs refuses chmod from a
       non-root uid, so git cannot commit inside the container and invariant 1 fails.
       Move it to a Linux-native path such as /home/\$USER/worktrees." ;;
  "") fail "WORKTREE_ROOT unset" ;;
  *)  ok "WORKTREE_ROOT=$WT is Linux-native" ;;
esac

step "Container engine"
BIN="${CONTAINER_BIN:-podman}"
if ! "$BIN" --version >/dev/null 2>&1; then
  fail "$BIN not on PATH"
elif "$BIN" info >/dev/null 2>&1; then
  ok "$("$BIN" --version) — machine reachable"
else
  # `podman --version` is answered by the CLI alone and exits 0 even when the
  # machine VM is down or its API socket never started. `podman info` actually
  # talks to the engine and exits 125 when it cannot. Checking the wrong one
  # passes preflight and then fails on the first container, mid-take.
  fail "$BIN is installed but the engine is unreachable.
       Try: podman machine start
       If it starts but still refuses, the socket inside the VM is not listening —
       podman machine stop && podman machine start, and check that systemd is
       healthy in the distro (podman.socket must be active)."
fi
if image_present; then
  ok "${AGENT_IMAGE:-sdlc-agent:latest} built"
else
  fail "${AGENT_IMAGE:-sdlc-agent:latest} not built — run: npm run image:build (~2 min first time)"
fi

step "Temporal"
if temporal_up; then
  ok "dev server reachable, both connection paths"
else
  fail "cannot reach Temporal — run: npm run temporal:dev (then npm run temporal:setup)"
fi

step "Worker"
# A started workflow with no worker polling sits in Running forever and looks
# like the agent is thinking. Cheaper to catch here than to explain live.
#
# Ask Temporal who is polling rather than looking for a local process: a process
# check is platform-specific (pgrep does not see the node process launched
# through npm on Windows) and would answer for the wrong host anyway. The queue
# either has a poller or it does not, and that is the thing that matters.
POLLERS=$(temporal task-queue describe \
  --task-queue "${TEMPORAL_TASK_QUEUE:-sdlc-agents}" \
  --namespace "${TEMPORAL_NAMESPACE:-sdlc}" \
  --address "${TEMPORAL_ADDRESS:-localhost:7233}" -o json 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      let n=0; try{n=(JSON.parse(s).pollers||[]).length}catch(e){}
      // String(): console.log of a bare number goes through util.inspect and
      // arrives wrapped in ANSI colour codes, which is not an integer to test.
      process.stdout.write(String(n))})')
if [ "${POLLERS:-0}" -gt 0 ]; then
  ok "${POLLERS} poller(s) on ${TEMPORAL_TASK_QUEUE:-sdlc-agents}"
else
  bad "no worker polling ${TEMPORAL_TASK_QUEUE:-sdlc-agents} — start one: npm run worker"
fi

step "Fixture — ${FIXTURE}"
if [ -n "${GH_TOKEN:-}" ]; then
  BUG=$(gh_api GET "/repos/${FIXTURE}/contents/src/money.js?ref=main" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
        try{const c=Buffer.from(JSON.parse(s).content,"base64").toString();
        console.log(c.includes("Math.floor(totalCents / ways)")?"present":"MISSING")}
        catch(e){console.log("UNREADABLE")}})')
  case "$BUG" in
    present)    ok "seeded bug still on main — the agent has something to fix" ;;
    MISSING)    fail "bug not on main — a previous take merged the fix; run ./demo/reset.sh" ;;
    UNREADABLE) fail "could not read the fixture — check GH_TOKEN scope" ;;
  esac

  COUNT=$(open_prs | wc -l | tr -d ' ')
  if [ "$COUNT" = "0" ]; then ok "no open pull requests"
  else bad "${COUNT} open pull request(s) — run ./demo/reset.sh for a clean take"; fi
fi

echo
if [ "$FAIL" = "0" ]; then
  printf "${GREEN}  READY TO RECORD${OFF}\n\n"
else
  printf "${RED}  NOT READY — fix the items above${OFF}\n\n"
  exit 1
fi
