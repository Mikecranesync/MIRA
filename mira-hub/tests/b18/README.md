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

## N06 VFD proof pack

The offline `vfd-proof` project chunks the pinned PDF page and its neighbors with the Hub ingestion chunker, reranks both candidate orders, and checks the physical page and parameter row in the Hub-rendered evidence for citation [1]. The ACS580 control also offers the whole page as one chunk to verify the evidence window excludes the late row. The Siemens controls offer both manuals in both orders for both model-specific questions through notebook retrieval with a fixture database client. PowerFlex 525 uses the repository's reviewed pack and requires P041 to rank first, even though an unrelated P030 row shares its citation page.

| Drive | Local filename or repository pack | OEM publication | Checked parameter | Physical / printed page |
| --- | --- | --- | --- | --- |
| Rockwell PowerFlex 525 | [Reviewed pack](../../../mira-bots/shared/drive_packs/packs/powerflex_525/PROVENANCE.md) | 520-UM001O-EN-E, Rev O | P041 | Pack page 65 |
| Yaskawa GA500, North America | `ga500.pdf` | [SIEPC71061752, Rev C(2)](https://www.yaskawa.com/downloads/search-index/details?docnum=SIEPC71061752&showType=details) | C1-02 | 386 / 386 |
| Yaskawa A1000 with Traverse software VSA91019 | `a1000.pdf` | [TM.A1000SW.029, April 2013](https://www.yaskawa.com/delegate/getAttachment?documentId=TM.A1000SW.029&cmd=documents&documentName=TM.A1000SW.029.pdf) | P1-02 | 9 / 9 |
| ABB ACS580 standard control program | `acs580.pdf` | [3AXD50000016097, Rev J](https://search.abb.com/library/Download.aspx?DocumentID=3AXD50000016097&LanguageCode=en&DocumentPartId=1&Action=Launch) | 30.30 | 345 / 347 |
| ABB ACS355 | `acs355.pdf` | [3AUA0000066143, Rev E](https://library.e.abb.com/public/805f31a82d524d8aa8a750011e2cd001/EN_ACS355_UM_E_A5.pdf) | 2202 | 233 / 233 |
| Siemens G120C | `SIEMENS_SINAMICS_G120C_LIST.pdf` | A5E33840768, 02/2023 | p1120 | 150 / 150 |
| Siemens G120 CU240B-2/CU240E-2 | `SIEMENS_SINAMICS_G120_CU240.pdf` | [A5E33839529, 02/2023](https://cache.industry.siemens.com/dl/files/919/109817919/att_1133702/v1/G120_CU240BE-2_list_man_0223_en-US.pdf) | p1120 | 179 / 179 |
| Schneider ATV320 | `SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING.pdf` | NVE41295.06 | ACC | 100 / 100 |

The existing source records are the MIRA manual-cache seed (GA500), manual-scrape catalog (A1000), reviewed manual library (ACS355), ACS580 equipment guide, and the FactoryLM manual harvest (G120, G120C, ATV320). Keep the original PDF bytes and use the filenames above. The local proof uses no Hub, browser session, database, or inference.

```sh
B18_MANUAL_DIR=/path/to/pdfs bunx playwright test -c tests/b18/playwright.config.ts --project=fixtures --project=vfd-proof
```

## Hub journey

Use an explicitly approved Hub and inference budget. Supply `B18_HUB_URL` (include `/hub` if it is the deployed base path), the complete `B18_EXPECTED_SHA`, and `B18_MANUAL_DIR`. Provide three synthetic credential pairs via environment variables with suffixes `_EMAIL` and `_PASSWORD`:

- `B18_ALPHA` controls a seeded notebook, asset, and uploaded image. Supply their IDs as `B18_ALPHA_NOTEBOOK_ID`, `B18_ALPHA_ASSET_ID`, and `B18_ALPHA_PHOTO_ID`. The run first checks that Alpha can read each object.
- `B18_BETA_DESKTOP` and `B18_BETA_PHONE` belong to separate empty workspaces with no seeded docs. Use fresh synthetic workspaces on repeat runs. Supply only the Beta credential pair for the selected browser project when running one viewport.

With these values provided securely in the environment, run:

```sh
B18_RUN_JOURNEY=1 bunx playwright test -c tests/b18/playwright.config.ts --project=desktop --project=phone
```

The run makes one manual question per PDF, one photo question, and one deliberate Stop check per viewport. It retains the test project and saves a clearly marked synthetic Passdown in Beta. The runner makes no equipment writes. Keep `test-results/` private. The JSON report and attachments hold the health response, access-control statuses, PDF hashes, and screenshots. A failed prerequisite leaves subsequent steps untested. The suite checks the exact Hub SHA supplied by the operator. The release operator verifies that SHA against the required merged changes and deploy/SAT runs.
