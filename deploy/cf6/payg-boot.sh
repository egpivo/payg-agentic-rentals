#!/usr/bin/env bash
# Task 015 CF-6a: boot entry for option B (WSL2 without systemd), started by the Windows scheduled
# task in docs/operations/cf6a-local-runtime.md §4.3. Sets the defaults and hands over to the supervisor,
# which stays in the foreground (and so also keeps the WSL distro running).
#   PAYG_RUNTIME_DIR     default $HOME/.local/state/payg-demo
#   PAYG_SUPERVISOR_LOG  default $HOME/.local/state/payg-supervise.log (outside the runtime directory)
set -u
umask 077
export PAYG_RUNTIME_DIR="${PAYG_RUNTIME_DIR:-$HOME/.local/state/payg-demo}"
parent="$(dirname "$PAYG_RUNTIME_DIR")"
mkdir -p "$parent" && chmod 700 "$parent"
export PAYG_SUPERVISOR_LOG="${PAYG_SUPERVISOR_LOG:-$parent/payg-supervise.log}"
exec "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/payg-supervise.sh"
