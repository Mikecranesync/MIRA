# Local customer journey

The optional customer journey runs the production Hub build in Chromium at desktop and phone viewport sizes. It uses a disposable PostgreSQL database, a non-superuser Hub role and a local mail capture. The browser proxy and Hub database use private Unix sockets. External network requests are blocked.

From `mira-hub`, install the locked dependencies and Playwright Chromium as for the Hub E2E workflow. Set `MLR_PGBIN` to the local PostgreSQL 16 or 18 binaries if needed. Use `MLR_SKIP_BUILD=1` only when `.next` was built from the application revision being tested with both `NEXT_PUBLIC_BASE_PATH` and `NEXT_PUBLIC_API_BASE` set to empty strings.

```sh
MLR_SUITE=journey MLR_PGBIN=/path/to/postgresql/bin \
  MLR_EVIDENCE_DIR="$(mktemp -d /tmp/mira-journey-proof.XXXXXX)" \
  bash tests/local-fixtures/magic-link-return/run.sh
```

`MLR_EVIDENCE_DIR` is optional. The browser records screenshots after milestone actions, masks email addresses, and checks that the URL fragment has cleared before capture. The fixture tears down the database and deletes the captured mail and local server state. An omitted `MLR_SUITE` runs the existing magic-link return tests.

The journey verifies both registration agreement checks, the authenticated account, asset and project creation, a matching machine binding, lexical indexing of a synthetic PDF, and a confirmed machine observation. It also verifies that the real photo flow retains the original synthetic image and reports unavailable analysis without sending a chat turn. It signs out and signs back in from a fresh browser context, opens the saved project, checks the stored observation, matches the downloaded photo and both PDF reads to their original bytes, and checks the rendered PDF page. The fixture permits only unembedded document chunks. It exercises the local application and persistence paths. Staging deployment, real mail delivery, Google OAuth, photo analysis, model answers, Stripe and physical-device acceptance require separate evidence.

## Deterministic citation checks

Add MLR_CITATION_FIXTURE=1 to the journey command to upload a generated two-page manual and exercise the browser’s actual notebook chat. The test-only preload intercepts the exact text generation request and returns three declared drafts in the provider’s streaming format. It requires both real retrieved pages before selecting the draft’s citation number. The secondary model judge is off for this fixture. The real application still runs retrieval, the citation verifier, turn persistence, and the PDF viewer.

A supported statement must display its citation, open physical page 2, and fetch the uploaded PDF bytes. The same statement cited to page 1 and a statement that changes the condition on page 2 must both show and save an insufficient-evidence result with no citations. Reopening the project after signing in again checks the saved result of each turn. This mode uses no external inference and does not establish production model behavior.
