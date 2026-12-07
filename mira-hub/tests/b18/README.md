# Unfamiliar OEM manuals · Pilot web acceptance

This suite implements the browser and Hub portions of the [first-customer tracker](https://github.com/Mikecranesync/MIRA/issues/5232). It records checkpoints 1–8 on desktop (1440×900) and phone (390×844). Release qualification also needs the deploy/SAT receipt for the expected SHA, the separate public commercial checks, and the private customer signoff.

## Local fixture check

Get the following OEM files and keep the original bytes. A revised download fails the SHA-256 check. The FactoryLM manual harvest contains copies under `tools/colab/public_manuals/sources_yaml`.

| Local filename | OEM reference | Expected answer | Printed and PDF page |
| --- | --- | --- | --- |
| `SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING.pdf` | [Schneider Electric NVE41295.06](https://download.schneider-electric.com/files?p_Doc_Ref=NVE41295) | ACC, 3.0 s | 100 |
| `SIEMENS_SINAMICS_G120C_LIST.pdf` | [Siemens A5E33840768, 02/2023](https://cache.industry.siemens.com/dl/files/922/109817922/att_1133717/v1/G120C_list_man_0223_en-US.pdf) | p1120, 10.000 s | 150 |

From `mira-hub` run:

```sh
B18_MANUAL_DIR=/path/to/pdfs bunx playwright test -c tests/b18/playwright.config.ts --project=fixtures
```

This extracts the pinned PDF pages locally. The fixture tests use no Hub or inference services.

## Hub journey

Use an explicitly approved Hub and inference budget. Supply `B18_HUB_URL` (include `/hub` if it is the deployed base path), the complete `B18_EXPECTED_SHA`, and `B18_MANUAL_DIR`. Provide three synthetic credential pairs via environment variables with suffixes `_EMAIL` and `_PASSWORD`:

- `B18_ALPHA` controls a seeded notebook, asset, and uploaded image. Supply their IDs as `B18_ALPHA_NOTEBOOK_ID`, `B18_ALPHA_ASSET_ID`, and `B18_ALPHA_PHOTO_ID`. The run first checks that Alpha can read each object.
- `B18_BETA_DESKTOP` and `B18_BETA_PHONE` belong to separate empty workspaces with no seeded docs. Use fresh synthetic workspaces on repeat runs. Supply only the Beta credential pair for the selected browser project when running one viewport.

With these values provided securely in the environment, run:

```sh
B18_RUN_JOURNEY=1 bunx playwright test -c tests/b18/playwright.config.ts --project=desktop --project=phone
```

The run makes one manual question per PDF, one photo question, and one deliberate Stop check per viewport. It retains the test project and saves a clearly marked synthetic Passdown in Beta. The runner makes no equipment writes. Keep `test-results/` private. The JSON report and attachments hold the health response, access-control statuses, PDF hashes, and screenshots. A failed prerequisite leaves subsequent steps untested. The suite checks the exact Hub SHA supplied by the operator. The release operator verifies that SHA against the required merged changes and deploy/SAT runs.
