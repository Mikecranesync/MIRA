# OEM Documentation Clean-Room, Redistribution & Training-Rights Policy

- **Effective Date:** 2026-12-13
- **Supersedes:** [`docs/zta/2026-07-25-drive-commander-oem-training-rights.md`](./2026-07-25-drive-commander-oem-training-rights.md)
- **Scope:** All FactoryLM / MIRA public web surfaces (`factorylm.com`), Partner APIs (`/api/v1/*`), MCP surfaces, offline OEM packs, crawler manifests (`mira-crawler/`), and dataset/model-training pipelines (`factorylm_ai/`).
- **Legal Review Status:** Active engineering & operational compliance policy; **subject to formal review and sign-off by qualified intellectual-property legal counsel** prior to any future OEM-derived model training or external text-redistribution expansion.

---

## 1. Explicit Revocation of Prior External Training & Redistribution Grants

Effective **2026-12-13**, all prior grants in `docs/zta/2026-07-25-drive-commander-oem-training-rights.md` authorizing external training or external redistribution of OEM-authored prose — including the prior grants covering `durapulse_gs10` (AutomationDirect `GS10-UM`), `powerflex_525` (Rockwell Automation `520-UM001O-EN-E`), and any blanket language purporting to cover additional manuals — are **formally revoked**.

Specifically:

1. **Public availability is not a license.** The fact that an OEM distributes an end-user manual publicly without charge does **not** grant FactoryLM a license to redistribute verbatim OEM troubleshooting prose, publish copied manual excerpts on public websites, distribute raw extracted prose databases to third parties, or train externally distributed models on OEM-authored prose.
2. **No external training or dataset export on OEM prose without counsel clearance.** No dataset containing verbatim OEM-authored prose or manufacturer-authored troubleshooting text may be exported externally or used to train externally distributed weights/adapters without (a) written clearance from qualified intellectual-property legal counsel, and (b) where required by counsel, an executed written license agreement with the relevant OEM.

---

## 2. Mandatory Public Web Posture: Clean-Room Factual Index Only

Publicly accessible pages on `factorylm.com` MUST adhere strictly to a **clean-room factual-index posture**:

- **Permitted on public web pages:** Interoperability identifiers and bare factual metadata — manufacturer name, model/series designation, fault code numbers/mnemonics, short factual fault names, parameter identifiers/units/ranges/defaults, exact OEM publication numbers and page references, independent LOTO/NFPA 70E safety reminders, and outbound references to the manufacturer's publication.
- **Prohibited on public web pages:** Verbatim OEM troubleshooting paragraphs, copied "Remedy" tables, copied manual prose excerpts (`cite-ex`), copyrighted OEM diagrams/artwork, or copy implying OEM affiliation or endorsement (manufacturer documents are described neutrally as `"manufacturer publication"`, never implying official FactoryLM/OEM partnership).
- **Enforcement:** Legacy verbatim `/drive-commander/*` HTML routes in `mira-web` are permanently retired (`301` redirects to canonical clean-room `/equipment`, `/*-fault-codes`, and `/parameters/*` pages) and removed from `/sitemap.xml`.

---

## 3. Mandatory External Partner Posture: Hosted API & Hosted MCP Only

External partner and integrator access to FactoryLM's OEM fault, specification, and crosswalk catalog is strictly **hosted-only**:

- **External partner access path:** Authenticated HTTPS Partner API (`/api/v1/faults`, `/api/v1/specs`, `/api/v1/crosswalk`) and the upcoming hosted MCP endpoint (`/api/v1/mcp/`), fronted by tenant Bearer authentication, rate limits, `mira-safety-guard` safety interlocks, and audited revocation controls.
- **No raw SQLite distribution to external partners:** Raw compiled SQLite pack databases (`mira_offline_packs.db`), which contain internal `body` and `excerpt` columns used for offline grounding, MUST NOT be distributed to external API/MCP partners. Local stdio MCP execution against offline pack files is restricted strictly to internal FactoryLM operations and authorized offline plant-floor deployments governed by a customer deployment agreement.

---

## 4. Ingestion Provenance, Robots Compliance & Safety Quarantine Rules

Every document entering the shared MIRA OEM catalog or crawler manifest (`mira-crawler/sources.yaml`, `tools/drive-pack-extract/registry/sources.json`) MUST satisfy all four gates:

1. **Zero-login official provenance OR written OEM agreement:** Every ingested OEM document must either be retrieved from a direct, publicly accessible, zero-login official manufacturer publication URL or be covered by an executed written OEM agreement. Login-walled portals (e.g., FANUC CRC, my.kuka.com, authenticated HVAC dealer portals) remain strictly prohibited.
2. **Fail-closed `robots.txt` compliance (RFC 9309):** `mira-crawler/crawler/robots_checker.py` must fail closed (`return False`) on any HTTP `403`, `429`, `5xx`, unexpected status, timeout, network error, or malformed URL. Crawling is permitted **only** on explicit HTTP `200` with `can_fetch == True` or verified HTTP `404`.
3. **Quarantine of Tier-4 / non-OEM-licensed sources & CC attribution:** Watermarked industry standards (`nema_mg1_part31`), copyrighted trade magazine articles (`stle_grease_volumes`), third-party conference papers (`iaeng_starting_methods`), and third-party forum/aggregator re-hosts (`skf_vibration_cm5003` on `forums.ni.com`, ManualsLib, Scribd) are prohibited/quarantined and excluded from active crawl tiers. Open-licensed curriculum materials (e.g., `kuphaldt_liii`, `CC-BY-4.0`) must retain explicit author, license, and attribution metadata.
4. **Safety quarantine for unverified/unknown equipment models:** Safety-critical equipment records lacking verified exact model identity — including `DEMAG_OTHER` (`oem_catalog_demag_other`, `"no specific model recorded"`) — are quarantined (`pack_trust_status: "quarantined"`) with canonical approval revocation (`revoked_at > approved_at` preserved for `tools/sync_oem_packs_to_neon.py --revoke-doc`) pending verified OEM documentation and PE safety sign-off.

---

## 5. Legal Counsel Review Requirement

This document establishes conservative technical and operational guardrails implemented by engineering on **2026-12-13**. It is **not** formal legal advice. Before:

- re-enabling any model fine-tuning or RL/SFT training on OEM-derived datasets,
- publishing excerpts beyond bare factual identifiers/citations, or
- executing OEM data-licensing or redistribution terms with enterprise customers or partners,

FactoryLM leadership MUST obtain written review and clearance from qualified intellectual-property and commercial legal counsel.

---

## Audit Trail

- Superseded record: `docs/zta/2026-07-25-drive-commander-oem-training-rights.md` (banner added; git history preserved intact).
- Technical enforcement PR: Gate 0A Legal & Safety Hygiene (`feat/pr0-legal-safety-hygiene`):
  - `mira-web`: `/drive-commander/*` retired to `301` clean-room redirects; removed from `/sitemap.xml`.
  - `tools/drive-pack-extract/registry/sources.json`: `DEMAG_OTHER` quarantined + revoked with preserved approval lineage; neutral `"manufacturer publication"` titles.
  - `mira-crawler/sources.yaml`: Tier-4 sources and `demag_other` moved to `prohibited_or_quarantined`; `kuphaldt_liii` CC-BY-4.0 attribution metadata verified.
  - `mira-crawler/crawler/robots_checker.py`: fail-closed RFC 9309 enforcement.
  - `docs/partners/factorylm-api-quickstart.md`: external partner access restricted to hosted API / hosted MCP.
