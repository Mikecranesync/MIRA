---
name: photo-ingest-watcher
description: Ingest new equipment photos (Google Drive folder or Takeout ZIPs) into the MIRA knowledge base. Use when the user asks to pull, watch or batch-ingest equipment photos; paid vision calls and KB writes need user approval.
# Manual-only: spends paid vision calls and writes the knowledge base. Never auto-invoke.
disable-model-invocation: true
---

> **Spends money and writes the knowledge base.** Both the dry run and the real run of
> `mira-core/scripts/ingest_equipment_photos.py` call the paid Anthropic Vision API (about $0.01
> per photo; `--dry-run` only skips the database write). Before any run, state the photo count and
> the estimated cost, get the user's explicit OK, and pass `--max-cost <USD>`. Run against
> `--config stg` first; any `prd` run needs a separate explicit approval.
>
> **Photos are customer data.** Rows must stay `is_private=true` (the script's local-path rule
> enforces it). Never pass `--source-prefix` or a URL that changes provenance, and never commit photos.

## Overview

Watch for new equipment photos and trigger the MIRA equipment photo ingest
pipeline. Supports two modes: Google Drive monitoring (remote) and local
Takeout ZIP processing.

## Full Pipeline (Takeout ZIPs -> MIRA KB)

For bulk ingest from Google Takeout exports, in two steps.

**1. Organize and preview (no paid calls).** The wrapper's `--dry-run` organizes the photos into
`<workdir>/organized_media` and lists them, then exits before any classification or ingest:

```bash
bash tools/mira_photo_pipeline.sh --workdir /path/to/takeout --dry-run
```

**2. Ingest, after approval.** State the photo count and estimated cost, get the user's OK, then
run the ingest script directly on the organized folder with the approved cap:

```bash
doppler run --project factorylm --config stg -- \
  python3 mira-core/scripts/ingest_equipment_photos.py \
    --incoming-dir /path/to/takeout/organized_media --no-move --max-cost <approved USD>
```

Do not use the wrapper's `--local-ingest` for this. It forwards no `--max-cost` (the script's
default `0` means no limit), it passes `--source-prefix takeout`, and after a preview it finds no
newly organized files and exits without ingesting.

## Drive Folder Monitoring

The `gws` commands below are not verified against the installed CLI. Check the syntax with
`gws drive --help` before use, or use `tools/mira_photo_pipeline.sh`, whose flags (`--workdir`,
`--dry-run`, `--upload`, `--local-ingest`, `--include-low`) are verified.

### 1. List new files in the MIRA Drive folder

```bash
doppler run --project factorylm --config stg -- \
  gws drive files list \
    --params "{\"q\": \"'${MIRA_DRIVE_FOLDER_ID}' in parents and mimeType contains 'image/'\", \"pageSize\": 50, \"orderBy\": \"createdTime desc\"}" \
    --format table
```

### 2. Download new files to incoming/

For each file not already in `mira-core/data/equipment_photos/processed/`:

```bash
gws drive files get \
  --params "{\"fileId\": \"FILE_ID\", \"alt\": \"media\"}" \
  > mira-core/data/equipment_photos/incoming/FILENAME
```

### 3. Run MIRA ingest (dry run first; the dry run still spends, so it needs the OK too)

```bash
doppler run --project factorylm --config stg -- \
  python3 mira-core/scripts/ingest_equipment_photos.py --dry-run --max-cost <approved USD>
```

Review output. If results look correct and the user approves, run without `--dry-run`:

```bash
doppler run --project factorylm --config stg -- \
  python3 mira-core/scripts/ingest_equipment_photos.py --max-cost <approved USD>
```

### 4. Verify NeonDB insertion

```bash
doppler run --project factorylm --config stg -- \
  python3 -c "
import sys; sys.path.insert(0, 'mira-core/mira-ingest')
from db.neon import health_check
hc = health_check()
print(f'Knowledge entries: {hc[\"knowledge_entries\"]}')"
```

## Rate Limits

- Max 10 GWS API calls per minute (Drive list + download)
- 1s sleep between Claude Vision classification calls (built into ingest script)
- Daily Drive API quota: ~12,000 queries/user/day

## Error Handling

- **GWS auth expired (exit 2):** Re-authenticate with `gws auth login -s drive`
- **Drive folder not found:** Verify `MIRA_DRIVE_FOLDER_ID` in Doppler
- **Claude Vision rate limit:** The ingest script has built-in 1s sleep between calls
- **NeonDB connection error:** Verify `NEON_DATABASE_URL` in Doppler, check network

## Post-Run Summary

After ingest completes, report to the user:
1. Number of photos processed
2. Confirmed nameplates (high/medium/low confidence counts)
3. Equipment types found (motor, vfd, pump, etc.)
4. Any errors or warnings
5. Current NeonDB knowledge_entries total count
