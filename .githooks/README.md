# Git checks for each trusted clone

Review the checkout and hook sources first. Git runs the files in the checked-out
branch. Use a trusted PATH and recheck after switching branches. Install Python 3
with PyYAML and markdown-it-py, Git, Bash, shellcheck, ripgrep and gitleaks
(tested with 8.30.1). From the repository root, check existing hooks before
replacing any local setup. Resolve conflicts with the owner.

```sh
git config --show-origin --get core.hooksPath
git config --local core.hooksPath .githooks
git config --get core.hooksPath
test -x .githooks/pre-commit && test -x .githooks/pre-push
gitleaks version
python3 -m pytest -q tests/test_codex_hooks.py
```

The suite needs pytest and Codex CLI 0.177.4. Its CLI test uses a disposable
home and a loopback server. Never copy the fixture trust flags to real sessions.
Review and approve project hooks in Codex separately. Verify after any pin change.

The Codex check recognizes literal Git commit and push commands and checks hook
installation. It scans the existing index and selected tracked changes early.
Git supplies the actual index (including path-limited commits) and each ref
update at push time. New destinations and unknown old tips scan full reachable
history, which can be slow or flag historical findings. Deletions send no objects.
Use a full clone. Missing or broken scanners block commits and outgoing updates.

These local checks depend on trusted sources, configuration, enabled hooks and
working tools. They cannot guarantee protection if Git skips a hook, Codex
cannot start its launcher, or a different client issues the operation. Never
disable verification. Retain CI and independent review.
