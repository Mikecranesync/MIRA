---
name: pr-review
description: >-
  Independent read-only PR review pinned to an exact SHA, with a claim table and a read-back-verified posted verdict. Use when asked to independently review a PR at an exact commit (args: PR number, SHA, optional claims). Read-only: never edits, pushes or merges.
# Manual-only: it posts a PR comment. Run only when a person asks; never auto-invoke.
disable-model-invocation: true
---
Args: $PR_NUMBER $SHA [claims]

1. PREFLIGHT in your first reply: report which of Bash/git/gh/test-runner are available (`gh auth status`, `git rev-parse HEAD`). Map each requested criterion to ACHIEVABLE or BLOCKED. If gh is missing and a posted verdict is required, say BLOCKED and stop.
2. `git fetch origin pull/$PR_NUMBER/head && git rev-parse FETCH_HEAD`. If it != $SHA, report SUPERSEDED and stop.
3. Resolve the PR's real base, not `main`, and stop (report BLOCKED) if any step fails: `set -e; BASE=$(gh api repos/Mikecranesync/MIRA/pulls/$PR_NUMBER --jq .base.sha); git fetch origin "$BASE"; MB=$(git merge-base "$BASE" "$SHA")`. An empty `MB` (for example in a shallow clone) means stop, never fall back to `HEAD`. Then `git diff "$MB".."$SHA"`, enumerate every changed file, and record `BASE` and `MB` in `verdict.md`. Stacked PRs target another PR's branch, so a diff against `origin/main` would pull in the parent PR's changes. For a guarded adversarial review, use the trusted runner (`scripts/adversarial-review-trusted.sh` from the base) instead of this skill.
4. Verify each user-stated claim against the diff. Cite file:line for every finding.
5. Run tests/type-checks **only in a clean, isolated checkout whose HEAD is $SHA** (for example `git worktree add --detach <path> $SHA`, confirm `git -C <path> rev-parse HEAD` equals $SHA, and remove that checkout afterwards). Never run them in the checkout you started from: it is the base or some other branch, and its results say nothing about the candidate. If such a checkout is not possible, or running the candidate's code is not authorized, mark every test claim UNVERIFIED and tag the verdict STATIC-ONLY. Record the commands, the checkout's HEAD and the exit codes verbatim. Grep the output for the new test names, because a green suite that never ran them proves nothing.
6. Write `verdict.md`:
   - `PR #<n> @ <full 40-char sha>`, and how the SHA was confirmed (step 2 command)
   - a table: `claim | evidence (file:line or command + exit code) | PASS / FAIL / UNVERIFIED`
   - overall PASS / FAIL / PARTIAL, tagged STATIC-ONLY if step 5 was impossible
   - `Limitations:`, listing what was not checked and why
7. Immediately before posting, read head and base together in ONE call: `gh pr view $PR_NUMBER --json headRefOid,baseRefOid`. Don't reuse earlier values. If `headRefOid` is not $SHA, `baseRefOid` is not `BASE`, or the call fails, report SUPERSEDED (or BLOCKED) and stop without posting. Name both SHAs in `verdict.md`.
8. Post only if the invoking request asked for a posted verdict; otherwise print `verdict.md` and stop. To post: `gh pr comment $PR_NUMBER --body-file verdict.md`.
9. READ BACK: `gh pr view $PR_NUMBER --json comments --jq '.comments[-3:][] | {url, head: (.body[0:80])}'` (a bare `gh api .../comments` returns only the first 30 comments, so on a busy PR your verdict would be missing). Quote the URL of your comment in the final message. If it is not there, say POST UNCONFIRMED; retry at most once. Never report "posted" from the fact that the command ran.

Never modify source files, push, merge, or label.
