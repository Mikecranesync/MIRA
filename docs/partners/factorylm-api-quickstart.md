# FactoryLM Fault & Parts API quickstart

Use the FactoryLM Fault & Parts API to look up OEM fault codes, specifications, and cross-vendor mappings from a CMMS or integration. Ask your MIRA administrator for the Hub base URL and an enabled i3X bearer key for your tenant. Keep the key in your integration's secret store.

## Make a lookup

Set `FACTORYLM_BASE_URL` to the supplied HTTPS URL without a trailing slash. Load the key into `FACTORYLM_API_KEY` from your secret store before running the examples.

### Faults

```sh
curl --silent --show-error --get "${FACTORYLM_BASE_URL}/api/v1/faults" \
  --header "Authorization: Bearer ${FACTORYLM_API_KEY}" \
  --data-urlencode "q=overvoltage" \
  --data-urlencode "limit=5"
```

### Specifications and parameters

```sh
curl --silent --show-error --get "${FACTORYLM_BASE_URL}/api/v1/specs" \
  --header "Authorization: Bearer ${FACTORYLM_API_KEY}" \
  --data-urlencode "q=acceleration time" \
  --data-urlencode "limit=5"
```

### Cross-vendor mappings

```sh
curl --silent --show-error --get "${FACTORYLM_BASE_URL}/api/v1/crosswalk" \
  --header "Authorization: Bearer ${FACTORYLM_API_KEY}" \
  --data-urlencode "concept=fault:overcurrent" \
  --data-urlencode "limit=5"
```

Fault and spec lookups take `q` and accept `manufacturer`, `series`, and `code` as optional filters. Crosswalk requires a canonical `concept` ID or `q` and accepts optional `from_series` and `to_series` filters. When both are supplied, `concept` determines the lookup. Use exact catalog labels for the filters. `limit` defaults to 10 and caps results at 25. A missing required value or invalid limit returns HTTP 400.

## Handle responses

- Successful lookups return `status: "ok"` and `items` backed by approved public OEM evidence. Keep the citation with each result and use `source_url` to open the OEM document. `pdf_page` is the page position in the PDF and `printed_page` is the page label when available. `pdf_sha256` identifies the exact PDF, and `trust_tier` describes its trust classification. Crosswalk results cite both the source and target entries.
- An empty lookup returns HTTP 200 with `status: "not_found"` and `items: []`. `catalogAvailable: false` distinguishes an unavailable schema from a lookup miss. An unexpected catalog failure returns HTTP 503 with no items.
- HTTP 401 means the bearer key is missing, invalid, or disabled. The three endpoints share a limit of 60 requests per 60 seconds per tenant and key in each Hub process. Use `X-RateLimit-Limit` and `X-RateLimit-Remaining` to pace requests. After HTTP 429, wait the number of seconds in `Retry-After` before retrying.
- Surface any `safety_notice` alongside the result. HTTP 403 with `refusal.code: "unsafe_request"` means the safety guard declined the lookup. Stop the lookup flow and surface the refusal. Confirm the equipment model and manual revision before relying on a crosswalk.

## Connect a local MCP client

Use the external tool profile for a local MCP process. From a MIRA checkout, create a Python 3.12 environment and install `mira-mcp/requirements.txt`. Have your administrator supply an approved offline OEM pack SQLite file. Choose a separate writable file in an existing local directory for MCP runtime state. [MCP profiles](../../mira-mcp/mcp_profile.py)

Configure your MCP client to launch this command from `mira-mcp/` with the environment's Python interpreter.

```sh
MIRA_MCP_PROFILE=external_readonly \
MIRA_OEM_PACK_DB=/path/to/approved/mira_offline_packs.db \
MIRA_DB_PATH=/path/to/local/mira-mcp-runtime.db \
python -c 'from server import mcp; mcp.run(transport="stdio")'
```

The stdio process exposes `lookup_oem_fault`, `lookup_oem_spec`, and `swap_equipment_crosswalk` through the external MCP allowlist. These tools read the configured offline pack file. The `MCP_REST_API_KEY` startup message refers to the separate legacy HTTP server. The HTTP examples above use the Hub catalog and its tenant bearer key. [MCP server](../../mira-mcp/server.py)
