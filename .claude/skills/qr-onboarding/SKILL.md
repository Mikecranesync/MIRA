---
name: qr-onboarding
description: >-
  Generates Avery QR label sheets for demos and internal testing (tools/qr-label-pdf.py). Each QR opens app.factorylm.com/m/ followed by the asset tag. Not for customer labels: the printed code is not tied to one customer.
# Manual-only. Demo/internal labels only. Never auto-invoke.
disable-model-invocation: true
---
# qr-onboarding

Generate QR label sheets for demos and internal testing.

**Not for customer labels.** The QR encodes only the asset tag. The same tag (say `PUMP-03`) can
exist for two customers, and an unauthenticated scan resolves the tag globally, so a label printed
"for" one customer can open another customer's setup. Until labels carry a verified, customer-bound
asset identity, do not print or ship labels for a customer from this skill; ask the human.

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

### Mode 2 — Internal test sheet (explicit tag list, demo tenant only)
```bash
cd /Users/charlienode/MIRA
python3 tools/qr-label-pdf.py \
  --tags VFD-07,PUMP-03,COMP-01 \
  --tenant "FactoryLM Demo" \
  --format 5163 \
  --output tools/test-labels.pdf
```

For address-size labels (30/sheet, Avery 5160):
```bash
python3 tools/qr-label-pdf.py \
  --tags VFD-07,PUMP-03 \
  --tenant "FactoryLM Demo" \
  --format 5160 \
  --output tools/test-small.pdf
```

### Database modes — withdrawn
The former Mode 3 (pull a tenant's assets from NeonDB) and Mode 4 (bulk-register
tags into NeonDB) are withdrawn from this skill. `tools/qr-label-pdf.py --from-db`
selects an `asset_name` column that the tracked `asset_qr_tags` schema
(`mira-core/mira-ingest/db/migrations/003_asset_qr_tags.sql`) does not have, and
`tools/qr-register-assets.py` discards the supplied name, so the two disagree.
Do not run either tool against any database from this skill, and never with
`factorylm/prd` secrets.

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
