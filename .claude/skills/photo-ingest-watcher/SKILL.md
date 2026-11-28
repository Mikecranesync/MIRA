---
name: photo-ingest-watcher
description: Monitor Google Drive for new equipment photos and trigger MIRA ingest pipeline
# Manual-only: runs with factorylm/prd secrets from a dev shell (CLAUDE.md hard constraint 4). Never auto-invoke.
disable-model-invocation: true
---

## Overview

Watch for new equipment photos and trigger the MIRA equipment photo ingest
pipeline. Supports two modes: Google Drive monitoring (remote) and local
Takeout ZIP processing.

## Full Pipeline (Takeout ZIPs -> MIRA KB)

For bulk ingest from Google Takeout exports:

```bash
doppler run --project factorylm --config prd -- \
  bash tools/mira_photo_pipeline.sh --workdir /path/to/takeout --local-ingest
```

Dry run first to see what would be processed:

```bash
doppler run --project factorylm --config prd -- \
  bash tools/mira_photo_pipeline.sh --workdir /path/to/takeout --dry-run
```

## Drive Folder Monitoring

### 1. List new files in the MIRA Drive folder

```bash
doppler run --project factorylm --config prd -- \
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

### 3. List what arrived — this skill stops here

```bash
ls -la mira-core/data/equipment_photos/incoming/
```

Report the file names and count to the human. **Do not run `ingest_equipment_photos.py` from this
skill**, not even `--dry-run`: the dry run still sends every photo to a paid vision model with no
cost limit, and a live run writes under whatever `MIRA_TENANT_ID` the shell has and can alter the
database schema. Classification and import go through the governed ingest path, with a verified
tenant, a stated budget, and staging before production (`docs/environments.md`). Never run it with
`factorylm/prd` secrets from a dev shell.

## Rate Limits

- Max 10 GWS API calls per minute (Drive list + download)
- Daily Drive API quota: ~12,000 queries/user/day

## Error Handling

- **GWS auth expired (exit 2):** Re-authenticate with `gws auth login -s drive`
- **Drive folder not found:** Verify `MIRA_DRIVE_FOLDER_ID` in Doppler

## Post-Run Summary

After the download, report to the user:
1. Number of new photos downloaded to `incoming/`
2. Their file names
3. Any Drive errors
4. That classification and import have NOT run and need the governed ingest path
