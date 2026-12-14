# FactoryLM Partner API v1 & Hosted Read-Only MCP Quickstart

Connect AI assistants, industrial diagnostic tools, and external CMMS integrations to FactoryLM's read-only OEM fault, specification, and cross-vendor crosswalk catalog over HTTPS.

> **OpenAPI 3.1 Specification:** [factorylm-partner-api-v1.openapi.yaml](./factorylm-partner-api-v1.openapi.yaml) (covers strictly the shipped `/api/v1/faults`, `/api/v1/specs`, `/api/v1/crosswalk`, and `/api/v1/mcp/` endpoints).

---

## Verified Capabilities & Architecture Scope

- **Base URL:** `https://app.factorylm.com` (set `FACTORYLM_BASE_URL` without a trailing slash).
- **Read-only clean-room catalog:** All `/api/v1/*` REST and MCP responses return structured equipment metadata, verifiable citations, and clean-room `structured_facts` only (`doc_id`, `manufacturer`, `series`, `kind`, `code`, `title`, `pdf_page`, `printed_page`, `pdf_sha256`, `provenance_tier`, `trust_tier`, `source_url`, `source_title`, `source_publication`, `source_revision`, `structured_facts`). Verbatim OEM manual prose (`body`, `excerpt`) and host filesystem paths are stripped by construction.
- **Extraction-bound provenance:** Only owner-approved public OEM packs (`oem_pack_approvals` with matching `pdf_sha256` and `extraction_sha256`) are eligible for external retrieval. Catalog pack coverage expands only as packs complete provenance and legal review; query results return `status: "not_found"` with `items: []` when a model or code is not in the approved catalog rather than guessing.
- **Deterministic safety guard first:** Every REST lookup and MCP `tools/call` runs `mira-safety-guard` (OSHA 1910.147 LOTO, NFPA 70E energized-work, and fuel-gas rules) **before** querying the database:
  - `BLOCK` requests never query the catalog (`HTTP 403` with `refusal.code: "unsafe_request"` on REST; `status: "safety_stop"` on MCP).
  - `WARN` requests return grounded citations paired with a `safety_notice` object.
- **Strict scope boundaries:** The external Partner API and Hosted MCP server expose **only read-only knowledge lookups**. They do **not** read live PLC tags, write to CMMS work orders, execute internal ops agents, or modify plant state.

---

## Authentication, Quotas & Key Lifecycle

- **Header:** `Authorization: Bearer <FACTORYLM_API_KEY>` (keys start with `flm_pk_`).
- **Storage:** Plaintext keys are emitted once at minting time; FactoryLM stores only the SHA-256 hex digest in `i3x_api_keys`.
- **Self-serve trial keys:** Signed-in Hub workspaces can mint up to 3 `trial-50-per-day` keys via `POST /api/partner-keys`, list metadata via `GET /api/partner-keys`, and revoke a key via `DELETE /api/partner-keys?id=<uuid>`.
- **Paid API subscription keys:** Completing Stripe checkout for the Fault & Parts API plan mints a tenant-scoped `founding-api-499` key, binds it to the Stripe subscription, and emails the plaintext key once.
- **Automatic revocation:** When a Stripe subscription is deleted (`customer.subscription.deleted`) or enters a terminal non-payment state (`canceled`, `unpaid`, `incomplete_expired`), all active keys for that subscription's tenant are automatically and idempotently disabled (`enabled = false`), returning `HTTP 401` immediately without affecting other tenants.
- **Rate limits & daily quotas** (shared across `/api/v1/faults`, `/api/v1/specs`, `/api/v1/crosswalk`, and `/api/v1/mcp/`, partitioned by tenant + key):
  - **Burst limit:** `60 requests / 60 seconds` (`X-RateLimit-Limit`, `X-RateLimit-Remaining`).
  - **Daily quota:** `50 requests / 24 hours` for `trial-50-per-day` keys; `1,000 requests / 24 hours` for `founding-api-499` keys (`X-RateLimit-Daily-Limit`, `X-RateLimit-Daily-Remaining`).
  - Exceeding either limit returns `HTTP 429` (`rate_limited` or `daily_quota_exceeded`) with a `Retry-After` header in seconds.
- **Caching:** Every `/api/v1/*` response sets `Cache-Control: no-store`.

---

## REST API Quickstart (`/api/v1/*`)

### 1. `curl`

```bash
export FACTORYLM_BASE_URL="https://app.factorylm.com"
export FACTORYLM_API_KEY="flm_pk_replace_with_your_key"

# OEM fault code lookup
curl -sS --get "${FACTORYLM_BASE_URL}/api/v1/faults" \
  -H "Authorization: Bearer ${FACTORYLM_API_KEY}" \
  --data-urlencode "q=overcurrent" \
  --data-urlencode "limit=5"

# OEM specification / parameter lookup
curl -sS --get "${FACTORYLM_BASE_URL}/api/v1/specs" \
  -H "Authorization: Bearer ${FACTORYLM_API_KEY}" \
  --data-urlencode "q=acceleration time" \
  --data-urlencode "limit=5"

# Cross-vendor Rosetta Stone crosswalk (by concept, query, or exact/multi-code ?code=)
curl -sS --get "${FACTORYLM_BASE_URL}/api/v1/crosswalk" \
  -H "Authorization: Bearer ${FACTORYLM_API_KEY}" \
  --data-urlencode "concept=fault:overcurrent" \
  --data-urlencode "limit=5"
```

### 2. Python (`httpx` / `requests`)

```python
import os
import requests

BASE_URL = os.environ.get("FACTORYLM_BASE_URL", "https://app.factorylm.com").rstrip("/")
API_KEY = os.environ["FACTORYLM_API_KEY"]
HEADERS = {"Authorization": f"Bearer {API_KEY}"}

resp = requests.get(
    f"{BASE_URL}/api/v1/faults",
    headers=HEADERS,
    params={"q": "overcurrent", "limit": 5},
    timeout=15,
)
resp.raise_for_status()
data = resp.json()

print("Status:", data["status"])
print("Advisory:", data["advisory"])
for item in data["items"]:
    print(f"{item['manufacturer']} {item['series']} {item['code']}: {item['title']} (PDF p.{item['pdf_page']})")
```

### 3. TypeScript (`fetch`)

```ts
const baseUrl = (process.env.FACTORYLM_BASE_URL ?? "https://app.factorylm.com").replace(/\/+$/, "");
const apiKey = process.env.FACTORYLM_API_KEY;
if (!apiKey) throw new Error("Set FACTORYLM_API_KEY");

const url = new URL(`${baseUrl}/api/v1/crosswalk`);
url.searchParams.set("concept", "fault:overcurrent");
url.searchParams.set("limit", "5");

const res = await fetch(url, {
  headers: { Authorization: `Bearer ${apiKey}` },
});
if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);

const body = await res.json();
console.log(body.status, body.items.length, body.advisory);
```

---

## Hosted Read-Only MCP Quickstart (`POST /api/v1/mcp/`)

FactoryLM exposes a stateless **Streamable-HTTP JSON-RPC 2.0 MCP server** at `POST https://app.factorylm.com/api/v1/mcp/` (`protocolVersion: "2025-03-26"`, `serverInfo.name: "factorylm-knowledge-mcp"`).

- **Trailing-slash behavior:** The canonical MCP endpoint is `https://app.factorylm.com/api/v1/mcp/` (matching Hub `trailingSlash: true`). Both `/api/v1/mcp/` and `/api/v1/mcp` bypass session middleware AND are served directly without a `308` redirect (`skipTrailingSlashRedirect: true` exemption in `next.config.ts`), so external MCP clients that omit the trailing slash will not hit a POST-to-GET redirect surprise. Always prefer the canonical `/api/v1/mcp/` URL in new configs.
- **Metering & body limits:** Every authenticated `POST` to `/api/v1/mcp/` — including handshake/discovery calls (`initialize`, `notifications/initialized`, `ping`, `tools/list`) as well as `tools/call` — counts toward the shared per-tenant burst (`60/min`) and daily (`50/day` trial or `1,000/day` paid) quota. Request bodies are bounded at **64 KiB** (`HTTP 413 Payload Too Large` if exceeded).
- **Unsupported HTTP methods:** `GET`, `DELETE`, `PUT`, and `PATCH` return `HTTP 405 Method Not Allowed` with `Allow: POST` (unauthenticated).

### Exposed Read-Only Tools (Strict 3-Tool Allowlist)

Every tool carries MCP annotations `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`. Any unknown, internal, or write tool call returns JSON-RPC `-32601` (`Method not found`) before touching the catalog.

| Tool | Purpose | Key Arguments |
|---|---|---|
| `lookup_oem_fault` | Cite-verified OEM fault codes, titles & `structured_facts` | `query` (required), `manufacturer`, `series` / `model`, `code`, `limit` (1–25) |
| `lookup_oem_spec` | Cite-verified OEM specs, parameters, safety cautions & `structured_facts` | `query` (required), `manufacturer`, `series` / `model`, `code`, `limit` (1–25) |
| `swap_equipment_crosswalk` | Cross-vendor fault & parameter Rosetta Stone crosswalk with `structured_facts` | `concept`, `query`, `code` (exact/multi-code filter, standalone or combined), `from_series` / `source_model`, `to_series` / `target_model`, `limit` (1–25) |

Every `tools/call` response returns **both** `content: [{ type: "text", text: JSON.stringify(payload) }]` and `structuredContent: payload`.

### Direct JSON-RPC 2.0 `curl` Example

```bash
# 1. Initialize handshake
curl -sS -X POST "${FACTORYLM_BASE_URL}/api/v1/mcp/" \
  -H "Authorization: Bearer ${FACTORYLM_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2025-03-26",
      "clientInfo": { "name": "curl-demo", "version": "1.0.0" }
    }
  }'

# 2. List available read-only tools
curl -sS -X POST "${FACTORYLM_BASE_URL}/api/v1/mcp/" \
  -H "Authorization: Bearer ${FACTORYLM_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }'

# 3. Call lookup_oem_fault
curl -sS -X POST "${FACTORYLM_BASE_URL}/api/v1/mcp/" \
  -H "Authorization: Bearer ${FACTORYLM_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 3,
    "method": "tools/call",
    "params": {
      "name": "lookup_oem_fault",
      "arguments": { "query": "overcurrent", "limit": 3 }
    }
  }'
```

### Claude Desktop Configuration

Claude Desktop supports remote Streamable-HTTP MCP servers via `mcp-remote` (or native remote MCP connector settings):

```json
{
  "mcpServers": {
    "factorylm-knowledge": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://app.factorylm.com/api/v1/mcp/",
        "--header",
        "Authorization: Bearer ${FACTORYLM_API_KEY}"
      ],
      "env": {
        "FACTORYLM_API_KEY": "flm_pk_replace_with_your_key"
      }
    }
  }
}
```

### Cursor Configuration (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "factorylm-knowledge": {
      "url": "https://app.factorylm.com/api/v1/mcp/",
      "headers": {
        "Authorization": "Bearer ${env:FACTORYLM_API_KEY}"
      }
    }
  }
}
```

### OpenAI Responses API Remote MCP Example (TypeScript)

```ts
import OpenAI from "openai";

const client = new OpenAI();

const response = await client.responses.create({
  model: "gpt-4.1",
  tools: [
    {
      type: "mcp",
      server_label: "factorylm-knowledge",
      server_url: "https://app.factorylm.com/api/v1/mcp/",
      headers: {
        Authorization: `Bearer ${process.env.FACTORYLM_API_KEY}`,
      },
      allowed_tools: [
        "lookup_oem_fault",
        "lookup_oem_spec",
        "swap_equipment_crosswalk",
      ],
      require_approval: "never",
    },
  ],
  input: "Look up verified overcurrent fault citations and verify the OEM manual page.",
});

console.log(response.output_text);
```

### Local Offline Stdio MCP Alternative

For air-gapped or offline bench workflows backed by an approved offline SQLite pack file, see [docs/partners/factorylm-api-quickstart.md](../partners/factorylm-api-quickstart.md) (`MIRA_MCP_PROFILE=external_readonly`).

---

## Legal, Attribution & Industrial Safety Notice

Every `/api/v1/*` and `/api/v1/mcp/` response returns the following canonical `advisory`:

> Structured technical facts extracted from public OEM documentation for interoperability; FactoryLM is not affiliated with or endorsed by the OEM. Confirm the exact equipment model and manual revision before acting, and follow your site lockout/tagout (LOTO) and zero-energy verification procedure.

- Always display `source_url`, `pdf_page`, `printed_page`, `source_publication`, and `source_revision` alongside any equipment fact surfaced to technicians.
- Always surface `safety_notice` warnings and stop execution immediately when `refusal.code === "unsafe_request"` or `status === "safety_stop"`.
- FactoryLM APIs provide reference assistance only and never replace qualified personnel, site LOTO procedures (OSHA 1910.147), arc-flash / energized-work rules (NFPA 70E), or the official manufacturer's instructions.
