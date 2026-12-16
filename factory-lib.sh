#!/usr/bin/env bash
# Shared by start-factory.sh / stop-factory.sh.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_DIR="$ROOT/run"
LOG_DIR="$ROOT/logs"
PID_FILE="$RUN_DIR/factory.pid"
mkdir -p "$RUN_DIR" "$LOG_DIR"

load_env() {
  if [[ ! -f $ROOT/set-env-factory.sh ]]; then
    echo "set-env-factory.sh is missing: run scripts/infra.sh deploy (or scripts/infra.sh env)" >&2
    exit 1
  fi
  # shellcheck disable=SC1091
  source "$ROOT/set-env-factory.sh"
  HOST="${AF_HOST:-0.0.0.0}"
  PORT="${AF_PORT:-8100}"
}

factory_pid() { # prints the pid when the control plane is running
  [[ -f $PID_FILE ]] || return 1
  local pid
  pid=$(<"$PID_FILE")
  kill -0 "$pid" 2>/dev/null || return 1
  tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -q 'factory.main:app' || return 1
  echo "$pid"
}
