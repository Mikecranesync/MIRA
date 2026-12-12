# SEO Distribution Runbook: IndexNow, Search Console & PostHog Funnel

Post-deploy operator checklist for FactoryLM's public Equipment Intelligence
surfaces (`/equipment`, `/*-fault-codes`, `/parameters/*`, `/swap/*`).

## 1. Pre-Submit Smoke Check (After Deploy to `factorylm.com`)

Confirm all three public endpoints return HTTP `200` on the live host:

```bash
curl -fsSI https://factorylm.com/5f78aeeffc5661a1811fb08975c2c8e4.txt
curl -fsS  https://factorylm.com/robots.txt | head -n 20
curl -fsS  https://factorylm.com/sitemap.xml | grep -c '<loc>'
```

Verify:
- `5f78aeeffc5661a1811fb08975c2c8e4.txt` returns exact body `5f78aeeffc5661a1811fb08975c2c8e4` (`text/plain`).
- `/sitemap.xml` lists canonical `https://factorylm.com/...` URLs only (no reverse `/swap/{b}-to-{a}` duplicates).

## 2. Diff-Only IndexNow Submission (Bing, Yandex, Naver, Seznam, ChatGPT Search)

Always preview with `--dry-run` first so unchanged pages are never re-submitted:

```bash
python3 tools/ping_indexnow.py \
  --sitemap https://factorylm.com/sitemap.xml \
  --dry-run
```

When the pending count matches the newly deployed or updated pages, submit:

```bash
python3 tools/ping_indexnow.py \
  --sitemap https://factorylm.com/sitemap.xml \
  --apply
```

State is tracked locally in `.planning/indexnow-submitted.json` (gitignored).
Re-running with an unchanged sitemap exits `0` with `"status": "noop"` and
makes zero network calls. If IndexNow returns a non-`200`/`202` status, the
failed batch is NOT marked submitted so the next run retries cleanly.

## 3. Google Search Console & Bing Webmaster Tools Verification

1. **Google Search Console (`https://factorylm.com`):**
   - Open **Sitemaps** → submit `https://factorylm.com/sitemap.xml`.
   - Confirm status = **Success** and **Discovered pages** matches the `curl` `<loc>` count.
   - Use **URL Inspection → Test Live URL** on one representative page per pillar:
     - `/powerflex-525-fault-codes` (Fault Code Hub)
     - `/parameters/durapulse-gs4` (Universal Parameter Lookup)
     - `/swap/durapulse-gs4-to-powerflex-525` (Rosetta Stone Swap)
   - Confirm valid rich structured data (`TechArticle`, `FAQPage`, `BreadcrumbList`) with zero schema errors.
2. **Bing Webmaster Tools:**
   - Confirm **IndexNow** shows the latest submission timestamp and URL count under *URL Submission → IndexNow*.

## 4. PostHog Organic-to-MIRA Funnel Contract

All public Equipment Intelligence CTAs and interactive controls report via
PostHog (`data-cta` attributes and client events — never logging customer PII):

| Event / `data-cta` | Trigger | Destination / Scope |
|---|---|---|
| `param_mira_handoff` | Technician clicks *"Open in MIRA — Free"* from `/parameters/*` | `https://app.factorylm.com/signup/` |
| `swap_mira_handoff` | Technician clicks *"Open both manuals in MIRA — Free"* from `/swap/*` | `https://app.factorylm.com/signup/` |
| `bulletin_link_clicked` | Technician clicks an official OEM/CISA/CPSC advisory link | Official `https://` OEM/gov advisory URL |
| `guide_filter_used` | Technician filters a fault, parameter, or swap table (optional client event) | `tool` (`fault` \| `parameter` \| `swap`), `slug` |
| `swap_pair_selected` | Technician picks `From Drive A → To Drive B` on `/swap` (optional client event) | `source_slug`, `target_slug`, `match_count` |

## 5. Weekly Organic Scorecard Checklist

Track weekly in PostHog + Search Console:
1. Indexed pages by prefix (`/parameters/`, `/swap/`, `*-fault-codes`).
2. Organic impressions & clicks by top 20 equipment queries.
3. Click-through rate from public pages → `param_mira_handoff` / `swap_mira_handoff` → `https://app.factorylm.com/signup/`.
4. Zero `5xx` errors or crawl anomalies on `/equipment`, `/parameters`, `/swap`.
