#!/usr/bin/env bash
# Usage: scripts/broker-lock.sh on [HOURS] | off | status
#
# Reserves the AI machine's inference ports (broker, reranker, embedding) for
# eval runs on this host while an experiment measures them. On the AI machine,
# every source but this host is rejected; on this host, the live daemon
# (agentmemory.service) is rejected, so only eval sandboxes reach the AI machine.
# Both sides expire after HOURS (default 12) in case the lock is never lifted.
set -euo pipefail

PORTS="4010, 9202, 9203"
TABLE="eval_lock"
LIVE_CGROUP="user.slice/user-1000.slice/user@1000.service/app.slice/agentmemory.service"

ai_host=$(grep -E '^OPENAI_BASE_URL=' "$HOME/.agentmemory/.env" | sed -E 's#^[^/]*//([^:/]+).*#\1#')
eval_host=$(ip -4 route get "$ai_host" | grep -oP 'src \K[0-9.]+')

lock_remote() {
  ssh "$ai_host" sudo nft -f - <<EOF
table inet $TABLE
delete table inet $TABLE
table inet $TABLE {
  chain forward {
    type filter hook forward priority -10; policy accept;
    ct direction original ct original proto-dst { $PORTS } ip saddr != { $eval_host, $ai_host, 127.0.0.0/8 } reject with tcp reset
  }
  chain input {
    type filter hook input priority -10; policy accept;
    tcp dport { $PORTS } ip saddr != { $eval_host, $ai_host, 127.0.0.0/8 } reject with tcp reset
  }
}
EOF
}

lock_local() {
  sudo nft -f - <<EOF
table inet $TABLE
delete table inet $TABLE
table inet $TABLE {
  chain output {
    type filter hook output priority 0; policy accept;
    ip daddr $ai_host tcp dport { $PORTS } socket cgroupv2 level 5 "$LIVE_CGROUP" reject with tcp reset
  }
}
EOF
}

arm_expiry() {
  local hours=$1
  ssh "$ai_host" "sudo systemctl stop eval-lock-expiry.timer 2>/dev/null; sudo systemd-run --quiet --unit=eval-lock-expiry --on-active=${hours}h nft delete table inet $TABLE"
  sudo systemctl stop eval-lock-expiry.timer 2>/dev/null || true
  sudo systemd-run --quiet --unit=eval-lock-expiry --on-active="${hours}h" nft delete table inet "$TABLE"
}

unlock() {
  ssh "$ai_host" "sudo nft delete table inet $TABLE 2>/dev/null; sudo systemctl stop eval-lock-expiry.timer 2>/dev/null" || true
  sudo nft delete table inet "$TABLE" 2>/dev/null || true
  sudo systemctl stop eval-lock-expiry.timer 2>/dev/null || true
}

status() {
  echo "AI machine $ai_host:"
  ssh "$ai_host" "sudo nft list table inet $TABLE 2>/dev/null | grep -E 'reject' || echo '  unlocked'; systemctl list-timers eval-lock-expiry.timer --no-legend 2>/dev/null"
  echo "This host $eval_host:"
  sudo nft list table inet "$TABLE" 2>/dev/null | grep -E 'reject' || echo '  unlocked'
}

case "${1:-}" in
  on)
    lock_remote
    if ! lock_local; then
      unlock
      echo "local rule failed (is agentmemory.service running?); lock not taken" >&2
      exit 1
    fi
    arm_expiry "${2:-12}"
    status
    ;;
  off) unlock; status ;;
  status) status ;;
  *) sed -n '2,9p' "$0" >&2; exit 2 ;;
esac
