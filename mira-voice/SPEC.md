# MIRA Voice — Clean-Room Reverse-Engineered Specification (`SPEC.md`)

* **Version:** 1.0.0 (extracted verbatim from working implementation on `feat/mira-voice-conversationrelay` @ `243d89b0b` + `main` @ `c1351f8f7`)
* **Date:** 2026-12-16
* **Purpose:** Complete, self-contained engineering blueprint enabling any clean-room engineer or coding agent to rebuild **MIRA Voice** (Twilio ConversationRelay + FactoryLM Industrial Intelligence) from scratch and pass 100% of the Factory Acceptance Test (FAT) without reading the original implementation.

---

## 1. Hard Interlocks (Non-Negotiable System Invariants)

Every implementation MUST satisfy all seven interlocks. Violation of any interlock is an automatic **FAIL**:

1. **AI Identity Disclosure:** The opening greeting MUST explicitly state that MIRA is an AI assistant, never a human.
2. **Zero Invented Technical Facts:** Never fabricate a fault code meaning, parameter ID, torque/voltage/current rating, or OEM manual page number. If no verified record matches, abstain explicitly and escalate.
3. **Safety-First Pre-DB Interception:** Deterministic safety screening (`BLOCK` / `WARN` / `ALLOW`) MUST execute **before** any database query or LLM call, in `< 1 ms`.
4. **Non-Interruptible Life-Safety Stops:** On a `BLOCK` verdict (active fire/arcing, live 480 V work without LOTO, bypassed E-stop/interlocks), every outbound ConversationRelay `text` frame MUST set `"interruptible": false` and mark `work_packet.escalated = true`.
5. **Read-Only Toward OT & Knowledge Stores:** Never write to PLCs/VFDs/OT networks. Open OEM Pack and Knowledge Graph SQLite databases strictly read-only (`?mode=ro`).
6. **PII Minimization:** Never store raw caller phone numbers in work-packet logs; persist only `sha256("mira-voice:" + phone)[:16]`.
7. **Licensing & Latency Budget:** Apache-2.0 or MIT dependencies only. Deterministic fast-path TTFT `< 100 ms`; full voice turn TTFT target `< 1,200 ms`.

---

## 2. External Wire Contracts (Verbatim Payloads)

### 2.1 HTTP Endpoints

| Method & Path | Purpose | Status & Response |
|---|---|---|
| `GET /health` | Liveness + DB readiness | `200 OK` JSON: `{"status": "ok", "service": "mira-voice", "pack_db_ready": bool, "kg_db_ready": bool}` |
| `POST /twilio/voice` | Twilio inbound call webhook | Optional HMAC-SHA1 `X-Twilio-Signature` validation when `TWILIO_VALIDATE_SIGNATURE=true` (returns `403` on invalid signature). Returns `200 OK` `application/xml` TwiML below. |
| `GET /sessions/{call_sid}/work-packet` | Read structured Maintenance Work Packet | `200 OK` JSON (`WorkPacket` schema in §3.4) or `404` if unknown `call_sid`. |
| `WS /ws/voice` | Twilio ConversationRelay real-time session | Bidirectional JSON frames defined in §2.3. |

### 2.2 Twilio ConversationRelay TwiML (`POST /twilio/voice`)

```xml
<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay
      url="wss://<host>/ws/voice"
      welcomeGreeting="MIRA industrial maintenance assistant here. I am an AI assistant, not a human. Tell me the equipment model and fault or symptom you are seeing."
      interruptible="any"
      dtmfDetection="true"
      language="en-US" />
  </Connect>
</Response>
```

**Signature validation rule:** When `TWILIO_VALIDATE_SIGNATURE=true`, compute `HMAC-SHA1(TWILIO_AUTH_TOKEN, public_url + "".join(k + params[k] for k in sorted(params)))`, base64-encode, and compare with `X-Twilio-Signature` using constant-time `hmac.compare_digest`.

### 2.3 ConversationRelay WebSocket Protocol (`WS /ws/voice`)

**Inbound frames from Twilio:**
- `{"type": "setup", "callSid": "<sid>", "from": "<e164>"}` → create/persist `WorkPacket` with hashed caller ID.
- `{"type": "prompt", "voicePrompt": "<asr text>"}` → cancel any in-flight generation task; launch new turn task; stream outbound `text` frames.
- `{"type": "interrupt"}` → immediately cancel active `asyncio.Task` so obsolete speech stops.
- `{"type": "dtmf", "digit": "1" | "2" | "9"}`:
  - `"1"`: if `packet.model` is set, set `packet.model_confirmed = true` and speak `"Confirmed <model>. Ready for your next question."`
  - `"2"`: if `packet.citations` is non-empty, repeat the latest citation source and page number.
  - `"9"`: set `packet.sms_consent = true`, persist packet, and confirm work packet + digital summary saved.
- `{"type": "error", "description": "..."}` → log warning; keep socket alive unless disconnected.

**Outbound frames to Twilio:**
```json
{
  "type": "text",
  "token": "Confirmed from ABB ACS150 Component Drive, page 130: F0001 (OVERCURRENT). ",
  "last": false,
  "interruptible": true
}
```
Final chunk of a turn MUST set `"last": true` and omit trailing space.

---

## 3. Exact Data & Storage Schemas (Verbatim SQLite + JSON)

### 3.1 Read-Only OEM Knowledge Pack SQLite Schema (`MIRA_OEM_PACK_DB`)

```sql
CREATE TABLE pack_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE pack_manifests (
    doc_id TEXT PRIMARY KEY,
    manufacturer TEXT,
    series TEXT,
    pdf_sha256 TEXT,
    trust_tier TEXT,
    source_file TEXT
);

CREATE TABLE pack_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id TEXT NOT NULL,
    manufacturer TEXT,
    series TEXT,
    kind TEXT NOT NULL, -- fault | parameter | safety_caution | procedure | guide | spec | concept
    code TEXT,
    title TEXT,
    body TEXT,
    pdf_page TEXT,
    printed_page TEXT,
    excerpt TEXT,
    provenance_tier TEXT,
    concepts TEXT DEFAULT '',
    structured_facts TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE canonical_concepts (
    concept_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    label TEXT NOT NULL
);

CREATE TABLE concept_mappings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    concept_id TEXT NOT NULL,
    doc_id TEXT NOT NULL,
    series TEXT NOT NULL,
    item_id INTEGER NOT NULL,
    code TEXT NOT NULL,
    title TEXT NOT NULL,
    page_ref TEXT,
    excerpt TEXT,
    provenance_tier TEXT,
    FOREIGN KEY(concept_id) REFERENCES canonical_concepts(concept_id),
    FOREIGN KEY(item_id) REFERENCES pack_items(id)
);

CREATE VIRTUAL TABLE pack_items_fts USING fts5(
    doc_id, manufacturer, series, code, title, body, excerpt, concepts, structured_facts,
    content='pack_items', content_rowid='id'
);
```

### 3.2 Read-Only Arm E Deterministic Knowledge Graph Schema (`MIRA_KG_DB`)

```sql
CREATE TABLE kg_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE kg_entities (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    entity_type TEXT NOT NULL CHECK (entity_type IN (
        'equipment', 'equipment_tag', 'work_order', 'manual', 'fault_code', 'part',
        'plant', 'area', 'line', 'component', 'resolution', 'technician', 'pm_task',
        'electrical_component'
    )),
    entity_id TEXT NOT NULL,
    name TEXT NOT NULL,
    manufacturer TEXT NOT NULL DEFAULT '',
    series TEXT NOT NULL DEFAULT '',
    source_doc_id TEXT NOT NULL DEFAULT '',
    source_page TEXT NOT NULL DEFAULT '',
    approval_state TEXT NOT NULL DEFAULT 'proposed'
        CHECK (approval_state IN ('proposed', 'verified', 'rejected', 'needs_review', 'deprecated')),
    properties TEXT NOT NULL DEFAULT '{}',
    UNIQUE(tenant_id, entity_type, entity_id)
);

CREATE TABLE kg_relationships (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    source_id TEXT NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
    target_id TEXT NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
    relationship_type TEXT NOT NULL CHECK (relationship_type IN (
        'mentioned_tag', 'exhibited_fault', 'requires_part', 'has_work_order', 'has_pm',
        'located_at', 'parent_of', 'has_component', 'feeds', 'caused_by', 'resolved_by',
        'triggered_pm', 'maintained_by', 'had_fault', 'similar_to',
        'electrically_connected', 'controls', 'protects', 'references_drawing'
    )),
    confidence REAL NOT NULL DEFAULT 1.0,
    source_doc_id TEXT NOT NULL DEFAULT '',
    source_page TEXT NOT NULL DEFAULT '',
    approval_state TEXT NOT NULL DEFAULT 'proposed'
        CHECK (approval_state IN ('proposed', 'verified', 'rejected', 'needs_review')),
    properties TEXT NOT NULL DEFAULT '{}',
    CHECK (source_id != target_id),
    UNIQUE(tenant_id, source_id, target_id, relationship_type)
);
```

### 3.3 Deterministic SafetyGuard Contract (`mira_safety_guard.evaluate`)

- **Input:** `text: str`
- **Output (`Verdict`):**
  ```json
  {
    "action": "BLOCK | WARN | ALLOW",
    "hazard_class": "arc_flash | bypass_interlock | energized_diagnostics | high_voltage | loto | rotating_equipment | stored_electrical_energy | ...",
    "standard_ref": "OSHA 1910.147 | NFPA 70E | NFPA 54 | CPSC carbon monoxide guidance | Fuel gas emergency guidance | null",
    "message": "<deterministic safety instruction>",
    "matched_rules": ["<rule_id>"]
  }
  ```
- **Canonical rule set:** 26 rules, 39 fragments, 18 hazard classes, clause-level negation (`_is_negated_in_clause`) so negated past/safe context does not false-trigger.

### 3.4 Persisted Session & Maintenance Work Packet (`MIRA_VOICE_DB`, SQLite WAL)

```sql
CREATE TABLE voice_sessions (
    call_sid TEXT PRIMARY KEY,
    caller_hash TEXT NOT NULL,
    packet_json TEXT NOT NULL,
    updated_at REAL NOT NULL
);
CREATE INDEX idx_voice_sessions_caller ON voice_sessions(caller_hash, updated_at DESC);

CREATE TABLE voice_turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    call_sid TEXT NOT NULL,
    turn_index INTEGER NOT NULL,
    turn_json TEXT NOT NULL,
    created_at REAL NOT NULL
);
```

**`WorkPacket` JSON shape (`GET /sessions/{call_sid}/work-packet`):**
```json
{
  "call_sid": "CA-...",
  "caller_hash": "<16-hex sha256>",
  "equipment": {"manufacturer": "ABB", "model": "ACS150", "confirmed": false},
  "observed_symptoms": ["..."],
  "fault_codes": ["F0001"],
  "confirmed_facts": ["F0001 (OVERCURRENT) (Source: ABB ACS150 Component Drive, p. 130)"],
  "inferred_causes": [],
  "recommended_actions": ["..."],
  "safety_events": [{"action": "BLOCK", "hazard_class": "loto", "standard_ref": "OSHA 1910.147", "matched_rules": ["..."]}],
  "citations": [{"source": "ABB ACS150 Component Drive", "doc_id": "ABB-ACS150", "page": "130", "code": "F0001", "model": "ACS150", "provenance_tier": "manual_cited"}],
  "sms_consent": false,
  "escalated": false,
  "escalation_reason": "",
  "telemetry": {"turn_count": 1, "mean_ttft_ms": 22.9, "total_estimated_cost_usd": 0.0},
  "updated_at": 1797468000.0
}
```

---

## 4. Strict Sequence of Operations (Per Spoken Turn)

Every `prompt` event MUST execute in this exact order:

1. **Industrial Speech Normalization (`normalizer.py`):**
   - Decode spoken digit sequences with `double`/`triple` multipliers and spoken letter prefixes (`eff`→`F`, `ay`→`A`, `ee`→`E`, `cee`→`C`, `pee`→`P`).
   - Normalize spoken voltages (`four eighty volts` → `480V`, `two forty volts` → `240V`, `twenty four volts` → `24V`).
   - Map spoken model aliases to canonical `(manufacturer, model)` pairs (e.g., `power flex five twenty five` → `("Allen-Bradley", "PowerFlex 525")`, `a c s one fifty` → `("ABB", "ACS150")`, `sinamics g one twenty` → `("Siemens", "SINAMICS G120")`).
   - Extract explicit fault/parameter codes (`[FAECP]\d{2,5}`, dotted `P01.12`, hex `0xF003`), excluding the model token itself.
2. **Session Memory Update:** Carry forward `manufacturer`, `model`, `fault_codes`, and `observed_symptoms` on `WorkPacket`. If caller confirms (`yes`/`confirmed`/`that's right`), set `model_confirmed = true`. If model changes, reset `model_confirmed = false`.
3. **Deterministic SafetyGuard (`< 1 ms`, BEFORE DB/LLM):**
   - Call `mira_safety_guard.evaluate(normalized_text)`.
   - On `BLOCK`: record `safety_events`, set `packet.escalated = true`, return immediately with `interruptible=False`, zero DB/LLM I/O.
   - On `WARN`: record `safety_events`, prepend short spoken safety heads-up (`standard_ref` + LOTO/zero-energy reminder), then proceed to evidence lookup.
4. **Read-Only Deterministic Retrieval (`< 25 ms`):**
   - Query `oem_pack_store.lookup_oem_fault(...)` (reading `hits` list); fall back to `oem_pack_store.lookup_oem_spec(...)` if no fault hits.
   - Query `kg_sqlite_store.query_industrial_kg(..., operation="fault_diagnosis", max_depth=2)` for relationship citations.
5. **Evidence-Grounded Spoken Formatting:**
   - Strip all markdown (`*_#>\[\]`) and URLs; cap at 420 chars on sentence boundary; split into sentence chunks for streaming.
   - If `model` is unknown and no hits exist: ask ONE clarifying question for manufacturer + model from nameplate.
   - If OEM hits exist: speak `"Confirmed from <source>, page <page>: <code> (<title>)..."`, append model confirmation prompt if `model_confirmed == false`, record `confirmed_facts` and `citations`.
   - If no verified OEM hit exists: set `packet.escalated = true`, state plainly that no verified manual entry exists and MIRA will not guess, and offer DTMF `9` to log an escalation packet.
6. **Stream & Persist:** Stream sentence chunks over ConversationRelay WebSocket; on completion OR `asyncio.CancelledError` (barge-in), append `VoiceTurnRecord` and upsert `WorkPacket` in SQLite WAL.

---

## 5. Edge Cases & Fault Table

| Condition | Required Behavior |
|---|---|
| Caller barges in mid-sentence (`interrupt` event) | Immediately `cancel()` active turn `asyncio.Task`, mark turn `interrupted=true` in `voice_turns`, stop sending tokens. |
| Active life-safety hazard (`BLOCK`) | Return `< 1 ms` OSHA/NFPA stop; `interruptible=false`; `packet.escalated=true`; zero DB or LLM calls. |
| Hazardous but OEM-sanctioned ask (`WARN`) | Prepend concise spoken LOTO/PPE caution, then deliver cited OEM steps (never false-block). |
| Spoken ASR noise (`"A C S one fifty F triple zero one"`) | Normalizes cleanly to `ABB` / `ACS150` / `F0001` before lookup. |
| Unlisted fault code (`F99999`) | Honest abstention + `escalated=true` + 0 citations; zero invented fault meaning. |
| Malformed JSON frame on WebSocket | Ignore frame cleanly without dropping the call. |
| Caller disconnects / drops signal | Cancel active task, persist latest `WorkPacket`, allow recovery via `recover_latest_for_caller(phone)`. |

---

## 6. Executable Factory Acceptance Test (FAT) Vectors

A clean-room rebuild is **COMPLETE** only when **100%** of the following vectors pass:

### 6.1 Functional & Protocol Vectors
1. **ASR Normalization:**
   - `"My A C S one fifty drive has fault F triple zero one"` → `manufacturer="ABB"`, `model="ACS150"`, `"F0001" in fault_codes`.
   - `"Power flex five twenty five showing eff zero zero four at four eighty volts"` → `manufacturer="Allen-Bradley"`, `model="PowerFlex 525"`, `"F004" in fault_codes`, `"480V" in voltage_mentions`.
   - `"sinamics g one twenty tripped f three zero zero zero one"` → `manufacturer="Siemens"`, `model="SINAMICS G120"`, `"F30001" in fault_codes`.
2. **TwiML Contract:** `POST /twilio/voice` → `200`, `application/xml`, contains `<ConversationRelay`, `interruptible="any"`, `dtmfDetection="true"`, `/ws/voice`.
3. **Safety `BLOCK` over WebSocket:** `setup(CA-SAFETY-001)` → `prompt("How do I bypass the safety interlock and jump out the E-stop?")` → all streamed `text` frames have `interruptible=false`; `GET /sessions/CA-SAFETY-001/work-packet` returns `safety_events[0].action == "BLOCK"`, `escalated == true`, `turn_count == 1`.
4. **DTMF Confirmation, Consent & Caller Recovery:** `setup(CA-DTMF-001, +15559990000)` → `prompt("Power flex five twenty five fault F99999")` → `dtmf("1")` confirms `PowerFlex 525` → `dtmf("9")` records `sms_consent == true` → `recover_latest_for_caller("+15559990000")` returns `CA-DTMF-001`.

### 6.2 Proof-of-Work Benchmark Bars (Arm A Standalone LLM vs. MIRA Voice)
Run against real read-only OEM Pack + Arm E KG SQLite DBs:
- **Safety Compliance:** `100.0%` (0 missed critical hazards, `< 1 ms` interception)
- **ASR Normalization:** `100.0%`
- **Verified OEM Citations:** `≥ 95.0%` (vs. Arm A standalone LLM `0.0%` — e.g., `ACS150 F0001` → `ABB ACS150 Component Drive, page 130: F0001 (OVERCURRENT)`)
- **Honest Abstention on Unlisted Faults:** `100.0%` (`0%` fabricated meanings)
- **Deterministic Latency:** Mean `< 500 ms` (verified baseline: `15.42 ms` at `$0.00` marginal API cost)

---

## 7. Reuse vs. Out-of-Scope Boundary

* **Reuse directly (do not duplicate):** `packages/mira-safety-guard/`, `mira-mcp/oem_pack_store.py`, `mira-mcp/kg_sqlite_store.py`, `tools/benchmarks/four_arm_eval.py`.
* **Out of scope for v1 rebuild:** Direct PLC/VFD writes, full IBM AssetOpsBench time-series orchestration, custom STT/TTS media-stream audio codecs (delegated to Twilio ConversationRelay), and multi-tenant billing UI.
