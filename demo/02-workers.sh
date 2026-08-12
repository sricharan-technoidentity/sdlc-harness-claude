#!/usr/bin/env bash
# Segment 2 — two queues per worker, and why that is the whole trick.
set -uo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

banner "2. WORKERS AND QUEUES"

step "Each worker polls TWO task queues"
on_workers 'journalctl -u sdlc-worker --no-pager | grep -E "shared queue|pinned queue" | tail -2 | sed "s/.*sdlc-worker\[[0-9]*\]: //"'
echo
note "shared  sdlc-agents            — any worker may take this work"
note "pinned  sandbox-<host>-<pid>   — only THIS process polls it"
pause

step "Why the pinned queue exists"
echo
echo "    A sandbox is a running container plus a git worktree on ONE host's"
echo "    local disk. It cannot be serialized and handed to another worker."
echo
echo "    provisionWorkspace runs on the shared queue and returns its own"
echo "    pinned queue name. Every step after that is addressed to that queue,"
echo "    which is what keeps it landing on the process holding the worktree."
echo
note "Go's SDK ships a Sessions API for this. TypeScript has none — the pinned queue is it."
note "Two hosts, two distinct names. On one machine you can only ever vary the pid."
echo
