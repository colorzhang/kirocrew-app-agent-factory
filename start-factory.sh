#!/usr/bin/env bash
# Start the Agent Factory control plane (API + dashboard + orchestrator, one process) on this host, by itself:
# the dashboard, the history in this host's data directory and simulated runs. Real runs need a Kiro Crew gateway
# to run their agents' sessions on — the control plane as a Kiro Crew app backend (scripts/kirocrew-app.sh); started
# here it refuses them and says so.
# CloudFront fronts it (scripts/infra.sh); the origin port accepts CloudFront only, and the app also checks the
# CloudFront origin header and a login.
#
#   ./start-factory.sh [--no-build] [--restart]
#   ./start-factory.sh status
#
#   --no-build   skip `npm run build` (web/dist must already exist)
#   --restart    stop a running instance first.
#
# Logs: logs/factory.log. Pid: run/factory.pid. Stop with ./stop-factory.sh.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/factory-lib.sh"

BUILD=true
RESTART=false
for arg in "$@"; do
  case $arg in
    --no-build) BUILD=false ;;
    --restart) RESTART=true ;;
    status)
      load_env
      if pid=$(factory_pid); then echo "control plane: running (pid $pid) on $HOST:$PORT — ${AF_PUBLIC_URL:-}"; else echo "control plane: stopped"; fi
      exit 0 ;;
    -h | --help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "unknown argument: $arg (see --help)" >&2; exit 2 ;;
  esac
done

load_env
PY="$ROOT/.venv/bin/python"
[[ -x $PY ]] || { echo "missing virtualenv: uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -e ." >&2; exit 1; }

if pid=$(factory_pid); then
  if ! $RESTART; then echo "control plane already running (pid $pid); use --restart to replace it"; exit 0; fi
  "$ROOT/stop-factory.sh"
fi

if $BUILD; then
  echo "web: npm run build"
  (cd "$ROOT/web" && { [[ -d node_modules ]] || npm ci; } && npm run build 2>&1 | tail -n 4 | sed 's/^/  /')
fi
[[ -f $ROOT/web/dist/index.html ]] || { echo "web/dist is missing: run without --no-build" >&2; exit 1; }

echo "control plane: starting on $HOST:$PORT"
# --timeout-graceful-shutdown: an open dashboard holds an event stream that never ends; without a limit uvicorn waits for
# it for ever, stop-factory.sh kills the process after 30 s, and the shutdown that writes queued events and keyframes never runs.
setsid bash -c "echo \$\$ > '$PID_FILE'; cd '$ROOT' && exec '$PY' -m uvicorn factory.main:app --host '$HOST' --port '$PORT' \
  --log-level warning --no-server-header --timeout-keep-alive 75 --timeout-graceful-shutdown 10" >>"$LOG_DIR/factory.log" 2>&1 </dev/null &
for _ in $(seq 1 120); do
  if curl -fsS -o /dev/null --max-time 2 "http://127.0.0.1:$PORT/api/health" 2>/dev/null; then
    echo "control plane: up (pid $(<"$PID_FILE")) — ${AF_PUBLIC_URL:-http://127.0.0.1:$PORT}"
    exit 0
  fi
  factory_pid >/dev/null || break
  sleep 0.5
done
echo "control plane failed to come up; last log lines:" >&2
tail -n 30 "$LOG_DIR/factory.log" >&2
exit 1
