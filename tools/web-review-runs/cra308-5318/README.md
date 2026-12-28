# CRA-308 · Interrupted PDF upload recovery

[Transfer](https://github.com/Mikecranesync/MIRA/issues/5318#issuecomment-8133735266) · [Acceptance](https://github.com/Mikecranesync/MIRA/issues/5318#issuecomment-8134447609) · [Prior review](https://github.com/Mikecranesync/MIRA/pull/5319#issuecomment-6726185680) · [Reproduction](../../../mira-hub/tests/integration/cra308/README.md)

The setup sheet submitted a synthetic two-page PDF. Interrupting the final link after parsing left its bytes parked, with a parsed document and no link. The retry reused the same file, upload and two private chunks. The source became searchable. After reload the stored answer opened page 2 with the unique label from that run. A second tenant received 404 for the notebook, PDF and passage.

| Step | Receipt |
|---|---|
| Seven baseline POST failures and two false marker failures on recovered code | [Baseline](red.txt) · [Marker](marker-red.txt) |
| Chromium component journey with Hub handlers and synthetic session, answer and judge | [Trace](browser.txt) · [PostgreSQL state](database.txt) |
| Disposable PostgreSQL 16, including competing claims, retry and tenant controls | [Setup](fresh-setup.txt) · [40 passed](pg.txt) |
| Five focused suites, 211 passed | [Unit](unit.txt) |
| Hub type checking and query classification | [Types](types.txt) · [Scope](security.txt) |

The browser host connects the real setup and chat components using the existing upload and source functions. The retry selector and passage display are fixture controls. This covers local lexical retrieval. Embeddings were unconfigured. No live provider, deployed shell, device or field acceptance is claimed. Receipts omit terminal colors, trailing whitespace and local dependency paths.

## Chromium screenshots

[Setup](01-setup.png) · [Interruption](02-interrupted.png) · [Recovery](03-indexed.png) · [Cited answer](04-answer.png) · [Reload and passage](05-reloaded.png)

![Recovered source after reload](05-reloaded.png)

The first full suite encountered sandbox loopback restrictions. [Both affected suites](loopback.txt) passed with local listeners enabled. The [complete rerun](hub-summary.txt) passed 24,684 tests with 76 skipped.
