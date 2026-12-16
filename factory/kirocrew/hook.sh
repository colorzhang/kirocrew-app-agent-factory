#!/bin/sh
# The tool-call hook of the factory's agents (agents/worker.json: hooks.preToolUse, hooks.postToolUse). Kiro Crew runs
# it around every tool call of such a session, with the call as JSON on stdin:
#
#   hook.sh <endpoint file> pre    before the call: the control plane's real-time monitor decides whether it may run.
#                                  Exit 0: run it. Exit 2: refuse it, and what is written to stderr goes to the model.
#   hook.sh <endpoint file> post   after the call: the control plane records the result. Never refuses anything.
#
# Kiro Crew runs a tool whose hook crashed or timed out. So nothing here may fail open: when the control plane cannot
# be reached or does not answer with a verdict, the call is refused (exit 2), within this script's own time limit,
# which is shorter than the hook's (agents/worker.json: timeout_ms).
#
# The endpoint file is written by the control plane when it starts (factory/agentapi.py): its address on the loopback
# interface and the key its hook endpoint asks for, on one line.
endpoint="$1"
event="$2"
if [ "$event" = post ]; then refuse=0; limit=15; else refuse=2; limit=100; fi

url=""
key=""
if [ -r "$endpoint" ]; then
  read -r url key < "$endpoint"
fi
if [ -z "$url" ]; then
  echo "Agent Factory: the factory's control plane is not running, so this call could not be checked and was not run. Wait a minute and try again." >&2
  exit $refuse
fi

answer=$(curl -sS --max-time "$limit" -H "X-AF-Hook-Key: $key" -H "Content-Type: application/json" \
  --data-binary @- "$url/agent/hook/$event" 2>&1)
if [ $? -ne 0 ]; then
  echo "Agent Factory: the factory's control plane did not answer, so this call could not be checked and was not run. Wait a minute and try again." >&2
  exit $refuse
fi

case "$answer" in
  allow*)
    exit 0 ;;
  deny*)
    printf '%s\n' "$answer" | sed '1d' >&2
    exit 2 ;;
  *)
    echo "Agent Factory: the factory's control plane gave no verdict on this call, so it was not run. Wait a minute and try again." >&2
    exit $refuse ;;
esac
