#!/usr/bin/env bash
# The Agent Factory as a Kiro Crew app (app.json): build the two web bundles it ships, then install, update or pack it.
#
#   scripts/kirocrew-app.sh build       build web/ (the dashboard the backend serves) and ui/ (the Kiro Crew page)
#   scripts/kirocrew-app.sh install     build, then kirocrew app install <this checkout>
#   scripts/kirocrew-app.sh update      build, then kirocrew app update agent-factory --source <this checkout>
#   scripts/kirocrew-app.sh pack        build, then write dist/agent-factory-<version>.tar.gz for other machines
#   scripts/kirocrew-app.sh pack demo   the same with this factory's runs in it: dist/agent-factory-<version>-demo.tar.gz
#
# An install copies this checkout (without node_modules, .venv and .git) to ~/.kiro/crew/apps/agent-factory. The app's
# data directory is data/ in there: an update leaves it alone, and a first install starts it from the source's data/
# when the source has one.
# Turning it on is the owner's step: Dashboard → Apps → Library → Agent Factory → Enable, and trust the app there.
# Configure it with `kirocrew app config agent-factory set <key> <value>` (README, "As a Kiro Crew app").
#
# Kiro Crew approves the app's agent tools (app.json `agentTools`, the Operator's tools) one by one: a new tool, or one
# whose title, description or input schema changed, stays off until the owner approves it on the app's page. After an
# install or update this script names the ones that are waiting.
#
# A pack is what someone else installs the app from, without this checkout or Node: they unpack it and run
# `kirocrew app install <the folder>` (a later version: `kirocrew app update agent-factory --source <the folder>`).
# It holds what the app runs on (PACK below) and nothing of this machine: no set-env-factory.sh, data/ or logs/.
# `pack demo` adds a data/ to that: a snapshot of this factory's history (`python -m factory snapshot`, which says what
# it takes and what it leaves behind) — the runs that have ended, for the other side to look at in demo mode. It is
# taken from the installed app's data directory, or from $AF_DATA_DIR, with the control plane running or not.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

build() {
  for dir in web ui; do
    echo "$dir: npm run build"
    (cd "$ROOT/$dir" && { [[ -d node_modules ]] || npm ci --no-audit --no-fund; } && npm run build 2>&1 | tail -n 3 | sed 's/^/  /')
  done
}

# stdin: `kirocrew app info`. Prints the agent tools that wait for the owner's approval, if there are any.
waiting_tools() {
  python3 -c '
import json, sys
text = sys.stdin.read()
try:
    grant = json.loads(text[text.index("{"):]).get("agentToolsGrant") or {}
except (ValueError, AttributeError):
    sys.exit(0)
names = [str(row.get("name")) for row in grant.get("staged") or [] if isinstance(row, dict)]
if names:
    print("%d agent tool(s) wait for your approval - the Operator is without them until then: %s" % (len(names), ", ".join(names)))
    print("  approve them on the app page: Dashboard → Apps → Agent Factory (/apps/detail/agent-factory)")
'
}

report() {
  kirocrew app info agent-factory 2>/dev/null | waiting_tools || true
}

# What the app runs on: the manifest and what it names, the backend, the two built bundles (not their sources), docs
# (the README in both languages and the screenshot it shows) — and the LICENSE, which has to go with every copy.
PACK=(app.json LICENSE requirements.txt README.md README.zh-CN.md guide/kirocrew-app-agent-factory.png docs assets
      agents skills factory ui/icon.svg ui/dist web/dist)

# pack [demo]
pack() {
  local name stage data py="$ROOT/.venv/bin/python"
  name="agent-factory-$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["version"])' "$ROOT/app.json")"
  name="$name${1:+-$1}"
  stage="$(mktemp -d)"
  trap "rm -rf '$stage'" EXIT
  mkdir -p "$ROOT/dist" "$stage/$name"
  # macOS: without these its tar adds a ._ file and attribute headers for every file that has extended attributes
  export COPYFILE_DISABLE=1
  tar -cf - --no-xattrs --exclude __pycache__ --exclude .DS_Store -C "$ROOT" "${PACK[@]}" | tar -xf - -C "$stage/$name"
  if [[ -n ${1:-} ]]; then
    data="${AF_DATA_DIR:-${KIROCREW_HOME:-$HOME/.kiro/crew}/apps/agent-factory/data}"
    [[ -x $py ]] || {
      echo "missing virtualenv: uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -e ." >&2
      exit 1
    }
    echo "data: a snapshot of $data"
    (cd "$ROOT" && AF_DATA_DIR="$data" "$py" -m factory snapshot "$stage/$name/data") | sed 's/^/  /'
  fi
  tar -czf "$ROOT/dist/$name.tar.gz" --no-xattrs -C "$stage" "$name"
  echo "packed $ROOT/dist/$name.tar.gz"
  echo "  to install it: tar -xzf $name.tar.gz && kirocrew app install ./$name"
  [[ -z ${1:-} ]] || echo "  it holds those runs' conversations and repositories: hand it to people who may see them"
}

usage() {
  sed -n '2,25p' "$0"
  exit 2
}

case "${1:-}" in
  build) build ;;
  install) build; kirocrew app install "$ROOT"; report ;;
  update) build; kirocrew app update agent-factory --source "$ROOT"; report ;;
  pack) [[ -z ${2:-} || $2 == demo ]] || usage; build; pack "${2:-}" ;;
  *) usage ;;
esac
