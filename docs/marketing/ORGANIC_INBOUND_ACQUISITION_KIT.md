# FactoryLM Organic Inbound Acquisition Kit

**Scope:** 100% inbound, search-driven, developer-friendly, and AI-discoverable acquisition playbook for FactoryLM (MIRA + Partner API v1 + Hosted Read-Only MCP). Zero cold outreach, zero unverified claims, and strict adherence to clean-room OEM citation standards.

---

## 1. Verified Surface Inventory (Ground Truth on `origin/main`)

Before publishing any page, post, or changelog entry, keep the distinction between **public web guides** and **live `/api/v1/*` approved catalog packs** explicit:

| Surface | Host | Verified Scope on `origin/main` | Notes / Constraints |
|---|---|---|---|
| Public equipment guides (`/equipment`) | `factorylm.com` | 5 flagship VFD guides (PowerFlex 525, PowerFlex 755, DuraPulse GS10, Siemens SINAMICS G120/G120C, ABB ACS580) + 30 generated clean-room guides | Every entry cites exact OEM publication number, revision, and page numbers |
| Public parameter catalog (`/parameters`) | `factorylm.com` | 28 model pages covering 1,893 structured parameters | Structured clean-room metadata only |
| Public swap crosswalk (`/swap`) | `factorylm.com` | 45 indexed canonical A→B drive swap pairs across 20 models and 53 canonical concepts | Verify every swap against both OEM manuals before commissioning |
| Partner REST API (`/api/v1/{faults,specs,crosswalk}`) | `app.factorylm.com` | 16 owner-approved public OEM packs currently live in `oem_pack_approvals` | Extraction-bound SHA-256 verification; do **not** claim unapproved OEMs (e.g., Rockwell, ABB, Danfoss, Yaskawa, Omron) are live in `/api/v1/*` until owner approval completes |
| Hosted Read-Only MCP (`POST /api/v1/mcp/`) | `app.factorylm.com` | Streamable-HTTP JSON-RPC 2.0 (`2025-03-26`), 3 read-only tools (`lookup_oem_fault`, `lookup_oem_spec`, `swap_equipment_crosswalk`) | Shares tenant Bearer auth, `mira-safety-guard`, 60/min burst & 50/day or 1,000/day quotas with `/api/v1/*`; trailing slash on `/api/v1/mcp/` is required under Hub `trailingSlash: true` (bare `/api/v1/mcp` returns HTTP 308) |

> **Benchmark & SME Verification Gate (Explicit Placeholder):**
> - **[PLUG-IN: LIVE V2 BENCHMARK RESULTS]** — Do not publish win-rate percentages or benchmark counts until the live v2 held-out benchmark run completes and its report SHA is committed.
> - **[PLUG-IN: SME SIGN-OFF]** — Any new OEM fault guide, swap crosswalk pair, or safety scenario post must carry a verified controls-engineer SME review sign-off and exact OEM manual revision/page verification before publication.
> - **Legal hygiene note:** Complete revocation/remediation of flagged packs (e.g., `DEMAG_OTHER`) before quoting a headline approved pack count externally.

---

## 2. High-Intent Inbound SEO Page Blueprints

Technicians and controls engineers search by **exact model + fault code**, **exact parameter number**, or **exact drive-to-drive replacement pair** when a line is down or a drive is obsolete.

### Blueprint A: OEM Fault-Code Troubleshooting Page (`/equipment/<series>-fault-codes`)

- **Target search intent:** `"<Series> <Fault Code> fault"`, `"<Series> <Fault Name> reset"`, `"<Series> manual page <Code>"`
- **Mandatory above-the-fold structure:**
  1. Exact OEM publication number, revision date, and verified page range.
  2. Clean-room fault table: `Code | Title | Printed Page | PDF Page | Official OEM PDF Link` (zero verbatim paragraphs copied from OEM manuals).
  3. Safety callout box: OSHA 1910.147 LOTO + NFPA 70E zero-energy verification + non-affiliation notice.
  4. JSON-LD (`TechArticle` + `BreadcrumbList` linked to `https://factorylm.com/#organization` and `https://factorylm.com/mira#software`).
  5. Inbound conversion CTA:
     - Technicians: *"Open this manual in a free MIRA Equipment Notebook"* (`https://app.factorylm.com/signup/`).
     - Developers / integrators: *"Query verified fault citations via REST or Hosted MCP"* (link to Quickstart + OpenAPI 3.1 spec).

### Blueprint B: Cross-Vendor Equipment Swap Crosswalk Page (`/swap/<from-series>-to-<to-series>`)

- **Target search intent:** `"replace <Source Drive> with <Target Drive>"`, `"<Source> to <Target> parameter crosswalk"`, `"<Source> <Param> equivalent on <Target>"`
- **Mandatory structure:**
  1. Canonical Rosetta Stone comparison table (Concept | Source Code & Page | Target Code & Page | Scaling / Caveat Flag).
  2. Explicit *"Not Mapped / Manual Verification Required"* section listing safety-critical differences (braking resistor ratings, STO terminal wiring, motor thermal class, carrier frequency).
  3. Side-by-side citations pointing to both official OEM PDFs (`source_url`, `pdf_page`, `printed_page`, `source_revision`).
  4. API/MCP snippet showing how to fetch the same crosswalk programmatically via `swap_equipment_crosswalk` or `GET /api/v1/crosswalk`.

### Blueprint C: Parameter Commissioning Reference Page (`/parameters/<series>`)

- **Target search intent:** `"<Series> acceleration time parameter"`, `"<Series> motor FLA parameter"`, `"<Series> stop mode parameter"`
- **Mandatory structure:**
  1. Grouped commissioning workflow sections (Motor Nameplate -> Ramp Times -> Control Source -> Protection Limits).
  2. Exact parameter code, title, units/range metadata, and manual page citation.
  3. Cross-links to the matching `/equipment` fault guide and `/swap` pairs for that series.

---

## 3. Technical Maintenance Educational Content Outlines (Inbound Only)

Publish deep, shop-floor-accurate engineering posts that earn organic bookmarks, Reddit/forum citations, and developer shares — zero hype, zero sales fluff.

### Post 1: *"Why Generic LLMs Hallucinate VFD Fault Codes — And How Extraction-Bound Citations Fix It"*
- **Audience:** Controls engineers, reliability engineers, industrial AI builders.
- **Outline:**
  1. The real failure mode: sibling manual confusion (e.g., PowerFlex 525 vs 755 fault numbering, firmware revision drift).
  2. Clean-room citation architecture: `pdf_sha256` + `extraction_sha256` + owner-approved registry (`oem_pack_approvals`).
  3. Refusal over hallucination: why `status: "not_found"` is safer than a plausible guess on 480V equipment.
  4. **[PLUG-IN: LIVE V2 BENCHMARK RESULTS + SME SIGN-OFF]** side-by-side trace once verified.
  5. Try it yourself: 3-line `curl` and MCP `lookup_oem_fault` example.

### Post 2: *"Deterministic Safety Interlocks Before the Model Runs: Building an OSHA 1910.147 / NFPA 70E Guardrail"*
- **Audience:** Industrial AI architects, EHS leaders, plant maintenance managers.
- **Outline:**
  1. Why prompt-only safety fails under multi-clause maintenance queries (e.g., *"how to bypass safety interlock"* or *"measure live 480V after arc flash"*).
  2. Architecture of `mira-safety-guard`: deterministic rule evaluation BEFORE database retrieval (`BLOCK` -> zero DB lookup, `status: "safety_stop"` / `HTTP 403`; `WARN` -> inline `safety_notice`).
  3. Real JSON examples of `BLOCK` vs `WARN` payloads on REST and Hosted MCP.
  4. Clear boundary statement: software guardrails assist — they never replace qualified electricians, LOTO, or site procedures.

### Post 3: *"Connecting Claude, Cursor, or OpenAI Agents to Verified OEM Equipment Data via Streamable-HTTP MCP"*
- **Audience:** Industrial software developers, CMMS vendors, systems integrators.
- **Outline:**
  1. Why external agents need a strict 3-tool read-only surface (`lookup_oem_fault`, `lookup_oem_spec`, `swap_equipment_crosswalk`) instead of unrestricted CMMS write access.
  2. Stateless Streamable-HTTP JSON-RPC 2.0 (`POST /api/v1/mcp/`) walkthrough (`initialize` -> `tools/list` -> `tools/call`).
  3. Copy-paste configs for Claude Desktop, Cursor, and OpenAI Responses API.
  4. Built-in commercial hygiene: per-tenant Bearer keys, SHA-256-only storage, `60/min` burst + daily quotas, instant revocation on subscription cancel.

### Post 4: *"Cross-Vendor VFD Replacement Playbook: Mapping Parameters Without Copying Manuals"*
- **Audience:** Maintenance supervisors, panel builders, MRO distributors dealing with lead-time shortages.
- **Outline:**
  1. Anatomy of a canonical Rosetta Stone concept (`fault:overcurrent`, `param:accel_time`, etc.).
  2. What maps cleanly (motor nameplate, accel/decel ramps, min/max frequency) vs. what ALWAYS requires manual engineering sign-off (STO, braking chopper, fieldbus telegrams).
  3. Live walkthrough using `factorylm.com/swap` (45 indexed canonical A→B pairs) and `swap_equipment_crosswalk`.
  4. **[PLUG-IN: SME SIGN-OFF]** field checklist for first-start commissioning after a drive swap.

---

## 4. AI-Assistant & Developer Discovery Checklist

Keep external AI search engines, coding agents, and developer directories aligned with verified live endpoints:

- [x] **`/llms.txt` and `/llms-full.txt`** on `factorylm.com` list exact verified REST (`/api/v1/{faults,specs,crosswalk}`) and Hosted MCP (`POST /api/v1/mcp/`) endpoints, strict read-only capability limits, and all 5 flagship OEM equipment guides.
- [x] **`marketing-next/manifest.json`** SHA-256 hashes verified whenever static files under `mira-web/src/factorylm-ui/marketing-next/site/` change.
- [x] **OpenAPI 3.1 Spec** (`docs/developer/factorylm-partner-api-v1.openapi.yaml`) accurately describes only shipped `/api/v1/*` and `/api/v1/mcp/` endpoints (do not surface legacy CMMS draft specs).
- [x] **Developer Quickstart** (`docs/developer/FACTORYLM_API_AND_MCP_QUICKSTART.md`) includes copy-paste `curl`, Python, TypeScript, Claude Desktop, Cursor, and OpenAI Responses MCP configs.
- [ ] **MCP Registry / Directory Listings (Post-Deploy Gate):** Submit `factorylm-knowledge-mcp` (`https://app.factorylm.com/api/v1/mcp/`) to public MCP server directories (Official MCP Registry, Glama, Smithery) **only after** production deployment of `/api/v1/mcp/` is verified end-to-end and live v2 benchmark + legal pack audit sign-off are complete.
- [ ] **GitHub README / Docs Cross-Links (Post-Merge Gate):** Link `FACTORYLM_API_AND_MCP_QUICKSTART.md` and `factorylm-partner-api-v1.openapi.yaml` from the public developer docs index once PR merges and deploys.
- [ ] **Search Console & IndexNow Monitoring (Post-Deploy Gate):** Verify `/sitemap-site.xml`, `/equipment`, `/parameters`, and `/swap` indexing coverage without orphan 404s or stale redirect chains.
