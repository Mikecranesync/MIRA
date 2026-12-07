#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 || ( "$1" != baseline && "$1" != tuned ) ]]; then
  echo "Usage: bash prepare.sh baseline|tuned NEW_SNAPSHOT_DIRECTORY" >&2
  exit 2
fi

tool_dir=$(cd "$(dirname "$0")" && pwd)
repo_dir=$(git -C "$tool_dir" rev-parse --show-toplevel)
source_head=1ff58133fbe0f14b8e13e9f85001b248e801111d
snapshot=$2
mkdir "$snapshot"

git -C "$repo_dir" archive "$source_head" \
  mira-mobile/src/offline \
  mira-mobile/src/api/client.ts \
  mira-mobile/src/plugins/local-llm.ts \
  mira-mobile/src/plugins/local-llm-contract.ts \
  mira-mobile/src/plugins/local-llm-web.ts |
  tar -x -C "$snapshot"

if [[ "$1" == tuned ]]; then
  (
    cd "$snapshot"
    git apply --no-index --check "$tool_dir/grounding-tuning.patch" "$tool_dir/safety-followup.patch"
    git apply --no-index "$tool_dir/grounding-tuning.patch" "$tool_dir/safety-followup.patch"
  )
fi
