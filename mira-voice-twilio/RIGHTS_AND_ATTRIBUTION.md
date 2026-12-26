# Rights, Permissions & Attribution Ledger (`mira-voice-twilio`)

**Policy Basis:** Draft 10 §§2.4, 10.1, 10.4, 13.1 (`BD-1`, `D5`, `D7`, `TJ-6`, `TJ-9`, Devpost Official Rules §§4–5)
**Important Legal Rule:** **A disclaimer alone supplies NO permission under Devpost Rules §§4–5.** Every rights dimension below MUST hold an explicit dated receipt before its gated milestone (`G2`, `G3`, `G4`, or `G5`).

---

## 1. Five-Dimension Rights & Permissions Ledger (`D7` / `TJ-6` / `TJ-9`)

| Dim | Scope | Current Status (`G1` Offline) | Binding Rule & Required Receipt Before Gate |
|---|---|---|---|
| **(a)** | **Official Public PDF Links** | **`PERMITTED (D7 Policy)`** · Live HTTP `200` check scheduled for `G3` | Outbound deep-links (`https://...#page=N`) to official manufacturer documentation hosts ONLY. **Zero** framing, caching, mirroring, or full-page in-app PDF renders. Offline `G1` performs `$0.00` / zero external network calls; live HTTP `200`, `#page=` anchor, and broken-link fallback verification run in `G3`. |
| **(b)** | **Public YouTube Video Display** | **`NOT CLEARED`** for OEM verbatim excerpts, manual page renders, or OEM logos | Demo video (`G5`) displays **original MIRA `D7` summaries + official link text ONLY**. Zero third-party logos, wordmarks, manual page renders, verbatim manual excerpts, unlicensed music, or secrets. |
| **(c)** | **Public MIT / Apache-2.0 Repo Redistribution (`D5`)** | **`BLOCKED (Owner Sign-Off + Rights Audit — Held for G4/G5)`** | Root `MIRA/LICENSE` remains proprietary. `.planning/`, `oem_pack_store`, and `kg_sqlite_store` DBs are strictly excluded (`BD-1`). Standalone repo carries **ONLY** original MIRA-authored metadata/summaries matching the judge endpoint via `fixture_manifest_sha256`. **MIT vs. Apache-2.0 license choice is an OPEN owner decision held for `G4`/`G5`; no public OSS `LICENSE` file is committed in `G1`.** |
| **(d)** | **Third-Party Trademarks (`TJ-9`)** | **`OPEN / PENDING AUDIT (Pre-G5)`** | Plain-text nominative equipment identification only; zero third-party logos, wordmarks, or badges. Before `G5` submission, execute one of three approved options: **(i)** confirm nominative fair-use compliance with Devpost hackathon admins; **(ii)** obtain written OEM permission; or **(iii)** use generic synthetic drive identifiers in the public video while retaining verified official OEM links in documentation. |
| **(e)** | **TTS Voices (`Morgan` / `Devon`) & Video Talent (`TJ-6`)** | **`UNVERIFIED / OPEN — AUDITED BEFORE G2 (TTS) & G5 (Talent)`** | **Pre-`G2` (`CALL-G2-01`):** Verify Twilio AI Addendum + ElevenLabs commercial/public-YouTube rights for `Morgan` / `Devon`, or switch *before* `G2` to a Twilio-documented cleared premade voice (zero cloned voices). **Pre-`G5`:** Obtain written appearance and voice consent from the presenter and uninvolved second reader, and use CC0 or synthetic shop-noise audio only. |

---

## 2. Clean-Room Public Fixture Attribution (`fixtures/oem_summaries_public.json`)

All **20** entries in `fixtures/oem_summaries_public.json` are **original factual summaries** authored by MIRA under policy `D7` (`D7_ORIGINAL_SUMMARY_PLUS_OFFICIAL_LINK`) paired with official public manufacturer documentation links. **Zero** verbatim manual text, figures, or proprietary FactoryLM database exports are included.

- **Fixture Entry Count:** `20`
- **Deterministic Manifest SHA-256 (`fixture_manifest_sha256`):** `c7189773964ef2ed48940e6c39298c94f08a243ca20cfab588d0097ea76f2004`

| # | `entry_id` | Manufacturer | Model | Code (`record_type`) | Publication & Revision | Printed Page | Official Public URL |
|---|---|---|---|---|---|---|---|
| 1 | `abb-acs150-a2001` | ABB | ACS150 | `A2001` (`ALARM`) | `3AFE68576032` (`Rev D`) | p. 128 | `https://library.e.abb.com/public/dff8b3662110475cbbd5363575334004/EN_ACS150_Drives_UM_D_A4.pdf#page=128` |
| 2 | `abb-acs150-f0001` | ABB | ACS150 | `F0001` (`FAULT`) | `3AFE68576032` (`Rev D`) | p. 130 | `https://library.e.abb.com/public/dff8b3662110475cbbd5363575334004/EN_ACS150_Drives_UM_D_A4.pdf#page=130` |
| 3 | `abb-acs150-safety-p11` | ABB | ACS150 | `SAFETY_ELECTRICAL` (`SAFETY_PROCEDURE`) | `3AFE68576032` (`Rev D`) | p. 11 | `https://library.e.abb.com/public/dff8b3662110475cbbd5363575334004/EN_ACS150_Drives_UM_D_A4.pdf#page=11` |
| 4 | `abb-acs580-2310` | ABB | ACS580 | `2310` (`FAULT`) | `3AXD50000018826` (`Rev G`) | p. 184 | `https://library.e.abb.com/public/733b0a2c7c894b2d92c7a26f4ef3a4c3/EN_ACS580_01_HW_G_A4.pdf#page=184` |
| 5 | `abb-acs880-3210` | ABB | ACS880 | `3210` (`FAULT`) | `3AUA0000085967` (`Rev J`) | p. 312 | `https://library.e.abb.com/public/c1a2e46c1c454e5d8d0a35f9a6e8b9c1/EN_ACS880_primary_control_program_FW_J.pdf#page=312` |
| 6 | `danfoss-fc302-a13` | Danfoss | VLT AutomationDrive FC 302 | `A13` (`FAULT`) | `MG33BX02` (`2019`) | p. 196 | `https://files.danfoss.com/download/Drives/MG33BX02.pdf#page=196` |
| 7 | `ifm-io-link-0x5111` | ifm electronic | AL1100 IO-Link Master | `0x5111` (`FAULT`) | `80282156` (`Rev 04`) | p. 38 | `https://www.ifm.com/mounting/80282156UK.pdf#page=38` |
| 8 | `omron-nx1p2-84200000` | Omron | SYSMAC NX1P2 | `84200000` (`FAULT`) | `W593-E1-09` (`Rev 09`) | p. 340 | `https://assets.omron.eu/downloads/manual/en/v9/w593_nx1p2_cpu_unit_hardware_users_manual_en.pdf#page=340` |
| 9 | `rockwell-controllogix-t04-c20` | Rockwell Automation | Allen-Bradley ControlLogix 5580 | `T04:C20` (`FAULT`) | `1756-PM014` (`Rev P`) | p. 45 | `https://literature.rockwellautomation.com/idc/groups/literature/documents/pm/1756-pm014_-en-p.pdf#page=45` |
| 10 | `rockwell-pf525-f0001-mismatch` | Rockwell Automation | Allen-Bradley PowerFlex 525 | `F0001` (`MISMATCH_CONTROL`) | `520-PC001` (`2013-02`) | p. 2 | `https://literature.rockwellautomation.com/idc/groups/literature/documents/pc/520-pc001_-en-p.pdf#page=2` |
| 11 | `rockwell-pf525-f004` | Rockwell Automation | Allen-Bradley PowerFlex 525 | `F004` (`FAULT`) | `520-UM001` (`Rev M`) | p. 142 | `https://literature.rockwellautomation.com/idc/groups/literature/documents/um/520-um001_-en-e.pdf#page=142` |
| 12 | `rockwell-pf525-f005` | Rockwell Automation | Allen-Bradley PowerFlex 525 | `F005` (`FAULT`) | `520-UM001` (`Rev M`) | p. 142 | `https://literature.rockwellautomation.com/idc/groups/literature/documents/um/520-um001_-en-e.pdf#page=142` |
| 13 | `rockwell-pf525-f012` | Rockwell Automation | Allen-Bradley PowerFlex 525 | `F012` (`FAULT`) | `520-UM001` (`Rev M`) | p. 143 | `https://literature.rockwellautomation.com/idc/groups/literature/documents/um/520-um001_-en-e.pdf#page=143` |
| 14 | `rockwell-pf525-f013` | Rockwell Automation | Allen-Bradley PowerFlex 525 | `F013` (`FAULT`) | `520-UM001` (`Rev M`) | p. 143 | `https://literature.rockwellautomation.com/idc/groups/literature/documents/um/520-um001_-en-e.pdf#page=143` |
| 15 | `schneider-atv320-ocf` | Schneider Electric | Altivar Machine ATV320 | `OCF` (`FAULT`) | `NVE41295` (`07/2020`) | p. 298 | `https://download.schneider-electric.com/files?p_Doc_Ref=NVE41295#page=298` |
| 16 | `sew-movidrive-f08` | SEW-EURODRIVE | MOVIDRIVE MDX60B/61B | `F08` (`FAULT`) | `23534896` (`Ed. 05/2017`) | p. 422 | `https://download.sew-eurodrive.com/download/pdf/23534896.pdf#page=422` |
| 17 | `siemens-g120-f30001` | Siemens | SINAMICS G120 | `F30001` (`FAULT`) | `A5E34014460B` (`Ed. 04/2018`) | p. 512 | `https://support.industry.siemens.com/cs/document/109757232/sinamics-g120-list-manual#page=512` |
| 18 | `siemens-g120-f30002` | Siemens | SINAMICS G120 | `F30002` (`FAULT`) | `A5E34014460B` (`Ed. 04/2018`) | p. 513 | `https://support.industry.siemens.com/cs/document/109757232/sinamics-g120-list-manual#page=513` |
| 19 | `siemens-s7-1200-diag-led` | Siemens | SIMATIC S7-1200 | `DIAG_ERROR_LED` (`FAULT`) | `A5E02486680-AO` (`Ed. 05/2021`) | p. 118 | `https://support.industry.siemens.com/cs/document/109797242/simatic-s7-1200-programmable-controller#page=118` |
| 20 | `yaskawa-ga500-oc` | Yaskawa | GA500 | `oC` (`FAULT`) | `SIEPC71061737` (`Rev C`) | p. 412 | `https://www.yaskawa.com/delegate/getAttachment?documentId=SIEPC71061737#page=412` |

---

## 3. Third-Party Trademark Notice

All manufacturer and product names (Rockwell Automation, Allen-Bradley, PowerFlex, ControlLogix, ABB, ACS150, ACS580, ACS880, Siemens, SINAMICS, SIMATIC, Schneider Electric, Altivar, Yaskawa, GA500, Danfoss, VLT, Omron, SYSMAC, SEW-EURODRIVE, MOVIDRIVE, ifm electronic) are trademarks of their respective owners and are used strictly in plain text for nominative technical identification pending completion of Dimension `(d)` audit (`TJ-9`) prior to `G5`.
