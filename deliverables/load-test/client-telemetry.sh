#!/usr/bin/env bash
#
# client-telemetry.sh - Sample load-gen client health during an SSE load run.
#
# Purpose: Prove the CLIENT (load-gen host) did NOT saturate during a test run.
# Samples every 2s: load-gen process CPU%, RSS mem, open FD count, and
# system-wide socket-state counts (ss -s). Appends to a CSV.
#
# Usage:
#   ./client-telemetry.sh <duration_seconds> [pid] [csv_path]
#
#   <duration_seconds>  How long to sample (required).
#   [pid]               PID of the load-gen process (k6/vegeta/hey/...).
#                       If omitted, auto-detects a known load-gen process;
#                       if none found, falls back to system-wide metrics.
#   [csv_path]          Output CSV (default: client-telemetry-<UTC-ts>.csv
#                       in this script's directory).
#
set -euo pipefail

DURATION="${1:-}"
PID_ARG="${2:-}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ -z "$DURATION" || ! "$DURATION" =~ ^[0-9]+$ ]]; then
  echo "ERROR: first arg <duration_seconds> is required and must be an integer." >&2
  echo "Usage: $0 <duration_seconds> [pid] [csv_path]" >&2
  exit 1
fi

TS="$(date -u +%Y%m%dT%H%M%SZ)"
CSV="${3:-$SCRIPT_DIR/client-telemetry-${TS}.csv}"

# Resolve the load-gen PID.
resolve_pid() {
  if [[ -n "$PID_ARG" ]]; then
    if [[ -d "/proc/$PID_ARG" ]]; then echo "$PID_ARG"; return; fi
    echo "" ; return
  fi
  local p
  for name in k6 vegeta hey wrk oha bombardier; do
    p="$(pgrep -x "$name" 2>/dev/null | head -n1 || true)"
    if [[ -n "$p" ]]; then echo "$p"; return; fi
  done
  echo ""  # none -> system-wide fallback
}

PID="$(resolve_pid)"
if [[ -n "$PID" ]]; then
  echo "client-telemetry: sampling PID=$PID for ${DURATION}s -> $CSV" >&2
else
  echo "client-telemetry: no load-gen PID found; system-wide mode for ${DURATION}s -> $CSV" >&2
fi

# CSV header (write only if file is new/empty).
if [[ ! -s "$CSV" ]]; then
  echo "timestamp_utc,pid,cpu_pct,mem_rss_kb,open_fds,sock_total,sock_estab,sock_timewait,sock_closewait" >> "$CSV"
fi

# Extract a value from `ss -s` "TCP:" line, e.g. estab/timewait/closewait counts.
ss_field() {
  # $1 = ss summary text, $2 = keyword (estab|timewait|closewait)
  awk -v k="$2" '
    /^TCP:/ {
      for (i=1;i<=NF;i++) if ($i==k) { gsub(/[(),]/,"",$(i-1)); print $(i-1); found=1 }
    }
    END { if (!found) print 0 }
  ' <<< "$1"
}

END_TS=$(( $(date +%s) + DURATION ))
while [[ "$(date +%s)" -lt "$END_TS" ]]; do
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

  if [[ -n "$PID" && -d "/proc/$PID" ]]; then
    read -r cpu mem <<< "$(ps -p "$PID" -o %cpu=,rss= 2>/dev/null | awk '{print $1" "$2}')"
    cpu="${cpu:-0}"; mem="${mem:-0}"
    fds="$(ls "/proc/$PID/fd" 2>/dev/null | wc -l)"
    pid_out="$PID"
  else
    # System-wide fallback: total CPU busy%, used mem, all sockets open.
    cpu="$(top -bn1 2>/dev/null | awk -F',' '/Cpu\(s\)/{for(i=1;i<=NF;i++) if($i ~ /id/){gsub(/[^0-9.]/,"",$i); printf "%.1f", 100-$i}}')"
    cpu="${cpu:-0}"
    mem="$(awk '/MemAvailable/{avail=$2} /MemTotal/{total=$2} END{print total-avail}' /proc/meminfo)"
    fds="$(awk '{print $1}' /proc/sys/fs/file-nr 2>/dev/null || echo 0)"
    pid_out="system"
  fi

  ss_sum="$(ss -s 2>/dev/null)"
  sock_total="$(awk '/^Total:/{print $2; found=1} END{if(!found) print 0}' <<< "$ss_sum")"
  sock_estab="$(ss_field "$ss_sum" estab)"
  sock_tw="$(ss_field "$ss_sum" timewait)"
  sock_cw="$(ss_field "$ss_sum" closewait)"

  echo "${now},${pid_out},${cpu},${mem},${fds},${sock_total},${sock_estab},${sock_tw},${sock_cw}" >> "$CSV"
  sleep 2
done

echo "client-telemetry: done. Rows written to $CSV" >&2
echo "$CSV"
