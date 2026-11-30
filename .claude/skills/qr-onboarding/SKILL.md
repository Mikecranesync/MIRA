---
name: qr-onboarding
description: Use when generating Avery QR label sheets, registering assets for QR scan onboarding, or building a customer QR onboarding pack (tools/qr-label-pdf.py, tools/qr-register-assets.py).
# Manual-only: Mode 4 writes asset_qr_tags rows, and Mode 3 reads a customer's asset list.
disable-model-invocation: true
---

# qr-onboarding

Generate QR label sheets, register assets in NeonDB, and produce customer onboarding packs for MIRA.

Run every command from the repo root.

> **Before Mode 3 or Mode 4:** these touch real tenant data. Use `--tenant-id` only for a
> tenant the user names. Rehearse with `--config stg`. Mode 4 against `--config prd` writes
> production rows: show the user the tenant id and the tag list and get an explicit yes first.
> Label PDFs for real tenants go outside the repo (a scratch folder), never into `tools/` or
> a commit.

## Modes

### Mode 1 — Demo sheet (sales tool, zero-account)
Generates a 5-VFD Avery 5163 sheet pre-loaded with demo tags. No NeonDB needed.

```bash
python3 tools/qr-label-pdf.py \
  --demo \
  --tenant "FactoryLM Demo" \
  --format 5163 \
  --output tools/demo-sheet-5163.pdf
```

Output: `tools/demo-sheet-5163.pdf` — 10 labels (2 cols × 5 rows), each encoding `https://app.factorylm.com/m/<TAG>`.

### Mode 2 — Customer onboarding pack (from explicit tag list)
```bash
python3 tools/qr-label-pdf.py \
  --tags VFD-07,PUMP-03,COMP-01 \
  --tenant "Acme Manufacturing" \
  --format 5163 \
  --output <scratch-dir>/acme-labels.pdf
```

For address-size labels (30/sheet, Avery 5160):
```bash
python3 tools/qr-label-pdf.py \
  --tags VFD-07,PUMP-03 \
  --tenant "Acme" \
  --format 5160 \
  --output <scratch-dir>/acme-small.pdf
```

### Mode 3 — Pull all customer assets from NeonDB
```bash
doppler run --project factorylm --config stg -- python3 tools/qr-label-pdf.py \
  --from-db \
  --tenant-id <tenant-uuid> \
  --tenant "Acme Manufacturing" \
  --format 5163 \
  --output <scratch-dir>/acme-full-pack.pdf
```

### Mode 4 — Bulk-register new assets into NeonDB
From CLI (rehearse on `stg`; `prd` only after the user's yes):
```bash
doppler run --project factorylm --config stg -- python3 tools/qr-register-assets.py \
  --tenant-id <tenant-uuid> \
  --tags VFD-07,PUMP-03,COMP-01
```

From CSV (`asset_tag,asset_name` columns):
```bash
doppler run --project factorylm --config stg -- python3 tools/qr-register-assets.py \
  --tenant-id <tenant-uuid> \
  --csv <scratch-dir>/assets-import.csv
```

The tool is idempotent — safe to re-run; existing tags are skipped silently.

## QR scan URL format
All labels encode: `https://app.factorylm.com/m/<ASSET_TAG>`

Scan routing lives in `mira-web/src/routes/m.ts`; read it before describing where a scan
lands, because the routing has changed since this skill was written.

A QR scan is a UNS-certified direct connection (`.claude/rules/direct-connection-uns-certified.md`):
the tag identifies the asset. An unresolvable tag is rejected, never answered with a chat-style
"is this the right machine?" confirmation.

## Label layouts

| Format | Size | Per sheet | Best for |
|--------|------|-----------|----------|
| 5163 | 4" × 2" | 10 | Large asset tags, shipping labels, demo sheets |
| 5160 | 2.625" × 1" | 30 | Small assets, equipment tags, bulk rollout |

## Dependencies
```bash
python3 -m pip install reportlab "qrcode[pil]"
```

## Files
- `tools/qr-label-pdf.py` — PDF generator
- `tools/qr-register-assets.py` — NeonDB asset registration
- `tools/sample-labels.pdf` — 3-tag sample (VFD-07, VFD-CHOOSER, PUMP-REPORT)

## Related issues
- #429 — Polish QR test page into reusable branded template
- #430 — Avery label PDF generator (this tool)
- #431 — Wire Avery PDF into /admin/qr-print
- #432 — Unknown-asset auto-register PLG loop
- #433 — qr-onboarding Cowork skill
- #434 — Sales demo mode zero-account sheet
