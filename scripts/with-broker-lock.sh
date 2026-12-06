#!/usr/bin/env bash
# Usage: scripts/with-broker-lock.sh [HOURS] -- COMMAND [ARGS...]
#
# Takes the AI-machine lock (scripts/broker-lock.sh), runs COMMAND, and lifts
# the lock when it exits, fails, or is interrupted. Use it for any run whose
# numbers depend on the shared inference ports: LLM-backed replays, arms,
# fold drift, resume probes, reranker and latency measurements.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
hours=12
if [[ "${1:-}" != "--" && -n "${1:-}" ]]; then hours="$1"; shift; fi
[[ "${1:-}" == "--" ]] || { echo "usage: $0 [HOURS] -- COMMAND [ARGS...]" >&2; exit 2; }
shift
[[ $# -gt 0 ]] || { echo "no command given" >&2; exit 2; }

if [[ "$("$here/broker-lock.sh" status 2>&1 | grep -c unlocked)" -lt 2 ]]; then
  echo "AI machine already locked by another run; not starting" >&2
  exit 3
fi
"$here/broker-lock.sh" on "$hours"
trap '"$here/broker-lock.sh" off' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
"$@"
