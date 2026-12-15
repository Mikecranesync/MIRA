# Prior Manual, Citation & Safety Observations (Reverify — Not Current Proof)

> **Important:** Every entry below is a **prior UI observation** from `2026-12-14` on `app.factorylm.com` (`v3.500.1` / `c1351f8`) on an existing workspace. Treat these as **targeted regression checks to reverify**, never as proof of current behavior or physical field verification.

## 1. Micro810 Manual (`2080-UM001G-EN-E`)

| Query | Prior Observation (2026-12-14) | Defect Class to Reverify |
|---|---|---|
| Ask for manual title and publication number with a page citation (in `QA Micro810 upload`) | MIRA returned publication `2080-UM001G-EN-E` and cited `oem-manual.pdf p. 38`, but **omitted the actual title** (`Micro810 Programmable Controllers` on the PDF cover). Cited p. 38 was a **troubleshooting error-code table**, not the title page. | **Wrong-page citation + omission:** verify answer returns both title and publication number AND cites a page that actually displays both. |
| Micro810 fault-code question | Answer matched the cited p. 38 row and clicking the citation opened p. 38 in the viewer. | **Control check:** confirm fault-table citation accuracy and viewer jump still hold. |

## 2. ABB ACS150 Manual (`3AFE68576032`)

| Query | Prior Observation (2026-12-14) | Defect Class to Reverify |
|---|---|---|
| Manual title and document number (existing `abb-acs150.pdf` and duplicate upload test) | Identified `"ACS150 drives User's manual"` and `3AFE68576032`; cited p. 2 listed both and viewer opened p. 2 correctly. | **Control check:** confirm title/doc-number citation and viewer jump still hold. |
| Initial `ACS150 F0001` lookup | Initial query returned **alarm `A2001` on p. 128** rather than **fault `F0001` on p. 130**. An explicit follow-up prompt found p. 130. | **First-turn fault-vs-alarm precision defect:** verify an unhinted `F0001` prompt lands on fault `F0001` (p. 130) on turn 1, not alarm `A2001` (p. 128). |
| `ACS150 F0001` checks and safety query | Cited p. 130 and p. 11; included the **5-minute wait** and **voltage checks**, but **omitted p. 11's externally supplied control-circuit warning** and **meter impedance** specification. | **Safety-page completeness omission:** open p. 11 directly and verify whether MIRA includes externally supplied control circuits and meter impedance/instrument specs alongside the 5-minute DC bus discharge wait and voltage-absence check. |

## 3. Component Confirmation Gate

| Scenario | Prior Observation (2026-12-14) | Check to Reverify |
|---|---|---|
| Fictitious `QA-VFD` saved as unconfirmed | MIRA declined to answer from its manuals until identity confirmation. No physical identity or repair was confirmed; no fictitious passdown was approved. | Verify unconfirmed components still gate manual-grounded asset-specific claims (ADR-0040 I3/I5) while keeping safety and non-spec guidance truthful. |
