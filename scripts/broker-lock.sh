#!/usr/bin/env bash
# Usage: scripts/broker-lock.sh on [HOURS] | off | status
#
# Reserves the AI machine's inference ports (broker, reranker, embedding) for
# eval runs on this host while an experiment measures them. On the AI machine,
# every source but this host is rejected; on this host, the live daemon
# (agentmemory.service) is rejected. Both sides expire after HOURS (default 12)
# in case the lock is never lifted. `on` takes no lock unless both sides and
# their expiry are in place.
set -euo pipefail

PORTS="4010, 9202, 9203"
TABLE="eval_lock"
EXPIRY_UNIT="eval-lock-expiry"
LIVE_UNIT="agentmemory.service"
LIVE_CGROUP="user.slice/user-$(id -u).slice/user@$(id -u).service/app.slice/$LIVE_UNIT"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
RELOCK_DROPIN="$XDG_RUNTIME_DIR/systemd/user/$LIVE_UNIT.d/eval-lock.conf"
RELOCK_SCRIPT="$XDG_RUNTIME_DIR/eval-lock/broker-lock.sh"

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

live_daemon_rule() {
  echo "ip daddr $ai_host tcp dport { $PORTS } socket cgroupv2 level 5 \"$LIVE_CGROUP\" reject with tcp reset"
}

lock_local() {
  sudo nft -f - <<EOF
table inet $TABLE
delete table inet $TABLE
table inet $TABLE {
  chain output {
    type filter hook output priority 0; policy accept;
    $(live_daemon_rule)
  }
}
EOF
}

# One nft transaction: if `off` or the expiry deleted the table, it fails whole
# and creates nothing.
relock_local() {
  sudo nft -f - <<EOF
flush chain inet $TABLE output
add rule inet $TABLE output $(live_daemon_rule)
EOF
}

relock_on_restart() {
  mkdir -p "$(dirname "$RELOCK_DROPIN")" "$(dirname "$RELOCK_SCRIPT")" &&
    install -m 755 "$0" "$RELOCK_SCRIPT" &&
    printf '[Service]\nExecStartPost=-%s relock-local\n' "$RELOCK_SCRIPT" >"$RELOCK_DROPIN" &&
    systemctl --user daemon-reload
}

drop_relock() {
  rm -f "$RELOCK_DROPIN" "$RELOCK_SCRIPT" || true
  systemctl --user daemon-reload 2>/dev/null || true
}

arm_expiry() {
  local hours=$1
  local clear="systemctl stop $EXPIRY_UNIT.timer 2>/dev/null; systemctl reset-failed $EXPIRY_UNIT.service $EXPIRY_UNIT.timer 2>/dev/null; true"
  local arm=(systemd-run --quiet --collect "--unit=$EXPIRY_UNIT" "--on-active=${hours}h" nft delete table inet "$TABLE")
  ssh "$ai_host" "sudo bash -c '$clear' && sudo ${arm[*]}" &&
    sudo bash -c "$clear" &&
    sudo "${arm[@]}"
}

unlock() {
  drop_relock
  ssh "$ai_host" "sudo nft delete table inet $TABLE 2>/dev/null; sudo systemctl stop $EXPIRY_UNIT.timer 2>/dev/null" || true
  sudo nft delete table inet "$TABLE" 2>/dev/null || true
  sudo systemctl stop "$EXPIRY_UNIT.timer" 2>/dev/null || true
}

status() {
  echo "AI machine $ai_host:"
  ssh "$ai_host" "sudo nft list table inet $TABLE 2>/dev/null | grep -E 'reject' || echo '  unlocked'; systemctl list-timers $EXPIRY_UNIT.timer --no-legend 2>/dev/null"
  echo "This host $eval_host:"
  sudo nft list table inet "$TABLE" 2>/dev/null | grep -E 'reject' || echo '  unlocked'
}

case "${1:-}" in
  on)
    hours="${2:-12}"
    if ! [[ $hours =~ ^[1-9][0-9]*$ ]]; then
      echo "HOURS must be a whole number of hours, got '$hours'" >&2
      exit 2
    fi
    if ! { lock_remote && lock_local && relock_on_restart && arm_expiry "$hours"; }; then
      unlock
      echo "lock setup failed (is $LIVE_UNIT running?); attempted cleanup on both hosts" >&2
      exit 1
    fi
    status
    ;;
  relock-local)
    if sudo nft list table inet "$TABLE" >/dev/null 2>&1; then relock_local; fi
    ;;
  off) unlock; status ;;
  status) status ;;
  *) sed -n '2,9p' "$0" >&2; exit 2 ;;
esac
