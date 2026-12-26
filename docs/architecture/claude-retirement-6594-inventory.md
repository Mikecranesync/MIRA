# Claude / Anthropic Retirement Inventory (`#6594` / `CRA-317`)

**Owner Decision:** `Mikecranesync/MIRA#6594` (effective `2026-12-15`, clarified `2026-12-18`).
**Policy:** Claude is retired across MIRA. **Codex** and **Google Antigravity** are the active development tools; **OpenAI API** (verified credits) is the preferred Voice runtime with zero Claude/Anthropic fallbacks. Historical receipts, legacy shims, and archived fixtures are preserved for auditability.
**Inventory Baseline:** `Mikecranesync/MIRA` `origin/main` @ `f3a4e70f3` (`2026-12-26`).

---

## 1. Active Governance & Workflow Updates Completed in This PR

| File | Previous Active Claude Reference | Resolution |
| :--- | :--- | :--- |
| `DELIVERY.md` | Dated `2026-11-27`; assigned active `CHARLIE Claude`, `BRAVO Claude`, `Claude Desktop` coordinator, and Claude/Codex review split; linked retired `.claude/rules/multi-session-protocol.md` | Updated active lanes to **Codex + Antigravity** (`CHARLIE-CODEX`, `CHARLIE-ANTIGRAVITY`, `BRAVO-CODEX`, `BRAVO-ANTIGRAVITY`), updated coordinator/review wording, linked `.agents/rules/03-session-and-tdd-protocol.md`, and preserved historical `#5232` lane-tag notes. |
| `AGENTS.md` | Named `Claude Desktop` in active convergence loop and `Claude` as an active PR lifecycle agent | Updated active coordination and PR lifecycle roles to **Codex + Antigravity** while preserving the 5-line `CLAUDE.md` compatibility shim and historical `paperclip` archive entry (stays within `<= 140`-line budget in `tests/test_agents_md_portability.py`). |
| `docs/ORCHESTRATOR.md` | Designated a cloud `Claude` session as orchestrator, `Claude Desktop` as coordinator, and Claude Code native messaging as an active channel | Updated active orchestrator/coordinator roles and channels to **Codex + Antigravity** + `claude-peers`/Linear while preserving the historical `2026-11-27` adoption record. |
| `docs/FLEET_ARCHITECTURE.md` | Listed `claude.ai` orchestrator and Claude-to-Claude native messaging (`~/.claude/settings.json`) as active required components | Updated active fleet coordination layer to **Antigravity + Codex + Linear + `claude-peers`**, marking legacy Claude Code native messaging retired per `#6594`. |
| `.agents/rules/05-unified-ui-cutover.md` | Lines 210 & 221 stated `Claude owns implementation and remediation` and `Claude/subagent review output` | Updated to role-based `assigned implementer (Antigravity or separate worker)` and `Author/subagent review output` while keeping independent Codex exact-head merge gate intact. |
| `wiki/hot.md` | Top entry stale since `2026-11-28` | Prepended `2026-12-26` build/Linear/governance snapshot preserving all prior historical entries below. |

---

## 2. Verified Already Zero-Claude / Zero-Anthropic

- **MIRA Voice (`mira-voice-twilio/`):** Verified **zero** runtime Anthropic/Claude packages, imports, or env vars. Enforced by automated guard tests:
  - `mira-voice-twilio/tests/test_clean_install_imports.py`
  - `mira-voice-twilio/tests/test_ov_ui_and_readme.py`
  - `mira-voice-twilio/tests/test_w10_ops_contracts.py` (`test_zero_anthropic_claude_langchain_deps`, `test_zero_claude_or_anthropic_env_vars`)
  - `mira-voice-twilio/tests/test_w7_scaffold.py` (`test_zero_claude_or_anthropic_references_in_package`)
- **Primary Inference Router (`mira-bots/shared/inference/router.py`):** Anthropic removed in PR `#610`; live cloud cascade is OpenAI → OpenRouter.
- **CI Automated Code Review (`.github/workflows/code-review.yml`):** Already runs Groq → Cerebras → Gemini with zero Anthropic calls (only a cosmetic `/tmp/claude-review.md` temp filename and footer note remain; left untouched in this docs PR because the workflow carries pre-existing `actionlint`/shellcheck warnings on lines 32/43/70/184).
- **Consolidated Rules (`.agents/rules/`):** Legacy `.claude/rules/*.md` already removed and enforced empty by `tests/test_agents_md_portability.py::test_legacy_claude_rules_directory_has_no_rule_files`.

---

## 3. Flagged Active / Residual Dependencies Requiring Explicit Follow-Up Decision

Per `#6594` (*"Where a non-Voice runtime still depends on Claude, flag it for an explicit replacement decision rather than silently rerouting live traffic or breaking a release"*), these items were **not** silently mutated in this governance PR:

1. **PrintSense optional Anthropic fallback (`printsense/interpret.py:50, 60, 355, 721, 749` & `mira-bots/shared/engine.py:1877`):**
   - Default `PRINT_VISION_PROVIDER` is already `openai` (since `2026-07-16`), and CI (`printsense-grader-gate.yml`) runs without the `anthropic` SDK installed.
   - However, `"anthropic"` (`claude-opus-4-8` / `ANTHROPIC_API_KEY`) remains in the fallback order tuple at `printsense/interpret.py:749`.
   - **Action needed:** Owner decision to remove `"anthropic"` from `printsense/interpret.py` in a dedicated runtime PR with PrintSense regression tests.
2. **Autonomous remediation CLI default in `scripts/adversarial-review-loop.sh:66`:**
   - `--review-only` uses Codex read-only with zero Claude dependency, but autonomous remediation mode defaults `CLAUDE_BIN="${CLAUDE_BIN:-claude}"`.
   - **Action needed:** Dedicated trusted-base governance PR (`docs/adversarial-review-workflow.md`) to retire headless Claude remediation or swap to Antigravity/manual remediation.
3. **Mission Control default lane tuple (`tools/mission-control/model.py:16`):**
   - `reports.py` (`MARKER_RE`) and `model.py:90` already dynamically parse and render `CHARLIE-ANTIGRAVITY` and `BRAVO-ANTIGRAVITY`, while `LANES` still hardcodes the original 4-lane tuple (`CHARLIE-CODEX`, `CHARLIE-CLAUDE`, `BRAVO-CODEX`, `BRAVO-CLAUDE`) asserted by `tests/test_mission_control_page.py:138`.
   - **Action needed:** Dedicated Mission Control PR updating `LANES` and its synthetic fixtures once legacy `#5232` Claude lane comments are archived.
4. **Voice phone verification & billing gate (`#6594` acceptance criterion #4):**
   - Reconciling `#6592` vs `#6591` and running an ordinary-phone mid-call equipment correction test on verified OpenAI credits remains **OPEN / HUMAN-GATED** (requires explicit billing/cost approval and live call verification; not satisfied by this governance PR).

---

## 4. Historical & Compatibility Artifacts Intentionally Preserved

Per `#6594` (Dec 18 clarification: *"Existing historical receipts and legacy filenames may remain"*):
- Root `CLAUDE.md` (5-line compatibility shim enforced by `tests/test_agents_md_portability.py`).
- `.claude/skills/` symlinks and `.claude/settings.json` hook guards (checked by `tools/skills_lint.py` and `.github/workflows/web-review-canary.yml`).
- `claude-peers` local MCP broker naming (shared inter-agent transport used by Codex and Antigravity).
- Archived modules (`paperclip`), historical benchmark corpora/fixtures (`printsense/fixtures/`, `mira-bots/benchmarks/`), and historical `#5232` / PR receipts.
