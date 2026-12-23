---
paths:
  - "mira-hub/**"
  - "mira-web/**"
  - "mira-mobile/**"
  - "packages/**"
  - "apps/**"
  - "ignition/**"
  - "**/gui/**"
  - "docs/design/**"
---

# Frontend UI Style & Commodity-Before-Custom Law

Scoped rulebook consolidating `ui-style` and `commodity-before-custom`.

---

## 1. FactoryLM UI Style (Every Front End)

One visual system across every product (`docs/design/factorylm-tokens.css`, runbook `docs/design/factorylm-style.md`, skill `.agents/skills/factorylm-ui-style/SKILL.md`). Complements `industrial-hmi-scada-design` (operator decision support).

1. **Use `--fl-*` tokens — never hardcode colors.** If a value is missing, add a token to `docs/design/factorylm-tokens.css` (and the runbook) rather than pasting a hex into a component.
2. **Flat, modern chrome — never legacy Win95 bevels or gradients.** Use thin `--fl-line` borders, `--fl-radius`, subtle `--fl-shadow`.
3. **Muted normal; color = state only.** Green = ok/running/accepted, amber = warning/medium, red = fault/stop/rejected, gray = off/unknown/low. Indigo `--fl-accent` is for actions/selection ONLY, never status.
4. **Plain-HTML tools bundle a copy of `factorylm-tokens.css`:** keep it in the tool's `gui/` dir, `<link>` it, add it to the PyInstaller spec `datas`, and re-skin legacy CSS by remapping variables to `--fl-*`.
5. **React/Tailwind + Ignition** map the exact same token values — no parallel palettes.
6. **Canonical token file is `docs/design/factorylm-tokens.css`.** Update the canonical file first, sync copies, then rebuild.

**Reviewer catches:** hardcoded hex/colors, front ends not linking/importing tokens, decorative state colors or accent-as-status, missing PyInstaller `datas` entry for `factorylm-tokens.css`, Win95/bevelled chrome.

---

## 2. Commodity Before Custom (Mobile/Web UI Infrastructure)

MIRA owns industrial intelligence (evidence grounding, citations, provenance, technician workflows). MIRA does **not** own pinch-to-zoom, lightboxes, file opening, PDF viewing, modal focus handling, or hardware-BACK routing (`docs/prd/2026-08-26-commodity-first-mobile-prd.md`, audit table `docs/architecture/mobile-commodity-convergence.md`, trigger #3427/#3429).

1. **Preference order before writing ANY commodity UI/infrastructure code** (gestures, viewers, pickers, modals, BACK handling, file opening, upload progress, accessibility primitives):
   1. Standard OS/platform behavior?
   2. Already exposed by Capacitor?
   3. Solved by a mature, maintained library?
   4. Already in MIRA's approved abstraction table (`mobile-commodity-convergence.md`)?
   5. Only then: why is custom code superior?
   **Order:** Platform → Approved mature library → Existing MIRA abstraction → Custom.
2. **Custom-code escalation (`~50+` lines STOP sign):** Never silently hand-roll pointer bookkeeping, slop thresholds, or modal stacks. The PR/design note must state alternatives evaluated, why rejected, maintenance/accessibility/platform/test burden, and expected longevity.
3. **Stop local fixes to replaceable architecture:** Before patching a narrow symptom ("close button doesn't respond"), ask **"Should MIRA own this implementation at all?"** If deferring replacement, name the architecture question explicitly in the PR.
4. **Library evaluation criteria:** active maintenance, React 18 compatibility, Capacitor/WebView (Android) + iOS viability, accessibility, touch support, bundle impact, **Apache-2.0/MIT license ONLY**, TypeScript support, testability, API stability, adoption, dependency-chain risk.
5. **What stays MIRA-owned (never delegate):** nameplate→evidence linkage, OCR derivation provenance, citation→canonical-original resolution, source trust state, refusal behavior, UNS/asset context. Domain logic wraps commodity primitives, never the reverse.

*Exempt:* MIRA domain logic, server-side code, one-line fixes to approved abstractions, and explicitly justified custom items in `mobile-commodity-convergence.md` (e.g. authenticated SSE client, WebView resume guard).

---

## Cross-References

- `docs/design/factorylm-tokens.css` + `docs/design/factorylm-style.md`
- `docs/prd/2026-08-26-commodity-first-mobile-prd.md` + `docs/architecture/mobile-commodity-convergence.md`
- `.agents/rules/05-unified-ui-cutover.md` — shared shell cutover and legacy presentation freeze
- `.agents/rules/04-evidence-and-engineering.md` — Karpathy simplicity-first principles
