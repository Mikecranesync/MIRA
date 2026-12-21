# System-Driven Agent Workflow & Guardrails (Phase 1)

Canonical cross-agent operating guardrails complementing `AGENTS.md`, `CLAUDE.md`, `session-discipline.md`, `karpathy-principles.md`, `skill-routing.md`, and `multi-session-protocol.md` (without duplicating them).

## 1. Single Source of Truth (No Split-Brain Rules)
- Keep `AGENTS.md` lean (~120 lines max) as a high-level index and operating contract.
- Do not duplicate rules already defined in `CLAUDE.md` or `.claude/rules/` — link to the canonical file instead.
- If `.agent/rules/` is introduced for Antigravity, keep it minimal and point to `.claude/rules/` as the canonical source rather than copying rules across both directories.

## 2. Verification Loops Before Claiming Done
- Never mark a task, refactor, or fix complete without running an explicit verification loop (tests, typecheck, build, or targeted reproduction script) and reporting the exact command + result (extends `karpathy-principles.md` §4 and `session-discipline.md` §2).
- If a check cannot be run locally, state what was skipped and why — never assume it passes.

## 3. Reusable Skills & Tools Over Repeated Prompts
- When a multi-step workflow, audit, or diagnostic is repeated more than once, propose turning it into a reusable script, tool, or skill file rather than relying on ad-hoc chat instructions (complements `skill-routing.md`).
- Keep tool/skill boundaries explicit: small, composable, and easy to inspect.

## 4. Non-Destructive, Review-First Changes
- Default to **Draft PRs** for structural, architectural, or rule changes.
- No silent deletions, no force-pushes (`multi-session-protocol.md`), and no CI/lint-blocking changes without explicit owner approval.
- Flag conflicts, duplicates, or drift between `AGENTS.md`, `CLAUDE.md`, and `.claude/rules/` before modifying them.
