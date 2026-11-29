---
name: photo-ingest-watcher
description: Reference for the equipment-photo ingest pipeline (Google Drive folder or Takeout ZIPs into the MIRA knowledge base). Use when the user asks to pull, watch or batch-ingest equipment photos. Customer-photo ingest is blocked until issue 6198 is fixed; explain that and stop.
# Manual-only: spends paid vision calls and writes the knowledge base. Never auto-invoke.
disable-model-invocation: true
---

> **Stop: do not run the ingest script on customer photos.** Tracked in
> [#6198](https://github.com/Mikecranesync/MIRA/issues/6198). Until it is fixed,
> `mira-core/scripts/ingest_equipment_photos.py` is unsafe for customer photos:
>
> - `--max-cost` does not count requests that fail or time out, so a run can spend past the
>   approved amount.
> - It ingests every image under `--incoming-dir` and writes each row under whatever
>   `MIRA_TENANT_ID` is set, so it is not bound to the approved batch or tenant.
> - Even on `--dry-run` it can copy photos into the checkout and add serial numbers and
>   descriptions to tracked files (`tests/regime3_nameplate/golden_labels/v1/real_photos.json`,
>   `mira-crawler/manual_scrape_targets.csv`).
>
> When the user asks to ingest equipment photos, say this, point to #6198, and stop. Do not run
> the script, `tools/mira_photo_pipeline.sh --local-ingest`, or `--upload`, with or without
> `--dry-run`.

## Overview

The pipeline ingests equipment photos (Google Takeout ZIPs or a Google Drive folder) into the
MIRA knowledge base. Pieces, for reference while #6198 is open:

- `tools/mira_photo_pipeline.sh` organizes Takeout ZIPs from `<workdir>/zips` into
  `<workdir>/organized_media` with the `takeout-photos` CLI. Its `--dry-run` only organizes and
  lists files, with no paid call and no ingest. Its `--local-ingest` path forwards no
  `--max-cost` and passes `--source-prefix takeout`.
- `mira-core/scripts/ingest_equipment_photos.py` classifies each photo with the paid Anthropic
  Vision API (about $0.01 per photo, also on `--dry-run`) and writes `knowledge_entries`.

Once #6198 lands, each run needs: the exact photo list and count, the estimated cost and a
`--max-cost`, the target tenant, and the user's explicit OK, on `--config stg` first. Rows stay
`is_private=true`; never pass `--source-prefix` or a URL that changes provenance, and never
commit photos.
