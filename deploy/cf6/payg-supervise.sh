#!/usr/bin/env bash
# Task 015 CF-6a: supervisor for the persistent MOCK runtime on a WSL2 host WITHOUT systemd
# (docs/operations/cf6a-local-runtime.md §4, option B). With systemd, use payg-demo.service instead.
#
#   PAYG_RUNTIME_DIR=/abs/path deploy/cf6/payg-supervise.sh
#
# Loop: MOCK preflight → payg:serve → on a crash, restart with backoff.
#   preflight/serve exit 3 or 5 (safety refusal, or the dashboard did not answer MOCK): STOP and exit
#     with that code. A safety refusal is never retried; the owner must look (logs, preflight output).
#   exit 75 (only transient refusals: a port still in use, a runtime still stopping): retry in 5 s.
#   any other exit (a child died, start failed, serve killed): restart; the delay doubles from 5 s to
#     300 s while runs keep failing within 60 s, and resets after a run that lasted longer.
# SIGTERM / SIGINT / SIGHUP: stop payg:serve (it stops every child, state is kept) and exit 0.
#
# Environment: PAYG_RUNTIME_DIR (required), PAYG_RUNTIME_CONFIG (optional, tests only),
# PAYG_SUPERVISOR_LOG (optional: append all output to this file, created 0600). Nothing secret is
# read, written or passed: payg:serve builds every child environment from scratch.
set -u
umask 077

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
: "${PAYG_RUNTIME_DIR:?PAYG_RUNTIME_DIR is required (absolute path outside the checkout)}"
if [ -n "${PAYG_SUPERVISOR_LOG:-}" ]; then
  exec >>"$PAYG_SUPERVISOR_LOG" 2>&1
fi
NODE_ARGS=(--no-warnings=ExperimentalWarning --import tsx)
cd "$REPO" || exit 1

log() { printf '{"t":"%s","event":"payg.supervisor","%s":"%s","detail":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "${3:-}"; }

child=0
stopping=0
on_signal() {
  stopping=1
  if [ "$child" -gt 0 ]; then kill -TERM "$child" 2>/dev/null; fi
}
trap on_signal TERM INT HUP

delay=5
log state started "pid $$ repo $REPO"
while [ "$stopping" -eq 0 ]; do
  node "${NODE_ARGS[@]}" apps/e2e/src/cf6/preflight-main.ts &
  child=$!
  wait "$child"
  rc=$?
  child=0
  [ "$stopping" -eq 1 ] && break
  if [ "$rc" -eq 75 ]; then
    log state waiting "transient preflight refusal; retry in 5 s"
    sleep 5 &
    child=$!
    wait "$child"
    child=0
    continue
  elif [ "$rc" -ne 0 ]; then
    log state refused "preflight exit $rc: not starting, supervisor stops (owner action needed)"
    exit "$rc"
  fi

  started=$(date +%s)
  node "${NODE_ARGS[@]}" apps/e2e/src/cf6/serve-main.ts &
  child=$!
  log state serving "payg:serve pid $child"
  wait "$child"
  rc=$?
  # wait returns early when a trapped signal arrives; wait again for the real exit status.
  while kill -0 "$child" 2>/dev/null; do
    wait "$child"
    rc=$?
  done
  child=0
  [ "$stopping" -eq 1 ] && break
  case "$rc" in
    3 | 5)
      log state refused "payg:serve exit $rc (safety refusal or non-MOCK dashboard): supervisor stops"
      exit "$rc"
      ;;
    75) delay=5 ;;
    *)
      if [ $(($(date +%s) - started)) -ge 60 ]; then delay=5; fi
      ;;
  esac
  log state restarting "payg:serve exit $rc; restart in ${delay} s"
  sleep "$delay" &
  child=$!
  wait "$child"
  child=0
  [ "$rc" -ne 75 ] && delay=$((delay * 2 > 300 ? 300 : delay * 2))
done
log state stopped "signal"
exit 0
