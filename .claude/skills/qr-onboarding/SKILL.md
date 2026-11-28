---
name: qr-onboarding
description: >-
  Generates Avery QR label sheets: a demo sheet, or a customer onboarding pack from an explicit tag list. Each QR opens app.factorylm.com/m/ followed by the asset tag. Use when printing QR labels or building a customer's onboarding pack (tools/qr-label-pdf.py).
# Manual-only: customer packs go to real customers. Never auto-invoke.
disable-model-invocation: true
---
# qr-onboarding

Generate QR label sheets and produce customer onboarding packs for MIRA.

## Modes

### Mode 1 — Demo sheet (sales tool, zero-account)
Generates a 5-VFD Avery 5163 sheet pre-loaded with demo tags. No NeonDB needed.

```bash
cd /Users/charlienode/MIRA
python3 tools/qr-label-pdf.py \
  --demo \
  --tenant "FactoryLM Demo" \
  --format 5163 \
  --output tools/demo-sheet-5163.pdf
```

Output: `tools/demo-sheet-5163.pdf` — 10 labels (2 cols × 5 rows), each encoding `https://app.factorylm.com/m/<TAG>`.

### Mode 2 — Customer onboarding pack (from explicit tag list)
```bash
cd /Users/charlienode/MIRA
python3 tools/qr-label-pdf.py \
  --tags VFD-07,PUMP-03,COMP-01 \
  --tenant "Acme Manufacturing" \
  --format 5163 \
  --output tools/acme-labels.pdf
```

For address-size labels (30/sheet, Avery 5160):
```bash
python3 tools/qr-label-pdf.py \
  --tags VFD-07,PUMP-03 \
  --tenant "Acme" \
  --format 5160 \
  --output tools/acme-small.pdf
```

### Database modes — withdrawn
The former Mode 3 (pull a tenant's assets from NeonDB) and Mode 4 (bulk-register
tags into NeonDB) are withdrawn from this skill. `tools/qr-label-pdf.py --from-db`
selects an `asset_name` column that the tracked `asset_qr_tags` schema
(`mira-core/mira-ingest/db/migrations/003_asset_qr_tags.sql`) does not have, and
`tools/qr-register-assets.py` discards the supplied name, so the two disagree.
Do not run either tool against any database from this skill, and never with
`factorylm/prd` secrets. Use Mode 2 with an explicit tag list instead.

## QR scan URL format
All labels encode: `https://app.factorylm.com/m/<ASSET_TAG>`

Unauthenticated scan → channel chooser (Telegram / Open WebUI / Guest Report)
Authenticated scan → `/c/new` with pending scan cookie (asset context pre-loaded)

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
- `tools/qr-register-assets.py` — NeonDB asset registration (not used by this skill; see Database modes)
- `tools/sample-labels.pdf` — 3-tag sample (VFD-07, VFD-CHOOSER, PUMP-REPORT)

## Related issues
- #429 — Polish QR test page into reusable branded template
- #430 — Avery label PDF generator (this tool)
- #431 — Wire Avery PDF into /admin/qr-print
- #432 — Unknown-asset auto-register PLG loop
- #433 — qr-onboarding Cowork skill
- #434 — Sales demo mode zero-account sheet
