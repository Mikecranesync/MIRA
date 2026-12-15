#!/usr/bin/env bash
# Run the full staging customer journey against one already completed deploy.
set -euo pipefail
umask 077
if [[ $# != 3 || ! "$1" =~ ^[0-9a-f]{40}$ || ! "$2" =~ ^[1-9][0-9]*$ ]]; then
  echo "Usage: $0 <approved-staging-sha> <staging-deploy-run-id> <new-private-proof-directory>" >&2
  exit 2
fi
candidate_sha="$1"
staging_run="$2"
proof_dir="$3"
repo="Mikecranesync/MIRA"
repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
mkdir -- "$proof_dir"
proof_dir="$(cd "$proof_dir" && pwd)"
artifact="staging-receipt-$candidate_sha"
git -C "$repo_dir" rev-parse HEAD > "$proof_dir/harness-revision.txt"

run_url="$(gh api "repos/$repo/actions/runs/$staging_run" --jq '
  select(.repository.full_name == "Mikecranesync/MIRA" and
    .head_repository.full_name == "Mikecranesync/MIRA" and .head_branch == "main" and
    .path == ".github/workflows/deploy-staging.yml" and .event == "workflow_dispatch" and
    .status == "completed" and .conclusion == "success") | .html_url')"
expected_url="https://github.com/$repo/actions/runs/$staging_run"
if [[ "$run_url" != "$expected_url" ]]; then
  echo "The run is not a successful canonical staging deploy." >&2
  exit 1
fi
gh run download "$staging_run" --repo "$repo" --name "$artifact" --dir "$proof_dir/$artifact"
receipt="$proof_dir/$artifact/staging-receipt.json"
python3 "$repo_dir/tools/staging_receipt.py" verify --receipt "$receipt" \
  --approved-rc-sha "$candidate_sha" --environment staging --require-services mira-hub,mira-web \
  --expect-run-id "$staging_run" --expect-run-url "$expected_url"

cd "$repo_dir/mira-hub"
EXPECT_WEB_GIT_SHA="$candidate_sha" EXPECT_HUB_GIT_SHA="$candidate_sha" \
  JOURNEY_STAGING_RUN_ID="$staging_run" JOURNEY_STAGING_RECEIPT="$receipt" \
  PROOF_DIR="$proof_dir" PROOF_JSON_OUT="$proof_dir/customer-journey.json" \
  ./node_modules/.bin/playwright test --config playwright.customer-journey.config.ts
