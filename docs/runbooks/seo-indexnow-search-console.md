# Equipment Library indexing and signup funnel

Run this after Mike approves the deployment and live indexing step. The tools
also accept saved fixtures for an offline rehearsal.

## Check the deployed public pages

1. Open `https://factorylm.com/sitemap.xml` and verify it is the sitemap for
   the released site. Compare its Equipment Library entries to the release
   candidate's fault hubs, parameter catalog, and canonical swap paths.
2. Visit `/equipment`, `/parameters`, and `/swap` while signed out. Check one
   model page from each area and both directions of an indexed swap. The
   reverse URL must lead to the canonical A-to-B URL. The sitemap must list
   only that canonical direction.
3. Check that the public IndexNow ownership file at
   `https://factorylm.com/5f78aeeffc5661a1811fb08975c2c8e4.txt` serves the same
   key. The app already serves that ownership file.

## Preview and submit sitemap changes

Keep one submission manifest per hostname in the operator's persistent
release evidence directory. An empty manifest treats all current URLs as new.

```sh
python3 tools/ping_indexnow.py --dry-run --state "$FACTORYLM_RELEASE_EVIDENCE/indexnow-factorylm.json"
```

For rehearsal, add `--sitemap-file /path/to/saved-sitemap.xml`. For a live
submission, check the preview then run the same command with `--submit` in
place of `--dry-run`, using the live sitemap. The script submits new and
changed URLs, records accepted batches, and retries only pending changes on
the next invocation. A response of 200 or 202 acknowledges receipt. It cannot
prove that a search engine has indexed a URL.

[IndexNow submission and ownership documentation](https://www.indexnow.org/documentation)

## Google Search Console

1. In the existing FactoryLM property, open **Sitemaps** and submit
   `https://factorylm.com/sitemap.xml` if the property does not already list it.
2. Check sitemap retrieval and the discovered URL count. Record the release
   SHA, observation date and any fetch or parsing errors.
3. In **URL Inspection**, inspect a fault hub, a parameter page and an indexed
   canonical swap page. Confirm the user-declared canonical and record the
   Google-selected canonical once available.

[Google Search Console sitemap documentation](https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap)

## Verify the public-to-signup funnel

Use a local or approved staging browser fixture with a stubbed
`window.posthog.capture`. Record just each event name and its explicit
properties, without SDK metadata, free-text searches or personal identifiers.
Filter a parameter list, select a swap pair, open a fixture official advisory,
and click the MIRA handoff. Export the captured JSON array and run:

```sh
python3 tools/check_equipment_funnel.py /path/to/equipment-funnel-capture.json
```

Use one technician journey per capture. The assertion checks the four ordered
events, their allowed properties, and that the filter, cited swap, advisory,
and handoff refer to the same equipment. Start with a model-specific parameter
page and select a pair with at least one cited equivalent.
Keep the browser capture alongside the tested release SHA. The fixture
assertion alone does not establish that the deployed browser emitted events.

For the weekly scorecard, use the same seven-day window for Search Console
organic clicks to equipment pages and PostHog's equipment filter, swap,
advisory, and MIRA handoff events. Report the number of attributed completed
work-email signups from the existing signup event and its handoff denominator.
If signup attribution is unavailable, report it as unmeasured. Never count a
handoff click as a signup.
