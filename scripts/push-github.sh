#!/usr/bin/env bash
# Push this repository (the factory's own source) to its GitHub repository under the configured owner. A repository
# that does not exist yet is created private; making it public is the owner's step on GitHub.
#
#   scripts/push-github.sh [repo-name]      default: kirocrew-app-agent-factory
#
# The token is read from SSM (/agent-factory/github/token, SecureString) for the duration of this script; it is never
# written to git config, the remote url or disk. Store it once with:
#   aws ssm put-parameter --region us-west-2 --name /agent-factory/github/token --type SecureString --overwrite --value 'ghp_...'
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck disable=SC1091
source ./set-env-factory.sh

NAME="${1:-kirocrew-app-agent-factory}"
OWNER="${AF_GITHUB_OWNER:?set-env-factory.sh does not define AF_GITHUB_OWNER}"
TOKEN="$(aws ssm get-parameter --region "$AF_REGION" --name "$AF_GITHUB_TOKEN_PARAM" --with-decryption \
  --query Parameter.Value --output text 2>/dev/null || true)"
if [[ -z "$TOKEN" ]]; then
  echo "no GitHub token in SSM ($AF_GITHUB_TOKEN_PARAM); see the header of this script" >&2
  exit 1
fi
export AF_GH_TOKEN="$TOKEN"
api() { curl -sS -o /tmp/af-gh.$$ -w '%{http_code}' -H "Authorization: Bearer $AF_GH_TOKEN" \
  -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' "$@"; }
trap 'rm -f /tmp/af-gh.$$' EXIT

code=$(api "https://api.github.com/repos/$OWNER/$NAME")
if [[ "$code" == 404 ]]; then
  login=$(curl -sS -H "Authorization: Bearer $AF_GH_TOKEN" https://api.github.com/user | jq -r '.login // empty')
  # GitHub names are case-insensitive (nocasematch rather than ${var,,}: macOS ships bash 3.2)
  path=$(shopt -s nocasematch; [[ "$login" == "$OWNER" ]] && echo "user/repos" || echo "orgs/$OWNER/repos")
  body=$(jq -nc --arg n "$NAME" '{name: $n, private: true, has_wiki: false, has_projects: false, auto_init: false,
    description: "AI-driven software factory: a lead + helper agent team, each agent in a Kiro Crew session of its own"}')
  code=$(api -X POST "https://api.github.com/$path" -d "$body")
  [[ "$code" == 201 ]] || { echo "creating $OWNER/$NAME failed: HTTP $code $(head -c 300 /tmp/af-gh.$$)" >&2; exit 1; }
  echo "created private repository $OWNER/$NAME"
elif [[ "$code" != 200 ]]; then
  echo "GitHub answered HTTP $code for $OWNER/$NAME: $(head -c 300 /tmp/af-gh.$$)" >&2
  exit 1
fi
visibility=$(jq -r .visibility /tmp/af-gh.$$)     # as it is now: what is pushed to a public repository is public at once

git -c credential.helper= \
    -c 'credential.helper=!f() { echo "username=x-access-token"; echo "password=$AF_GH_TOKEN"; }; f' \
    push "https://github.com/$OWNER/$NAME.git" HEAD:refs/heads/main
echo "pushed $(git rev-parse --short HEAD) to https://github.com/$OWNER/$NAME ($visibility)"
