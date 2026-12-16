#!/usr/bin/env bash
# Stop the Agent Factory control plane that ./start-factory.sh started. (As a Kiro Crew app the control plane is
# stopped by disabling the app: its runs stand still meanwhile and are picked up when it is enabled again.)
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/factory-lib.sh"

if ! pid=$(factory_pid); then
  echo "control plane: not running"
  rm -f "$PID_FILE"
  exit 0
fi
echo "control plane: stopping (pid $pid)"
kill -TERM "$pid"
for _ in $(seq 1 60); do
  kill -0 "$pid" 2>/dev/null || { rm -f "$PID_FILE"; echo "control plane: stopped"; exit 0; }
  sleep 0.5
done
echo "control plane: did not stop in 30 s, killing" >&2
kill -KILL "$pid" 2>/dev/null || true
rm -f "$PID_FILE"
