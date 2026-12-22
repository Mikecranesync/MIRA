/**
 * FactoryLM Free Industrial Maintenance Toolkit — SSR HTML Renderers.
 *
 * Serves:
 *   GET /toolkit                  (10-tool hub, zero registration wall)
 *   GET /toolkit/flowchart        (1. Universal Industrial Troubleshooting Flowchart — interactive + SVG + printable)
 *   GET /toolkit/pocket-reference (2. Industrial Maintenance Pocket Reference Guide — 1-page printable + mobile)
 *   GET /toolkit/fault-lookup     (3. Universal Fault-Code Lookup across verified OEM fault codes)
 *   GET /toolkit/manuals          (4. OEM Manual Finder — verified publication numbers & official links)
 *   GET /toolkit/calculators      (5. Industrial Engineering Calculator Library — 6 verified calculators)
 *   GET /toolkit/references       (6. Electrical, Mechanical, Hydraulic & Pneumatic References)
 *   GET /toolkit/nameplate-reader (7. Motor Nameplate Reader & Decoder)
 *   GET /toolkit/cross-reference  (8. Industrial Component Cross-Reference -> /swap & /parameters)
 *   GET /toolkit/templates        (9. Maintenance Templates & Worksheets — 4 printable/copyable forms)
 *   GET /toolkit/machine-passport (10. Machine Passport — Free QR Asset Card Generator)
 *
 * Strictly CSP-clean (zero inline JS; all behavior in /factorylm-next-assets/toolkit.js).
 */
import {
  GUIDE_EXTRA_CSS,
  ORGANIZATION_SCHEMA,
  SITE_ORIGIN,
  SOFTWARE_APPLICATION_SCHEMA,
  WEBSITE_SCHEMA,
  escapeHtml,
  renderHead,
  renderSharedFooter,
  renderSharedHeader,
  type GuideFaq,
} from "./content-system.js";
import {
  DISCIPLINE_REFERENCES,
  MAINTENANCE_TEMPLATES,
  TOOLKIT_ITEMS,
  TOOLKIT_UPDATED,
  UNIVERSAL_FLOWCHART_STEPS,
  getToolkitCatalogStats,
  getVerifiedFaultSearchIndex,
  getVerifiedManualFinderCatalog,
} from "./toolkit-data.js";
import { TOOLKIT_SEGMENTS } from "../capabilities/toolkit-subscribe.js";
import { SWAP_CATALOG } from "./swap-catalog.js";
import { PACK_PARAMETER_GUIDES } from "./parameter-catalog.js";

export const TOOLKIT_ROUTES = [
  "/toolkit",
  "/toolkit/flowchart",
  "/toolkit/pocket-reference",
  "/toolkit/fault-lookup",
  "/toolkit/manuals",
  "/toolkit/calculators",
  "/toolkit/references",
  "/toolkit/nameplate-reader",
  "/toolkit/cross-reference",
  "/toolkit/templates",
  "/toolkit/machine-passport",
] as const;

export type ToolkitRoutePath = (typeof TOOLKIT_ROUTES)[number];

const TOOLKIT_EXTRA_CSS = `${GUIDE_EXTRA_CSS}
.tk-subnav{display:flex;flex-wrap:wrap;gap:8px;margin:18px 0 0}
.tk-pill{display:inline-flex;align-items:center;padding:7px 13px;border-radius:999px;font-size:13px;font-weight:600;border:1px solid var(--border,rgba(255,255,255,.16));color:var(--text,#E2E8F0);text-decoration:none;background:transparent;cursor:pointer;min-height:38px}
.tk-pill:hover{border-color:var(--accent,#FF6B1A)}
.tk-pill.is-active,.tk-pill[aria-pressed="true"]{background:var(--accent,#FF6B1A);color:#0B1220;border-color:var(--accent,#FF6B1A)}
.tk-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,290px),1fr));gap:18px;margin:22px 0}
.tk-card{padding:22px;border:1px solid var(--border,rgba(255,255,255,.14));border-radius:14px;background:var(--surface,#131A2B);display:flex;flex-direction:column;gap:10px}
.tk-card h3{margin:0;font-size:18px;line-height:1.3}
.tk-card h3 a{color:inherit;text-decoration:none}
.tk-card h3 a:hover{text-decoration:underline}
.tk-badges{display:flex;flex-wrap:wrap;gap:6px}
.tk-badge{display:inline-flex;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:.03em;text-transform:uppercase;background:rgba(255,107,26,.14);color:#FF9C63}
.tk-badge--ok{background:rgba(47,191,113,.15);color:#6ee7b7}
.tk-badge--muted{background:rgba(148,163,184,.15);color:#CBD5E1}
.tk-input,.tk-select,.tk-textarea{width:100%;padding:11px 13px;border-radius:10px;border:1px solid rgba(148,163,184,.35);background:#0B1220;color:#F8FAFC;font-size:15px;min-height:44px}
.tk-textarea{min-height:84px;resize:vertical}
.tk-label{display:block;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:#94A3B8;margin-bottom:6px}
.tk-form-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:14px;margin:14px 0}
.tk-result{margin-top:16px;padding:16px 18px;border-radius:12px;border:1px solid rgba(255,107,26,.4);background:rgba(11,18,32,.85)}
.tk-result--warn{border-color:#f59e0b;background:rgba(245,158,11,.12)}
.tk-result--danger{border-color:#ef4444;background:rgba(239,68,68,.14)}
.tk-result--stale{border-style:dashed;border-color:#f59e0b;background:rgba(245,158,11,.10);color:#fde68a}
.tk-result--stale strong{color:#fef3c7}
.tk-result-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px;margin-top:8px}
.tk-metric{padding:10px 12px;border-radius:8px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08)}
.tk-metric span{display:block;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#94A3B8}
.tk-metric strong{display:block;font-size:20px;margin-top:3px;font-variant-numeric:tabular-nums}
.tk-formula{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;color:#CBD5E1;margin-top:10px}
.tk-actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:14px}
.tk-actions .btn{white-space:normal;text-align:center;max-width:100%;height:auto;line-height:1.35;padding-block:12px}
.tk-flow-svg{width:100%;max-width:960px;height:auto;display:block;margin:18px auto;border-radius:14px;border:1px solid rgba(255,255,255,.14);background:#0B1220;padding:12px}
.tk-step-panel{padding:22px;border-radius:14px;border:1px solid rgba(255,107,26,.45);background:#10192b;margin:18px 0}
.tk-step-progress{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:14px}
.tk-step-dot{padding:4px 10px;border-radius:999px;font-size:12px;font-weight:700;border:1px solid rgba(148,163,184,.3);color:#94A3B8;background:transparent;cursor:pointer}
.tk-step-dot.is-current{background:#FF6B1A;color:#0B1220;border-color:#FF6B1A}
.tk-step-dot.is-done{border-color:#2fbf71;color:#6ee7b7}
.tk-subscribe{margin:34px 0 18px;padding:24px;border-radius:16px;border:1px solid rgba(255,255,255,.16);background:linear-gradient(135deg,#111b2e,#16233b)}
.tk-subscribe h2{margin:0 0 6px;font-size:22px}
.tk-consent{display:flex;gap:10px;align-items:flex-start;font-size:13px;color:#CBD5E1;margin:12px 0;cursor:pointer}
.tk-consent input{margin-top:3px;width:18px;height:18px;flex:none}
.tk-passport-card{background:#ffffff;color:#0f172a;border:2px solid #0f172a;border-radius:12px;padding:20px;max-width:620px;margin:18px auto}
.tk-passport-head{display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid #0f172a;padding-bottom:10px;margin-bottom:14px;gap:12px}
.tk-passport-body{display:grid;grid-template-columns:1fr 164px;gap:16px;align-items:start}
@media (max-width:600px){.tk-passport-body{grid-template-columns:1fr}}
.tk-passport-dl{margin:0;display:grid;gap:8px;font-size:14px}
.tk-passport-dl dt{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:#475569}
.tk-passport-dl dd{margin:1px 0 0;font-weight:600;color:#0f172a}
.tk-passport-qr{text-align:center;border:1px solid #cbd5e1;border-radius:8px;padding:8px;background:#fff}
.tk-passport-qr img{width:144px;height:144px;margin:0 auto;display:block}
.tk-passport-qr span{display:block;font-size:11px;color:#334155;margin-top:6px;font-weight:600}
.tk-table-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch;margin:14px 0}
.is-hidden,.is-filtered-out{display:none !important}
@media print{
  @page{size:letter portrait;margin:0.3in}
  header.nav,footer.footer,.tk-no-print,.tk-subscribe,.guide-cta-strip,.tk-subnav,.tk-actions{display:none !important}
  [data-tab-panel]{display:block !important}
  body,main,.section,.doc,.page-hero{background:#ffffff !important;color:#0f172a !important;padding:0 !important;margin:0 !important;border:0 !important}
  body *,.doc p,.doc li,.doc strong,.doc h1,.doc h2,.doc h3,.safety-card,.safety-card p,.safety-card strong,td strong,th strong{color:#0f172a !important}
  .wrap{max-width:none !important;padding:0 !important;margin:0 !important}
  .tk-card,.tk-step-panel,.oem-source-card,.safety-card{background:#ffffff !important;color:#0f172a !important;border:1px solid #334155 !important;break-inside:avoid}
  .tk-flow-svg{background:#ffffff !important;border:1px solid #0f172a !important}
  .tk-flow-svg text{fill:#0f172a !important}
  .tk-flow-svg rect{fill:#f8fafc !important;stroke:#0f172a !important}
  table{color:#0f172a !important;border-collapse:collapse;width:100%;min-width:0 !important}
  th{background:#e2e8f0 !important;color:#0f172a !important}
  th,td{border:1px solid #475569 !important;color:#0f172a !important;padding:5px !important;font-size:10px !important}
  a{color:#0f172a !important;text-decoration:none !important}
  body.tk-page-flowchart .page-hero{margin-bottom:4px !important}
  body.tk-page-flowchart .page-hero .eyebrow,body.tk-page-flowchart .page-hero .lede,body.tk-page-flowchart .tk-print-section-heading{display:none !important}
  body.tk-page-flowchart .page-hero h1{font-size:13.5pt !important;line-height:1.15 !important;margin:0 0 3px !important;max-width:none !important}
  body.tk-page-flowchart .safety-card{padding:4px 7px !important;margin:0 0 4px !important;border-radius:4px !important;border-left:3px solid #0f172a !important;background:#f8fafc !important}
  body.tk-page-flowchart .safety-card p{font-size:7pt !important;line-height:1.2 !important;margin:0 !important}
  body.tk-page-flowchart .tk-flow-svg{max-height:2.85in !important;width:auto !important;max-width:100% !important;margin:0 auto 4px !important;padding:3px !important;border-radius:4px !important}
  body.tk-page-flowchart .tk-table-wrap{margin:0 !important;overflow:visible !important}
  body.tk-page-flowchart table{font-size:6.8pt !important;line-height:1.18 !important;table-layout:fixed}
  body.tk-page-flowchart th{padding:2.5px 4px !important;font-size:7pt !important;background:#e2e8f0 !important}
  body.tk-page-flowchart td{padding:2.5px 4px !important;font-size:6.7pt !important;line-height:1.17 !important;word-wrap:break-word}
  body.tk-page-flowchart tr{break-inside:avoid !important;page-break-inside:avoid !important}
  body.tk-page-flowchart .tk-col-stage{width:5.5%}
  body.tk-page-flowchart .tk-col-obj{width:21.5%}
  body.tk-page-flowchart .tk-col-checks{width:73%}
  body.tk-page-pocket-reference .page-hero .eyebrow,body.tk-page-pocket-reference .page-hero .lede{display:none !important}
  body.tk-page-pocket-reference .page-hero h1{font-size:14pt !important;margin:0 0 4px !important}
  body.tk-page-pocket-reference .safety-card{padding:4px 8px !important;margin:0 0 6px !important;background:#f8fafc !important}
  body.tk-page-pocket-reference .safety-card p{font-size:7.3pt !important;line-height:1.22 !important;margin:0 !important}
  body.tk-page-pocket-reference .tk-grid{display:grid !important;grid-template-columns:1fr 1fr !important;gap:6px !important;margin:6px 0 0 !important}
  body.tk-page-pocket-reference .tk-card{padding:7px 9px !important;gap:4px !important;border-radius:4px !important}
  body.tk-page-pocket-reference .tk-card h3{font-size:9.2pt !important;margin:0 0 2px !important}
  body.tk-page-pocket-reference .tk-card li,body.tk-page-pocket-reference .tk-card p{font-size:7.4pt !important;line-height:1.24 !important;margin:1px 0 !important}
  body.tk-page-pocket-reference .tk-table-wrap{margin:2px 0 0 !important;overflow:visible !important}
  body.tk-page-pocket-reference th,body.tk-page-pocket-reference td{padding:2.5px 4px !important;font-size:7.1pt !important;line-height:1.2 !important}
  body.tk-page-machine-passport .page-hero,body.tk-page-machine-passport .safety-card{display:none !important}
  body.tk-page-machine-passport .tk-passport-card{margin:0.25in auto !important;max-width:6.8in !important;border:2px solid #0f172a !important;box-shadow:none !important}
}
`;

function buildToolkitJsonLd(opts: {
  readonly path: string;
  readonly name: string;
  readonly description: string;
  readonly breadcrumbName: string;
  readonly faqs: readonly GuideFaq[];
}): Record<string, unknown> {
  const url = `${SITE_ORIGIN}${opts.path}`;
  const crumbs =
    opts.path === "/toolkit"
      ? [
          { "@type": "ListItem", position: 1, name: "FactoryLM", item: `${SITE_ORIGIN}/` },
          { "@type": "ListItem", position: 2, name: "Free Maintenance Toolkit", item: url },
        ]
      : [
          { "@type": "ListItem", position: 1, name: "FactoryLM", item: `${SITE_ORIGIN}/` },
          { "@type": "ListItem", position: 2, name: "Free Maintenance Toolkit", item: `${SITE_ORIGIN}/toolkit` },
          { "@type": "ListItem", position: 3, name: opts.breadcrumbName, item: url },
        ];
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebApplication",
        "@id": `${url}#tool`,
        name: opts.name,
        description: opts.description,
        url,
        applicationCategory: "UtilitiesApplication",
        operatingSystem: "Web",
        dateModified: TOOLKIT_UPDATED,
        isAccessibleForFree: true,
        publisher: { "@id": `${SITE_ORIGIN}/#organization` },
        offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
      },
      {
        "@type": "FAQPage",
        "@id": `${url}#faq`,
        mainEntity: opts.faqs.map((f) => ({
          "@type": "Question",
          name: f.question,
          acceptedAnswer: { "@type": "Answer", text: f.answer },
        })),
      },
      {
        "@type": "BreadcrumbList",
        itemListElement: crumbs,
      },
      ORGANIZATION_SCHEMA,
      WEBSITE_SCHEMA,
      SOFTWARE_APPLICATION_SCHEMA,
    ],
  };
}

function renderSafetyBanner(extra?: string): string {
  return `<div class="safety-card"><p><strong>Safety boundary — Qualified Personnel Only (OSHA 1910.147 / NFPA 70E):</strong> ${escapeHtml(
    extra ??
      "Informational aid only — software cannot verify physical zero-energy state. Follow your site lockout/tagout (LOTO) procedure, verify zero energy (Live-Dead-Live, VFD DC-bus bleed, bled air/hydraulic pressure, blocked gravity loads), wear rated PPE, and confirm equipment-specific values in the exact OEM manual.",
  )}</p></div>`;
}

function renderToolkitSubnav(activePath: string): string {
  const links = [
    { href: "/toolkit", label: "All 10 Tools" },
    { href: "/toolkit/flowchart", label: "Flowchart" },
    { href: "/toolkit/fault-lookup", label: "Fault Lookup" },
    { href: "/toolkit/manuals", label: "OEM Manuals" },
    { href: "/toolkit/calculators", label: "Calculators" },
    { href: "/toolkit/pocket-reference", label: "Pocket Ref" },
    { href: "/toolkit/references", label: "4 Disciplines" },
    { href: "/toolkit/nameplate-reader", label: "Nameplate" },
    { href: "/toolkit/cross-reference", label: "Cross-Ref / Swap" },
    { href: "/toolkit/templates", label: "Templates" },
    { href: "/toolkit/machine-passport", label: "Machine Passport" },
  ];
  return `<nav class="tk-subnav tk-no-print" aria-label="Toolkit navigation">${links
    .map(
      (l) =>
        `<a class="tk-pill${l.href === activePath ? " is-active" : ""}" href="${l.href}"${l.href === activePath ? ' aria-current="page"' : ""}>${escapeHtml(l.label)}</a>`,
    )
    .join("")}</nav>`;
}

function renderToolkitEmailOptIn(sourceTool: string): string {
  const segOptions = TOOLKIT_SEGMENTS.map(
    (s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.label)}</option>`,
  ).join("");
  return `<section class="tk-subscribe tk-no-print" aria-labelledby="tk-sub-heading">
  <p class="eyebrow">Optional · Weekly Shop-Floor Technical Brief</p>
  <h2 id="tk-sub-heading">Get verified troubleshooting guides by equipment area</h2>
  <p class="muted">No account is required to use any free FactoryLM tool. Subscribe only if you want one concise, OEM-cited troubleshooting brief per week—zero spam, unsubscribe in one click.</p>
  <form data-toolkit-subscribe data-source-tool="${escapeHtml(sourceTool)}" novalidate>
    <div class="tk-form-grid">
      <div>
        <label class="tk-label" for="tk-sub-email">Work or personal email</label>
        <input class="tk-input" id="tk-sub-email" name="email" type="email" autocomplete="email" placeholder="tech@plant.com" required>
      </div>
      <div>
        <label class="tk-label" for="tk-sub-segment">Primary equipment focus</label>
        <select class="tk-select" id="tk-sub-segment" name="segment" required>
          <option value="">Select discipline…</option>
          ${segOptions}
        </select>
      </div>
    </div>
    <label class="tk-consent">
      <input type="checkbox" name="consent" value="true" required>
      <span>Yes, send me weekly FactoryLM industrial maintenance references matched to my selection. I can unsubscribe in one click anytime. See our <a href="/privacy">Privacy Policy</a>.</span>
    </label>
    <div class="tk-actions">
      <button class="btn btn-primary" type="submit" data-cta="toolkit_subscribe">Subscribe to technical briefs</button>
      <a class="btn btn-ghost" href="https://app.factorylm.com/signup/" data-cta="start_free">Or open a free MIRA workspace</a>
    </div>
    <p class="fine" data-subscribe-status role="status" aria-live="polite" style="margin-top:10px"></p>
  </form>
</section>`;
}

function renderFaqBlock(faqs: readonly GuideFaq[]): string {
  return `<div class="tk-no-print"><h2 id="faq" style="margin-top:34px">Frequently asked questions</h2>
${faqs.map((f) => `<h3>${escapeHtml(f.question)}</h3>\n<p>${escapeHtml(f.answer)}</p>`).join("\n")}</div>`;
}

function renderToolkitPageShell(opts: {
  readonly path: ToolkitRoutePath;
  readonly title: string;
  readonly description: string;
  readonly eyebrow: string;
  readonly h1: string;
  readonly lede: string;
  readonly breadcrumbName: string;
  readonly sourceTool: string;
  readonly bodyHtml: string;
  readonly faqs: readonly GuideFaq[];
  readonly bodyClass?: string;
}): string {
  const jsonLd = buildToolkitJsonLd({
    path: opts.path,
    name: opts.h1,
    description: opts.description,
    breadcrumbName: opts.breadcrumbName,
    faqs: opts.faqs,
  });
  return `${renderHead({
    title: opts.title,
    description: opts.description,
    canonicalPath: opts.path,
    ogType: "website",
    jsonLd,
    extraStyles: TOOLKIT_EXTRA_CSS,
  })}
<body${opts.bodyClass ? ` class="${escapeHtml(opts.bodyClass)}"` : ""}>
${renderSharedHeader()}
<main id="main">
<section class="page-hero">
  <div class="wrap">
    <p class="eyebrow">${escapeHtml(opts.eyebrow)}</p>
    <h1>${escapeHtml(opts.h1)}</h1>
    <p class="lede">${escapeHtml(opts.lede)}</p>
    ${renderToolkitSubnav(opts.path)}
  </div>
</section>
<section class="doc">
  <div class="wrap">
    ${opts.bodyHtml}
    ${renderToolkitEmailOptIn(opts.sourceTool)}
    ${renderFaqBlock(opts.faqs)}
  </div>
</section>
</main>
${renderSharedFooter()}
<script src="/factorylm-next-assets/site.js" defer></script>
<script src="/factorylm-next-assets/toolkit.js" defer></script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Hub: GET /toolkit
// ---------------------------------------------------------------------------
export function renderToolkitHubHtml(): string {
  const stats = getToolkitCatalogStats();
  const cards = TOOLKIT_ITEMS.map(
    (item) => `<article class="tk-card" data-filter-item data-search="${escapeHtml(`${item.title} ${item.category} ${item.summary} ${item.keywords}`)}">
  <div class="tk-badges">
    <span class="tk-badge tk-badge--muted">#${item.number} · ${escapeHtml(item.category)}</span>
    ${item.badges.map((b) => `<span class="tk-badge tk-badge--ok">${escapeHtml(b)}</span>`).join("")}
  </div>
  <h3><a href="${escapeHtml(item.path)}">${escapeHtml(item.title)}</a></h3>
  <p>${escapeHtml(item.summary)}</p>
  <div class="pillar-links"><a href="${escapeHtml(item.path)}" data-cta="toolkit_open_${escapeHtml(item.slug)}">Open tool</a></div>
</article>`,
  ).join("\n");

  const faqs: GuideFaq[] = [
    {
      question: "Do I need an account or credit card to use the FactoryLM Free Toolkit?",
      answer: "No. Every tool in the FactoryLM Free Industrial Maintenance Toolkit—including the Universal Troubleshooting Flowchart, Fault-Code Lookup, OEM Manual Finder, 6 Engineering Calculators, Nameplate Reader, Templates, and Machine Passport QR generator—works immediately with zero registration.",
    },
    {
      question: "Where do the fault codes and parameter references come from?",
      answer: "Every equipment-specific fault code, parameter number, and cross-vendor drive swap is compiled from verified primary OEM documentation citing the exact publication number, revision, and manual page. General calculators use standard textbook engineering equations.",
    },
    {
      question: "How does the Free Toolkit connect to MIRA by FactoryLM?",
      answer: "Use the free toolkit anytime you need fast field answers or printable sheets. When you want a persistent Equipment Notebook for your own plant's OEM PDFs, electrical prints, and shift-to-shift troubleshooting history, you can create a free individual MIRA workspace anytime.",
    },
  ];

  const bodyHtml = `${renderSafetyBanner()}
<div data-filter-scope data-tool="toolkit-hub" data-unit="free tools">
  <div class="tk-form-grid tk-no-print">
    <div>
      <label class="tk-label" for="tk-hub-search">Find a maintenance tool</label>
      <input class="tk-input" id="tk-hub-search" data-filter-input type="search" maxlength="120" placeholder="Search flowchart, fault code, FLA, 4-20mA, nameplate, QR passport, LOTO…">
    </div>
    <div style="align-self:end">
      <p class="fine" data-filter-count>10 of 10 free tools</p>
    </div>
  </div>
  <div class="tk-grid">${cards}</div>
</div>
<div class="guide-cta-strip">
  <div>
    <strong>${stats.faultCodeCount.toLocaleString("en-US")}+ cited fault codes · ${stats.parameterCount.toLocaleString("en-US")}+ verified parameters · ${stats.swapPairCount} drive swap guides</strong>
    <p>Need answers grounded in your own plant's manuals, schematics, and shift history? Start with a free MIRA Equipment Notebook.</p>
  </div>
  <div class="cta-row">
    <a class="btn btn-primary" href="https://app.factorylm.com/signup/">Start free in MIRA</a>
    <a class="btn btn-ghost" href="/equipment">Browse OEM Library</a>
  </div>
</div>`;

  return renderToolkitPageShell({
    path: "/toolkit",
    title: "Free Industrial Maintenance Toolkit · FactoryLM",
    description:
      "10 free, zero-login maintenance tools: universal troubleshooting flowchart, 700+ verified OEM fault codes, calculators, nameplate decoder & QR passport.",
    eyebrow: `FactoryLM Free Industrial Maintenance Toolkit · Updated ${TOOLKIT_UPDATED}`,
    h1: "Free Industrial Maintenance Toolkit",
    lede: "Ten practical, mobile-friendly and printable maintenance resources built for technicians on the floor—zero registration walls, verified formulas, and OEM-cited lookups.",
    breadcrumbName: "Free Maintenance Toolkit",
    sourceTool: "toolkit-hub",
    bodyHtml,
    faqs,
  });
}

// ---------------------------------------------------------------------------
// Asset 1: GET /toolkit/flowchart
// ---------------------------------------------------------------------------
export function renderFlowchartPageHtml(): string {
  const stepButtons = UNIVERSAL_FLOWCHART_STEPS.map(
    (s, idx) =>
      `<button type="button" class="tk-step-dot${idx === 0 ? " is-current" : ""}" data-flow-jump="${escapeHtml(s.id)}">${escapeHtml(s.navLabel)}</button>`,
  ).join("");

  const stepPanels = UNIVERSAL_FLOWCHART_STEPS.map(
    (s, idx) => `<div class="tk-step-panel${idx > 0 ? " is-hidden" : ""}" data-flow-step="${escapeHtml(s.id)}">
  <p class="eyebrow">Stage ${escapeHtml(s.stageCode)} · Universal Half-Split Method</p>
  <h2 style="margin:6px 0 10px">${escapeHtml(s.title)}</h2>
  <div class="safety-card"><p><strong>Safety check:</strong> ${escapeHtml(s.safetyGate)}</p></div>
  <p style="font-size:17px;font-weight:600;margin:12px 0">${escapeHtml(s.question)}</p>
  <ul class="oem-checks">${s.checks.map((c) => `<li>${escapeHtml(c)}</li>`).join("")}</ul>
  <div class="tk-actions tk-no-print">
    <button type="button" class="btn btn-primary" data-flow-next="${escapeHtml(s.yesNext)}">${escapeHtml(s.yesLabel)}</button>
    <button type="button" class="btn btn-ghost" data-flow-next="${escapeHtml(s.noNext)}">${escapeHtml(s.noLabel)}</button>
  </div>
</div>`,
  ).join("\n");

  const terminalPanels = `
<div class="tk-step-panel tk-result--danger is-hidden" data-flow-step="stop-isolate">
  <p class="eyebrow">SAFETY HOLD</p>
  <h2>STOP — Establish Safe Work Condition First</h2>
  <p>Do not troubleshoot live hazards. Follow your plant's machine-specific OSHA 1910.147 LOTO procedure, verify zero energy (electrical, pneumatic, hydraulic, gravity, thermal), wear rated NFPA 70E PPE, and escalate to EHS/supervision if an abnormal hazard exists.</p>
  <div class="tk-actions tk-no-print">
    <a class="btn btn-ghost" href="/toolkit/templates#loto-readiness">Open LOTO Planning Checklist</a>
    <button type="button" class="btn btn-primary" data-flow-jump="stage-1-safety">Restart at Stage 1</button>
  </div>
</div>
<div class="tk-step-panel is-hidden" data-flow-step="link-fault-lookup">
  <p class="eyebrow">OEM CITATION CHECK</p>
  <h2>Look Up the Exact OEM Fault Code First</h2>
  <p>Record the exact model and fault code before clearing memory. Search 700+ verified OEM fault codes across 11 manufacturers with zero login.</p>
  <div class="tk-actions tk-no-print">
    <a class="btn btn-primary" href="/toolkit/fault-lookup">Open Universal Fault-Code Lookup</a>
    <button type="button" class="btn btn-ghost" data-flow-jump="stage-3-utilities">Continue to Stage 3 (Utilities)</button>
  </div>
</div>
<div class="tk-step-panel tk-result--warn is-hidden" data-flow-step="branch-utilities">
  <p class="eyebrow">UPSTREAM UTILITY / PERMISSIVE FAULT</p>
  <h2>Restore Missing Utility or Safety Permissive Before Replacing Machine Parts</h2>
  <p>Verify upstream breakers/disconnects, phase-monitor relays, 24 VDC control supply, compressed air header pressure, hydraulic pump supply, or open E-stop/guard circuits. Do not replace drives or actuators until primary supply is confirmed healthy.</p>
  <div class="tk-actions tk-no-print">
    <a class="btn btn-ghost" href="/toolkit/references">Open 4-Discipline Checklists</a>
    <button type="button" class="btn btn-primary" data-flow-jump="stage-4-split">Supply verified → Stage 4</button>
  </div>
</div>
<div class="tk-step-panel tk-result--warn is-hidden" data-flow-step="branch-discipline-help">
  <p class="eyebrow">DISCIPLINE DIAGNOSTICS &amp; ESCALATION</p>
  <h2>Use Discipline Checklists or OEM Manual Before Restoring Energy</h2>
  <p>Do not restore energy or clear faults while the root cause is still unresolved. Open the 4-Discipline Reference Tables, search the verified OEM Fault Lookup, or attach your equipment&rsquo;s OEM PDF in a free MIRA Notebook to verify the next test safely.</p>
  <div class="tk-actions tk-no-print">
    <a class="btn btn-primary" href="/toolkit/references">Open 4-Discipline Checklists</a>
    <a class="btn btn-ghost" href="/toolkit/fault-lookup">Search OEM Fault Lookup</a>
    <a class="btn btn-ghost" href="https://app.factorylm.com/signup/">Ask MIRA (Free)</a>
    <button type="button" class="btn btn-ghost" data-flow-jump="stage-4-split">Return to Stage 4 (Half-Split)</button>
  </div>
</div>
<div class="tk-step-panel is-hidden" data-flow-step="complete-restored">
  <p class="eyebrow">RESTORED &amp; VERIFIED</p>
  <h2>Document the Fix So Nobody Repeats This Search at 2 AM</h2>
  <p>Capture the asset tag, fault code, verified measurements, and OEM manual page on a Shift Passdown sheet or inside a free MIRA Equipment Notebook.</p>
  <div class="tk-actions tk-no-print">
    <a class="btn btn-primary" href="https://app.factorylm.com/signup/">Save in free MIRA Notebook</a>
    <a class="btn btn-ghost" href="/toolkit/templates#shift-passdown">Open Shift Passdown Sheet</a>
    <button type="button" class="btn btn-ghost" data-flow-jump="stage-1-safety">Start New Diagnosis</button>
  </div>
</div>
<div class="tk-step-panel tk-result--warn is-hidden" data-flow-step="complete-escalate">
  <p class="eyebrow">ESCALATE WITH EVIDENCE</p>
  <h2>Recurring Fault — Escalate With Complete Evidence Packet</h2>
  <p>Avoid repeated blind resets (which can destroy drives, couplings, or bearings). Attach the OEM manual and electrical print set in a free MIRA Equipment Notebook, or print a 5-Why RCA &amp; Shift Passdown sheet for controls/engineering handoff.</p>
  <div class="tk-actions tk-no-print">
    <a class="btn btn-primary" href="https://app.factorylm.com/signup/">Troubleshoot in MIRA (Free)</a>
    <a class="btn btn-ghost" href="/toolkit/templates#rca-5why">Open 5-Why RCA Worksheet</a>
    <button type="button" class="btn btn-ghost" data-flow-jump="stage-1-safety">Restart Flowchart</button>
  </div>
</div>`;

  const svgDiagram = `<svg class="tk-flow-svg" viewBox="0 0 920 520" role="img" aria-label="Universal Industrial Troubleshooting Flowchart 7-stage half-split methodology">
  <defs>
    <marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#FF6B1A"/>
    </marker>
  </defs>
  <text x="460" y="28" text-anchor="middle" fill="#F8FAFC" font-size="16" font-weight="700">FACTORYLM UNIVERSAL INDUSTRIAL TROUBLESHOOTING FLOWCHART</text>
  <text x="460" y="46" text-anchor="middle" fill="#94A3B8" font-size="11">Safety-First Half-Split Method · Electrical · Mechanical · Hydraulic · Pneumatic · OSHA 1910.147 / NFPA 70E</text>

  <rect x="260" y="62" width="400" height="48" rx="8" fill="#1e293b" stroke="#ef4444" stroke-width="2"/>
  <text x="460" y="83" text-anchor="middle" fill="#F8FAFC" font-size="13" font-weight="700">1. SAFETY GATE: Assess Hazards &amp; Energy Sources</text>
  <text x="460" y="100" text-anchor="middle" fill="#fca5a5" font-size="11">Hazard present? STOP → Site LOTO + Zero-Energy Verify</text>
  <line x1="460" y1="110" x2="460" y2="132" stroke="#FF6B1A" stroke-width="2" marker-end="url(#arr)"/>

  <rect x="260" y="134" width="400" height="48" rx="8" fill="#131A2B" stroke="#38bdf8" stroke-width="1.5"/>
  <text x="460" y="155" text-anchor="middle" fill="#F8FAFC" font-size="13" font-weight="700">2. CAPTURE EVIDENCE BEFORE ANY RESET</text>
  <text x="460" y="172" text-anchor="middle" fill="#CBD5E1" font-size="11">Photo fault code, LEDs, phase of cycle, operator changeovers</text>
  <line x1="460" y1="182" x2="460" y2="204" stroke="#FF6B1A" stroke-width="2" marker-end="url(#arr)"/>

  <rect x="260" y="206" width="400" height="48" rx="8" fill="#131A2B" stroke="#38bdf8" stroke-width="1.5"/>
  <text x="460" y="227" text-anchor="middle" fill="#F8FAFC" font-size="13" font-weight="700">3. VERIFY PRIMARY UTILITIES &amp; PERMISSIVES</text>
  <text x="460" y="244" text-anchor="middle" fill="#CBD5E1" font-size="11">3-Phase Line · 24 VDC · Plant Air PSI · HPU Level/PSI · E-Stops</text>
  <line x1="460" y1="254" x2="460" y2="276" stroke="#FF6B1A" stroke-width="2" marker-end="url(#arr)"/>

  <rect x="260" y="278" width="400" height="48" rx="8" fill="#1e293b" stroke="#FF6B1A" stroke-width="2"/>
  <text x="460" y="299" text-anchor="middle" fill="#F8FAFC" font-size="13" font-weight="700">4. HALF-SPLIT: Is Controller Commanding Output?</text>
  <text x="460" y="316" text-anchor="middle" fill="#fed7aa" font-size="11">PLC Output LED · VFD Run/Hz Ref · Solenoid Coil Signal</text>

  <line x1="340" y1="326" x2="220" y2="354" stroke="#FF6B1A" stroke-width="2" marker-end="url(#arr)"/>
  <line x1="580" y1="326" x2="700" y2="354" stroke="#FF6B1A" stroke-width="2" marker-end="url(#arr)"/>

  <rect x="40" y="356" width="360" height="66" rx="8" fill="#131A2B" stroke="#94a3b8" stroke-width="1.5"/>
  <text x="220" y="378" text-anchor="middle" fill="#F8FAFC" font-size="13" font-weight="700">5A. NO COMMAND → UPSTREAM</text>
  <text x="220" y="395" text-anchor="middle" fill="#CBD5E1" font-size="11">Sensors · 4–20mA Loop · Safety Relays</text>
  <text x="220" y="411" text-anchor="middle" fill="#CBD5E1" font-size="11">Interlocks · PLC Logic · Fieldbus Comms</text>

  <rect x="520" y="356" width="360" height="66" rx="8" fill="#131A2B" stroke="#94a3b8" stroke-width="1.5"/>
  <text x="700" y="378" text-anchor="middle" fill="#F8FAFC" font-size="13" font-weight="700">5B. COMMAND PRESENT → DOWNSTREAM</text>
  <text x="700" y="395" text-anchor="middle" fill="#CBD5E1" font-size="11">Apply LOTO: Decouple Load vs Prime Mover</text>
  <text x="700" y="411" text-anchor="middle" fill="#CBD5E1" font-size="11">Drive/Motor · Bearings/Belts · Valves/Cylinders</text>

  <line x1="220" y1="422" x2="380" y2="448" stroke="#FF6B1A" stroke-width="2" marker-end="url(#arr)"/>
  <line x1="700" y1="422" x2="540" y2="448" stroke="#FF6B1A" stroke-width="2" marker-end="url(#arr)"/>

  <rect x="190" y="450" width="540" height="54" rx="8" fill="#132620" stroke="#2fbf71" stroke-width="2"/>
  <text x="460" y="472" text-anchor="middle" fill="#F8FAFC" font-size="13" font-weight="700">6. VERIFY OEM MANUAL → RESTORE SAFELY → SHIFT PASSDOWN</text>
  <text x="460" y="490" text-anchor="middle" fill="#a7f3d0" font-size="11">Confirm torque/params in OEM PDF · Verify load amps/PSI · Log fix in MIRA Notebook</text>
</svg>`;

  const faqs: GuideFaq[] = [
    {
      question: "Why does the Universal Flowchart require capturing fault evidence before resetting?",
      answer: "Cycling power or hitting Reset clears transient VFD fault buffers, PLC first-out latches, and indicator states—forcing technicians to guess when the machine trips again under load.",
    },
    {
      question: "What is the half-split troubleshooting method?",
      answer: "Instead of checking components in random order, the half-split check tests the midpoint between control logic and physical actuation. If no command leaves the controller, look upstream; if the command is present, isolate downstream wiring, drives, and mechanical or fluid-power loads.",
    },
    {
      question: "Can I print this flowchart for our maintenance shop or control cabinet binders?",
      answer: "Yes. Click the Print / Save 1-Page Shop-Floor PDF button to print a clean, high-contrast monochrome version sized for shop clipboards or laminated binder sheets.",
    },
  ];

  const bodyHtml = `${renderSafetyBanner()}
<div class="tk-actions tk-no-print">
  <button type="button" class="btn btn-primary" data-print-page data-cta="flowchart_print">Print / Save 1-Page Shop-Floor PDF</button>
  <a class="btn btn-ghost" href="/toolkit/fault-lookup">Look Up an OEM Fault Code</a>
  <a class="btn btn-ghost" href="/toolkit/references">4-Discipline Checklists</a>
</div>
<div class="tk-no-print">
  <h2 style="margin-top:26px">Interactive Step-by-Step Guided Walkthrough</h2>
  <div data-flowchart-root>
    <div class="tk-step-progress tk-no-print">${stepButtons}</div>
    ${stepPanels}
    ${terminalPanels}
  </div>
</div>
<h2 class="tk-print-section-heading" style="margin-top:34px">1-Page Visual Flowchart (Print-Ready)</h2>
${svgDiagram}
<div class="tk-table-wrap">
  <table>
    <thead><tr><th class="tk-col-stage">Stage</th><th class="tk-col-obj">Objective</th><th class="tk-col-checks">Key Verification Checks</th></tr></thead>
    <tbody>
      ${UNIVERSAL_FLOWCHART_STEPS.map(
        (s) =>
          `<tr><td><strong>${escapeHtml(s.stageCode)}</strong></td><td>${escapeHtml(s.title)}</td><td><strong>Safety gate:</strong> ${escapeHtml(s.safetyGate)}<br>${escapeHtml(s.checks.join(" · "))}</td></tr>`,
      ).join("\n")}
    </tbody>
  </table>
</div>`;

  return renderToolkitPageShell({
    path: "/toolkit/flowchart",
    title: "Universal Troubleshooting Flowchart · FactoryLM",
    description:
      "Free interactive and printable 7-stage Universal Industrial Troubleshooting Flowchart for electrical, mechanical, hydraulic, and pneumatic faults with LOTO.",
    eyebrow: "FactoryLM Free Toolkit · Asset #1 · Interactive + 1-Page Printable",
    h1: "Universal Industrial Troubleshooting Flowchart",
    lede: "A disciplined, safety-first half-split decision framework for restoring faulted industrial equipment without guessing or skipping zero-energy checks.",
    breadcrumbName: "Universal Troubleshooting Flowchart",
    sourceTool: "toolkit-flowchart",
    bodyClass: "tk-page-flowchart",
    bodyHtml,
    faqs,
  });
}

// ---------------------------------------------------------------------------
// Asset 2: GET /toolkit/pocket-reference
// ---------------------------------------------------------------------------
export function renderPocketReferenceHtml(): string {
  const faqs: GuideFaq[] = [
    {
      question: "Are the electrical and motor formulas in this Pocket Reference equipment-specific?",
      answer: "No. They are universal physics and standard NEMA/OSHA engineering reference formulas. Always verify actual motor FLA, torque, voltage ratings, and fault clearing steps in your machine's OEM manual and applicable NEC/NFPA 70E tables.",
    },
    {
      question: "How do I print this as a shop-floor reference card?",
      answer: "Click Print / Save 1-Page Pocket Reference to generate a toner-friendly black-and-white sheet via your browser's Print or Save as PDF dialog.",
    },
    {
      question: "Where can I find model-specific VFD fault codes?",
      answer: "Use the Universal Fault-Code Lookup (/toolkit/fault-lookup) or Equipment Library (/equipment) for verified OEM fault tables citing exact manual publication numbers and page numbers.",
    },
  ];

  const bodyHtml = `${renderSafetyBanner()}
<div class="tk-actions tk-no-print">
  <button type="button" class="btn btn-primary" data-print-page data-cta="pocket_ref_print">Print / Save Pocket Reference PDF</button>
  <a class="btn btn-ghost" href="/toolkit/calculators">Open Live Calculators</a>
  <a class="btn btn-ghost" href="/toolkit/fault-lookup">OEM Fault Lookup</a>
</div>
<div class="tk-grid">
  <article class="tk-card">
    <h3>1. Core Electrical &amp; 3-Phase Power Formulas</h3>
    <ul class="oem-checks">
      <li><strong>Ohm&rsquo;s Law (DC / Resistive):</strong> V = I × R &nbsp;|&nbsp; I = V / R &nbsp;|&nbsp; R = V / I</li>
      <li><strong>DC Power:</strong> P (W) = V × I &nbsp;|&nbsp; <strong>1-Phase AC:</strong> P (W) = V × I × PF</li>
      <li><strong>3-Phase AC Power:</strong> P (W) = √3 × V<sub>LL</sub> × I<sub>L</sub> × PF &nbsp;(√3 ≈ 1.732)</li>
      <li><strong>3-Phase Motor FLA Est.:</strong> I = (HP × 746) / (1.732 × V<sub>LL</sub> × η × PF) &nbsp;(η as decimal, e.g. 0.91)</li>
      <li><strong>1 HP = 746 W = 0.746 kW</strong> (mechanical shaft output)</li>
      <li><strong>NEC Sizing Rule:</strong> Size conductors &amp; branch protection from NEC Table 430.250 FLC; size overloads from motor nameplate FLA per NEC 430.32.</li>
    </ul>
  </article>
  <article class="tk-card">
    <h3>2. AC Motor Synchronous Speed (Ns = 120 × f / P)</h3>
    <div class="tk-table-wrap">
      <table>
        <thead><tr><th>Poles</th><th>60 Hz Sync RPM</th><th>50 Hz Sync RPM</th><th>Typical Loaded (60 Hz)</th></tr></thead>
        <tbody>
          <tr><td>2</td><td>3,600</td><td>3,000</td><td>~3,450–3,550</td></tr>
          <tr><td>4</td><td>1,800</td><td>1,500</td><td>~1,725–1,775</td></tr>
          <tr><td>6</td><td>1,200</td><td>1,000</td><td>~1,140–1,180</td></tr>
          <tr><td>8</td><td>900</td><td>750</td><td>~850–885</td></tr>
        </tbody>
      </table>
    </div>
  </article>
  <article class="tk-card">
    <h3>3. 4–20 mA Analog Loop Quick Table (250 Ω Shunt)</h3>
    <div class="tk-table-wrap">
      <table>
        <thead><tr><th>% Span</th><th>Loop mA</th><th>Across 250 Ω</th><th>Diagnostic State</th></tr></thead>
        <tbody>
          <tr><td>NAMUR Low Fault</td><td>&le; 3.6 mA</td><td>&le; 0.90 V</td><td>Low-side failure indication (verify device docs; e.g., downscale fault, open loop, or power loss)</td></tr>
          <tr><td>0% (Live Zero)</td><td>4.0 mA</td><td>1.00 V</td><td>LRV (3.8 mA = lower measuring limit)</td></tr>
          <tr><td>25%</td><td>8.0 mA</td><td>2.00 V</td><td>Normal</td></tr>
          <tr><td>50%</td><td>12.0 mA</td><td>3.00 V</td><td>Normal</td></tr>
          <tr><td>75%</td><td>16.0 mA</td><td>4.00 V</td><td>Normal</td></tr>
          <tr><td>100%</td><td>20.0 mA</td><td>5.00 V</td><td>URV (20.5 mA = upper measuring limit)</td></tr>
          <tr><td>NAMUR High Fault</td><td>&ge; 21.0 mA</td><td>&ge; 5.25 V</td><td>High-side failure indication (verify device docs; e.g., upscale fault, loop short, or over-range fault)</td></tr>
        </tbody>
      </table>
    </div>
  </article>
  <article class="tk-card">
    <h3>4. NEMA MG 1 Motor Insulation Thermal Classes</h3>
    <div class="tk-table-wrap">
      <table>
        <thead><tr><th>Class</th><th>Max Hot-Spot Temp</th><th>Notes</th></tr></thead>
        <tbody>
          <tr><td><strong>A</strong></td><td>105 °C (221 °F)</td><td>Legacy equipment only</td></tr>
          <tr><td><strong>B</strong></td><td>130 °C (266 °F)</td><td>Older standard motors</td></tr>
          <tr><td><strong>F</strong></td><td>155 °C (311 °F)</td><td>Common industrial / VFD baseline</td></tr>
          <tr><td><strong>H</strong></td><td>180 °C (356 °F)</td><td>High-ambient / severe-duty</td></tr>
        </tbody>
      </table>
    </div>
    <p class="fine" style="margin-top:8px">Note: An IR gun on the outer motor frame reads roughly 25–45 °C cooler than the internal winding hot-spot.</p>
  </article>
  <article class="tk-card">
    <h3>5. OSHA 1910.147 Six-Step LOTO Sequence</h3>
    <ol style="padding-left:18px;margin:0;font-size:14px">
      <li>Prepare &amp; notify affected employees; review machine-specific energy-control procedure.</li>
      <li>Shut down machine using normal stopping controls.</li>
      <li>Isolate ALL energy sources (electrical, air, hydraulic, thermal, gravity).</li>
      <li>Apply personal lock &amp; tag to every isolation device.</li>
      <li>Dissipate or restrain stored energy (VFD DC bus bleed, bleed air/oil to 0 PSI, block suspended loads).</li>
      <li>Verify zero energy (Try-Start, then return Start/operating controls to OFF/Neutral + Live-Dead-Live voltage test by qualified person).</li>
    </ol>
  </article>
  <article class="tk-card">
    <h3>6. Fluid-Power &amp; Unit Quick Conversions</h3>
    <ul class="oem-checks">
      <li><strong>Cylinder Force:</strong> F (lbf) = PSI × Area (in²); &nbsp;A = π(D/2)²</li>
      <li><strong>Hydraulic Speed:</strong> in/min = (GPM × 231) / Area (in²)</li>
      <li><strong>Pressure:</strong> 1 bar = 14.504 PSI &nbsp;|&nbsp; 1 MPa = 145.04 PSI</li>
      <li><strong>Temperature:</strong> °F = (°C × 9/5) + 32 &nbsp;|&nbsp; °C = (°F − 32) × 5/9</li>
      <li><strong>Torque:</strong> 1 N·m = 0.7376 ft·lbf = 8.851 in·lbf</li>
    </ul>
  </article>
</div>`;

  return renderToolkitPageShell({
    path: "/toolkit/pocket-reference",
    title: "Industrial Maintenance Pocket Reference · FactoryLM",
    description:
      "Free printable 1-page maintenance pocket reference: 3-phase motor formulas, sync speeds, 4-20mA table, NEMA insulation classes, and OSHA 1910.147 LOTO steps.",
    eyebrow: "FactoryLM Free Toolkit · Asset #2 · Printable Field Card",
    h1: "Industrial Maintenance Pocket Reference Guide",
    lede: "Essential shop-floor formulas, 4–20 mA tables, motor speed charts, insulation ratings, and OSHA 1910.147 LOTO steps formatted for phones and 1-page printouts.",
    breadcrumbName: "Pocket Reference Guide",
    sourceTool: "toolkit-pocket-reference",
    bodyClass: "tk-page-pocket-reference",
    bodyHtml,
    faqs,
  });
}

// ---------------------------------------------------------------------------
// Asset 3: GET /toolkit/fault-lookup
// ---------------------------------------------------------------------------
export function renderFaultLookupPageHtml(): string {
  const allFaults = getVerifiedFaultSearchIndex();
  const manufacturers = [...new Set(allFaults.map((f) => f.manufacturer))].sort();
  const sampleRows = allFaults.slice(0, 25);

  const faqs: GuideFaq[] = [
    {
      question: "How many OEM fault codes can I search in the Universal Fault-Code Lookup?",
      answer: `You can instantly search ${allFaults.length.toLocaleString("en-US")} verified OEM fault codes spanning ${manufacturers.length} industrial equipment manufacturers, each citing its exact OEM publication number and manual page.`,
    },
    {
      question: "What if my drive model or fault code is not in the public directory yet?",
      answer: "FactoryLM never guesses an unlisted fault code. Open a free MIRA Equipment Notebook, attach your machine's exact OEM PDF manual, and MIRA will answer with direct citations to your document's pages.",
    },
    {
      question: "Can I query these verified fault codes from my own AI agent or CMMS?",
      answer: "Yes. FactoryLM provides a read-only Partner REST API (/api/v1/faults) and Hosted Streamable-HTTP MCP server for approved OEM packs.",
    },
  ];

  const stats = getToolkitCatalogStats();
  const tierPills = `<button type="button" class="tk-pill is-active" data-fault-tier="all" aria-pressed="true">All Verified (${allFaults.length})</button><button type="button" class="tk-pill" data-fault-tier="primary_pdf" aria-pressed="false">Primary OEM PDF Only (${stats.primaryPdfFaultCount})</button>`;
  const mfgPills = `<button type="button" class="tk-pill is-active" data-fault-mfg="all" aria-pressed="true">All (${manufacturers.length} OEMs)</button>${manufacturers
    .map((m) => `<button type="button" class="tk-pill" data-fault-mfg="${escapeHtml(m.toLowerCase())}" aria-pressed="false">${escapeHtml(m)}</button>`)
    .join("")}`;

  const initialRows = sampleRows
    .map((f) => {
      const badge =
        f.verificationTier === "primary_pdf"
          ? '<span class="tk-badge tk-badge--ok">Primary PDF</span>'
          : '<span class="tk-badge tk-badge--muted">OEM Pack</span>';
      return `<tr><td><code><strong>${escapeHtml(f.code)}</strong></code></td><td>${escapeHtml(f.name)}</td><td>${escapeHtml(f.manufacturer)} ${escapeHtml(f.exactModel)}</td><td>${escapeHtml(f.pubNumber)} · ${escapeHtml(f.pageRef)}<br>${badge}</td><td><a href="${escapeHtml(f.guidePath)}">Open guide</a></td></tr>`;
    })
    .join("\n");

  const bodyHtml = `${renderSafetyBanner()}
<p class="fine" style="margin:12px 0 6px"><strong>Verification transparency:</strong> Only verified OEM fault codes appear here (${stats.primaryPdfFaultCount} Primary OEM PDF + ${allFaults.length - stats.primaryPdfFaultCount} SHA-256 OEM PDF pack faults). Drive parameters live in the <a href="/parameters">Parameter Catalog</a>, and ${stats.quarantinedFaultCount} unverified/mismatched legacy rows are quarantined until clean-room verification.</p>
<div data-fault-lookup-root data-total-count="${allFaults.length}">
  <div class="tk-form-grid">
    <div>
      <label class="tk-label" for="tk-fault-q">Search fault code, model, or symptom</label>
      <input class="tk-input" id="tk-fault-q" data-fault-query type="search" maxlength="120" placeholder="Try: F004, F30001, 2310, ocA, overcurrent, undervoltage, STO, PowerFlex 525…">
    </div>
    <div style="align-self:end">
      <p class="fine" data-fault-status>Showing top 25 of ${allFaults.length.toLocaleString("en-US")} verified OEM fault codes — type to search all codes instantly.</p>
    </div>
  </div>
  <div class="tk-subnav" style="margin-bottom:8px">${tierPills}</div>
  <div class="tk-subnav" style="margin-bottom:14px">${mfgPills}</div>
  <div class="tk-table-wrap">
    <table>
      <thead><tr><th>Code</th><th>Fault Name</th><th>Equipment</th><th>OEM Source &amp; Tier</th><th>Guide</th></tr></thead>
      <tbody data-fault-tbody>${initialRows}</tbody>
    </table>
  </div>
</div>
<div class="guide-cta-strip">
  <div>
    <strong>Code not listed or need model-specific reset &amp; schematic checks?</strong>
    <p>Upload your equipment's exact OEM PDF manual into a free MIRA Equipment Notebook and inspect the cited pages in your workspace (see <a href="/limitations">limitations</a> for current scope).</p>
  </div>
  <div class="cta-row">
    <a class="btn btn-primary" href="https://app.factorylm.com/signup/">Open free MIRA Notebook</a>
    <a class="btn btn-ghost" href="/equipment">Browse all OEM guides</a>
  </div>
</div>`;

  return renderToolkitPageShell({
    path: "/toolkit/fault-lookup",
    title: "Universal Industrial Fault-Code Lookup · FactoryLM",
    description:
      "Search 700+ verified OEM VFD and PLC fault codes across 11 manufacturers with exact manual publication numbers and page references. Zero login required.",
    eyebrow: `FactoryLM Free Toolkit · Asset #3 · ${allFaults.length.toLocaleString("en-US")} Verified OEM Fault Codes`,
    h1: "Universal Fault-Code Lookup",
    lede: "Type any fault code, drive model, or symptom to find the verified OEM fault definition, publication revision, and manual page citation—no account required.",
    breadcrumbName: "Universal Fault-Code Lookup",
    sourceTool: "toolkit-fault-lookup",
    bodyHtml,
    faqs,
  });
}

// ---------------------------------------------------------------------------
// Asset 4: GET /toolkit/manuals
// ---------------------------------------------------------------------------
export function renderManualFinderPageHtml(): string {
  const manuals = getVerifiedManualFinderCatalog();
  const manufacturers = [...new Set(manuals.map((m) => m.manufacturer))].sort();

  const rows = manuals
    .map((m) => {
      const links: string[] = [];
      if (m.officialUrl) links.push(`<a href="${escapeHtml(m.officialUrl)}" target="_blank" rel="noopener">Official OEM PDF</a>`);
      if (m.faultGuidePath) links.push(`<a href="${escapeHtml(m.faultGuidePath)}">${m.faultCount > 0 ? `Fault guide (${m.faultCount})` : "Fault guide"}</a>`);
      if (m.parameterGuidePath) links.push(`<a href="${escapeHtml(m.parameterGuidePath)}">Parameters (${m.paramCount})</a>`);
      if (m.swapModelSlug) links.push(`<a href="/swap">Drive swaps</a>`);
      const searchStr = `${m.manufacturer} ${m.exactModel} ${m.series} ${m.category} ${m.publicationNumber} ${m.documentTitle}`;
      return `<tr data-filter-item data-mfg="${escapeHtml(m.manufacturer.toLowerCase())}" data-search="${escapeHtml(searchStr)}">
  <td><strong>${escapeHtml(m.manufacturer)}</strong><br><span class="muted" style="font-size:13px">${escapeHtml(m.exactModel)}</span></td>
  <td>${escapeHtml(m.documentTitle)}<br><span class="muted" style="font-size:12px">${escapeHtml(m.category)}</span></td>
  <td><code>${escapeHtml(m.publicationNumber)}</code><br><span class="muted" style="font-size:12px">${escapeHtml(m.revision)} · ${escapeHtml(m.pages)}</span></td>
  <td><div class="pillar-links">${links.join(" · ")}</div></td>
</tr>`;
    })
    .join("\n");

  const faqs: GuideFaq[] = [
    {
      question: "Does FactoryLM host pirated copies of OEM manuals?",
      answer: "No. The OEM Manual Finder lists verified publication numbers, revisions, direct official manufacturer links where available, and clean-room cited reference guides. FactoryLM is not affiliated with or endorsed by any OEM.",
    },
    {
      question: "What if I already have the PDF manual for my machine?",
      answer: "Create a free individual MIRA account, attach your readable OEM PDF or electrical print set to an Equipment Notebook, and ask questions with page citations back to your exact document revision.",
    },
    {
      question: "How often are new OEM publications added to the directory?",
      answer: "New manuals are prioritized directly from technician search demand and missing-manual requests, and added only after clean-room extraction and citation verification.",
    },
  ];

  const bodyHtml = `${renderSafetyBanner("Always confirm that the publication number and firmware revision match the exact nameplate and firmware on your equipment before changing parameters.")}
<div data-filter-scope data-tool="manual-finder" data-unit="verified manuals">
  <div class="tk-form-grid">
    <div>
      <label class="tk-label" for="tk-manual-q">Search brand, model, or publication number</label>
      <input class="tk-input" id="tk-manual-q" data-filter-input type="search" maxlength="120" placeholder="Try: PowerFlex 525, 520-UM001, G120, ACS580, GS10, GA500, Altivar, Danfoss…">
    </div>
    <div style="align-self:end">
      <p class="fine" data-filter-count>${manuals.length} of ${manuals.length} verified manuals</p>
    </div>
  </div>
  <div class="tk-subnav" style="margin-bottom:14px">
    <button type="button" class="tk-pill is-active" data-mfg-filter="all" aria-pressed="true">All (${manufacturers.length} OEMs)</button>
    ${manufacturers.map((m) => `<button type="button" class="tk-pill" data-mfg-filter="${escapeHtml(m.toLowerCase())}" aria-pressed="false">${escapeHtml(m)}</button>`).join("")}
  </div>
  <div class="tk-table-wrap">
    <table>
      <thead><tr><th>Equipment</th><th>OEM Publication</th><th>Pub # / Revision</th><th>Verified Resources</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>
</div>`;

  return renderToolkitPageShell({
    path: "/toolkit/manuals",
    title: "OEM Industrial Manual Finder · FactoryLM",
    description:
      "Find verified industrial OEM manuals by brand, model, or publication number across Allen-Bradley, Siemens, ABB, Yaskawa, Danfoss, Schneider, and Omron.",
    eyebrow: `FactoryLM Free Toolkit · Asset #4 · ${manuals.length} Verified OEM Publications`,
    h1: "OEM Manual Finder",
    lede: "Locate exact OEM publication numbers, verified manual revisions, official manufacturer PDFs, and cited fault & parameter guides in seconds.",
    breadcrumbName: "OEM Manual Finder",
    sourceTool: "toolkit-manuals",
    bodyHtml,
    faqs,
  });
}

// ---------------------------------------------------------------------------
// Asset 5: GET /toolkit/calculators
// ---------------------------------------------------------------------------
export function renderCalculatorsPageHtml(): string {
  const faqs: GuideFaq[] = [
    {
      question: "Should I use the 3-Phase Motor FLA estimator instead of the motor nameplate or NEC tables?",
      answer: "No. The 3-Phase Motor FLA calculator provides a theoretical engineering estimate. Per NEC 430.6(A)(1), size conductors and branch-circuit protection from NEC Table 430.250 FLC, and size motor overload protection from the exact motor nameplate FLA per NEC 430.32.",
    },
    {
      question: "How does the 4–20 mA Loop Scaler flag NAMUR NE43 fault bands?",
      answer: "Following NAMUR NE43 industrial instrumentation standards, readings at or below 3.6 mA flag a low-side failure indication and readings at or above 21.0 mA flag a high-side failure indication (3.8–20.5 mA marks the measuring limits). Because transmitters can be configured for upscale or downscale burnout, always verify the actual fault cause against the applicable device documentation.",
    },
    {
      question: "Do these calculators work on a phone with poor plant Wi-Fi?",
      answer: "Yes. Once loaded, all six calculators run locally in your browser with zero server round-trips and zero login.",
    },
  ];

  const bodyHtml = `${renderSafetyBanner("Calculators provide standard textbook engineering estimates only. Verify final wire sizing, breaker/overload selection, and pressure limits against equipment nameplates, OEM manuals, and governing electrical/mechanical codes (NEC, OSHA, NFPA 70E).")}
<div class="tk-grid">
  <article class="tk-card" data-calc="ohms">
    <span class="tk-badge">Calculator 1 · DC / Resistive</span>
    <h3>Ohm&rsquo;s Law &amp; Power</h3>
    <p class="muted" style="font-size:13px">DC / purely resistive (PF = 1). Enter any <strong>two</strong> positive values (leave two blank).</p>
    <div class="tk-form-grid">
      <div><label class="tk-label" for="c-ohm-v">Voltage (V)</label><input class="tk-input" id="c-ohm-v" name="voltage" type="number" step="any" placeholder="e.g. 24"></div>
      <div><label class="tk-label" for="c-ohm-i">Current (A)</label><input class="tk-input" id="c-ohm-i" name="current" type="number" step="any" placeholder="e.g. 0.5"></div>
      <div><label class="tk-label" for="c-ohm-r">Resistance (Ω)</label><input class="tk-input" id="c-ohm-r" name="resistance" type="number" step="any" placeholder="blank"></div>
      <div><label class="tk-label" for="c-ohm-p">Power (W)</label><input class="tk-input" id="c-ohm-p" name="power" type="number" step="any" placeholder="blank"></div>
    </div>
    <div class="tk-actions"><button type="button" class="btn btn-primary btn-sm" data-calc-run>Calculate</button><button type="button" class="btn btn-ghost btn-sm" data-calc-clear>Clear</button></div>
    <div class="tk-result" data-calc-out>Enter any two values and click Calculate.</div>
  </article>

  <article class="tk-card" data-calc="motor3ph">
    <span class="tk-badge">Calculator 2 · 3-Phase AC Motor</span>
    <h3>3-Phase Motor FLA &amp; kW Estimator</h3>
    <div class="tk-form-grid">
      <div><label class="tk-label" for="c-m-hp">Horsepower (HP)</label><input class="tk-input" id="c-m-hp" name="hp" type="number" step="any" value="10"></div>
      <div><label class="tk-label" for="c-m-v">Line Voltage (V<sub>LL</sub>)</label><input class="tk-input" id="c-m-v" name="voltage" type="number" step="any" value="480"></div>
      <div><label class="tk-label" for="c-m-eff">Efficiency (%)</label><input class="tk-input" id="c-m-eff" name="eff" type="number" step="any" value="91"></div>
      <div><label class="tk-label" for="c-m-pf">Power Factor</label><input class="tk-input" id="c-m-pf" name="pf" type="number" step="0.01" value="0.85"></div>
    </div>
    <div class="tk-actions"><button type="button" class="btn btn-primary btn-sm" data-calc-run>Calculate</button></div>
    <div class="tk-result" data-calc-out>Click Calculate to estimate 3-phase FLA, kW, and kVA.</div>
  </article>

  <article class="tk-card" data-calc="sync">
    <span class="tk-badge">Calculator 3 · AC Motor Speed</span>
    <h3>Synchronous Speed &amp; Slip %</h3>
    <div class="tk-form-grid">
      <div><label class="tk-label" for="c-s-hz">Frequency (Hz)</label><input class="tk-input" id="c-s-hz" name="hz" type="number" step="any" value="60"></div>
      <div><label class="tk-label" for="c-s-p">Motor Poles</label><select class="tk-select" id="c-s-p" name="poles"><option value="2">2 Poles</option><option value="4" selected>4 Poles</option><option value="6">6 Poles</option><option value="8">8 Poles</option><option value="10">10 Poles</option><option value="12">12 Poles</option></select></div>
      <div><label class="tk-label" for="c-s-rpm">Actual Rotor RPM (opt.)</label><input class="tk-input" id="c-s-rpm" name="rpm" type="number" step="any" value="1755"></div>
    </div>
    <div class="tk-actions"><button type="button" class="btn btn-primary btn-sm" data-calc-run>Calculate</button></div>
    <div class="tk-result" data-calc-out>Click Calculate to compute Ns and slip %.</div>
  </article>

  <article class="tk-card" data-calc="loop420">
    <span class="tk-badge">Calculator 4 · Instrumentation</span>
    <h3>4–20 mA Analog Loop Scaler</h3>
    <div class="tk-form-grid">
      <div><label class="tk-label" for="c-l-mode">Direction</label><select class="tk-select" id="c-l-mode" name="mode"><option value="ma_to_eng" selected>mA → Engineering Units</option><option value="eng_to_ma">Engineering Units → mA</option></select></div>
      <div><label class="tk-label" for="c-l-val">Input Value</label><input class="tk-input" id="c-l-val" name="val" type="number" step="any" value="12"></div>
      <div><label class="tk-label" for="c-l-lrv">LRV (4 mA / 0%)</label><input class="tk-input" id="c-l-lrv" name="lrv" type="number" step="any" value="0"></div>
      <div><label class="tk-label" for="c-l-urv">URV (20 mA / 100%)</label><input class="tk-input" id="c-l-urv" name="urv" type="number" step="any" value="150"></div>
    </div>
    <div class="tk-actions"><button type="button" class="btn btn-primary btn-sm" data-calc-run>Calculate</button></div>
    <div class="tk-result" data-calc-out>Click Calculate to scale and check NAMUR NE43 loop health.</div>
  </article>

  <article class="tk-card" data-calc="hydraulic">
    <span class="tk-badge">Calculator 5 · Hydraulics</span>
    <h3>Hydraulic Cylinder Force &amp; Speed</h3>
    <div class="tk-form-grid">
      <div><label class="tk-label" for="c-h-bore">Bore Dia. (in)</label><input class="tk-input" id="c-h-bore" name="bore" type="number" step="any" value="4"></div>
      <div><label class="tk-label" for="c-h-rod">Rod Dia. (in)</label><input class="tk-input" id="c-h-rod" name="rod" type="number" step="any" value="2"></div>
      <div><label class="tk-label" for="c-h-psi">Pressure (PSI)</label><input class="tk-input" id="c-h-psi" name="psi" type="number" step="any" value="2000"></div>
      <div><label class="tk-label" for="c-h-gpm">Flow (GPM)</label><input class="tk-input" id="c-h-gpm" name="gpm" type="number" step="any" value="10"></div>
    </div>
    <div class="tk-actions"><button type="button" class="btn btn-primary btn-sm" data-calc-run>Calculate</button></div>
    <div class="tk-result" data-calc-out>Click Calculate for extend/retract lbf and speed (in/min).</div>
  </article>

  <article class="tk-card" data-calc="pneumatic">
    <span class="tk-badge">Calculator 6 · Pneumatics</span>
    <h3>Pneumatic Cylinder Force &amp; SCFM (Double-Acting, Sea-Level 14.7 psia)</h3>
    <div class="tk-form-grid">
      <div><label class="tk-label" for="c-p-bore">Bore Dia. (in)</label><input class="tk-input" id="c-p-bore" name="bore" type="number" step="any" value="2.5"></div>
      <div><label class="tk-label" for="c-p-rod">Rod Dia. (in)</label><input class="tk-input" id="c-p-rod" name="rod" type="number" step="any" value="0.625"></div>
      <div><label class="tk-label" for="c-p-stroke">Stroke (in)</label><input class="tk-input" id="c-p-stroke" name="stroke" type="number" step="any" value="12"></div>
      <div><label class="tk-label" for="c-p-psi">Supply (PSIG)</label><input class="tk-input" id="c-p-psi" name="psi" type="number" step="any" value="90"></div>
      <div><label class="tk-label" for="c-p-cpm">Cycles / min</label><input class="tk-input" id="c-p-cpm" name="cpm" type="number" step="any" value="15"></div>
    </div>
    <div class="tk-actions"><button type="button" class="btn btn-primary btn-sm" data-calc-run>Calculate</button></div>
    <div class="tk-result" data-calc-out>Click Calculate for thrust force and SCFM air demand.</div>
  </article>
</div>`;

  return renderToolkitPageShell({
    path: "/toolkit/calculators",
    title: "Industrial Engineering Calculators · FactoryLM",
    description:
      "Free industrial maintenance calculators: Ohm's Law, 3-Phase Motor FLA, Sync Speed & Slip, 4-20mA Loop Scaler, Hydraulic Cylinder Force, and Pneumatic SCFM.",
    eyebrow: "FactoryLM Free Toolkit · Asset #5 · 6 Deterministic Calculators",
    h1: "Industrial Engineering Calculator Library",
    lede: "Six fast, formula-transparent maintenance calculators built for the plant floor—with live NAMUR NE43 4–20 mA fault flags and zero login.",
    breadcrumbName: "Engineering Calculators",
    sourceTool: "toolkit-calculators",
    bodyHtml,
    faqs,
  });
}

// ---------------------------------------------------------------------------
// Asset 6: GET /toolkit/references
// ---------------------------------------------------------------------------
export function renderDisciplineReferencesHtml(): string {
  const tabs = DISCIPLINE_REFERENCES.map(
    (d, i) =>
      `<button type="button" class="tk-pill${i === 0 ? " is-active" : ""}" data-tab-btn="${escapeHtml(d.id)}" aria-pressed="${i === 0 ? "true" : "false"}">${escapeHtml(d.title)}</button>`,
  ).join("");

  const sections = DISCIPLINE_REFERENCES.map(
    (d, i) => `<section data-tab-panel="${escapeHtml(d.id)}" class="${i > 0 ? "is-hidden" : ""}" style="margin-top:20px">
  <h2>${escapeHtml(d.title)}</h2>
  <p class="muted">${escapeHtml(d.intro)}</p>
  <div class="tk-table-wrap">
    <table>
      <thead><tr><th>Observed Symptom</th><th>Safety Boundary (Read First)</th><th>Probable Causes</th><th>Safe Verification Check</th></tr></thead>
      <tbody>
        ${d.rows
          .map(
            (r) =>
              `<tr><td><strong>${escapeHtml(r.symptom)}</strong></td><td><strong>${escapeHtml(r.safetyNote)}</strong></td><td>${escapeHtml(r.probableCauses)}</td><td>${escapeHtml(r.safeCheck)}</td></tr>`,
          )
          .join("\n")}
      </tbody>
    </table>
  </div>
</section>`,
  ).join("\n");

  const faqs: GuideFaq[] = [
    {
      question: "Do these four discipline references replace OEM troubleshooting procedures?",
      answer: "No. They provide general, safety-conscious diagnostic patterns across electrical, mechanical, hydraulic, and pneumatic systems. Always verify model-specific ratings, pressures, clearances, and reset procedures in the OEM manual.",
    },
    {
      question: "Can I print all four disciplines for our maintenance binder?",
      answer: "Yes. Click Print / Save Reference Tables or switch to any discipline tab to review on mobile.",
    },
    {
      question: "Where do I start if I don't know which discipline is causing the trip?",
      answer: "Start with the Universal Industrial Troubleshooting Flowchart (/toolkit/flowchart), which walks through the half-split check to separate upstream control signals from downstream electrical, mechanical, hydraulic, or pneumatic faults.",
    },
  ];

  const bodyHtml = `${renderSafetyBanner()}
<div data-tab-group>
  <div class="tk-actions tk-no-print" style="align-items:center;justify-content:space-between">
    <div class="tk-subnav" style="margin:0">${tabs}<button type="button" class="tk-pill" data-tab-btn="all" aria-pressed="false">Show All 4</button></div>
    <button type="button" class="btn btn-ghost btn-sm" data-print-page>Print Reference Tables</button>
  </div>
  ${sections}
</div>`;

  return renderToolkitPageShell({
    path: "/toolkit/references",
    title: "4-Discipline Troubleshooting References · FactoryLM",
    description:
      "Safety-first industrial troubleshooting reference tables across electrical controls, mechanical drives, hydraulics, and pneumatics. Free and printable.",
    eyebrow: "FactoryLM Free Toolkit · Asset #6 · 4 Core Maintenance Disciplines",
    h1: "Multi-Discipline Troubleshooting References",
    lede: "Structured symptom-to-check reference matrices spanning electrical, mechanical, hydraulic, and pneumatic systems—with explicit LOTO and stored-energy boundaries.",
    breadcrumbName: "4-Discipline References",
    sourceTool: "toolkit-references",
    bodyHtml,
    faqs,
  });
}

// ---------------------------------------------------------------------------
// Asset 7: GET /toolkit/nameplate-reader
// ---------------------------------------------------------------------------
export function renderNameplateReaderHtml(): string {
  const faqs: GuideFaq[] = [
    {
      question: "How does the free Nameplate Reader connect to MIRA?",
      answer: "This free web tool decodes stamped nameplate fields manually with zero login. Inside a free MIRA workspace (app.factorylm.com), you can record equipment identity and attach your OEM motor/drive manual PDFs to check cited pages in your notebook (see /limitations for current scope).",
    },
    {
      question: "Why does the decoder warn about Explosion Proof (XP) enclosures on VFDs?",
      answer: "Running a standard or hazardous-location motor on a VFD introduces PWM heating and shaft-voltage stresses. Hazardous-location (XP) motors require explicit UL/CSA inverter-duty listing and thermal interlocks approved for the Division/Zone.",
    },
    {
      question: "How is Service Factor Amps calculated?",
      answer: "Service Factor Amps = Nameplate FLA × Service Factor (e.g., 14 A × 1.15 SF = 16.1 A). Operating continuously above nameplate FLA reduces insulation life; verify overload settings against NEC 430.32 and the OEM manual.",
    },
  ];

  const bodyHtml = `${renderSafetyBanner("Never open a motor junction box or energized disconnect to inspect wiring without full LOTO and zero-energy verification.")}
<article class="tk-card" data-nameplate-decoder>
  <span class="tk-badge">Interactive NEMA / IEC Decoder</span>
  <h2>Decode Motor Nameplate Parameters</h2>
  <div class="tk-form-grid">
    <div><label class="tk-label" for="np-v">Voltage (V)</label><input class="tk-input" id="np-v" name="voltage" type="number" step="any" value="460"></div>
    <div><label class="tk-label" for="np-hp">Horsepower (HP)</label><input class="tk-input" id="np-hp" name="hp" type="number" step="any" value="10"></div>
    <div><label class="tk-label" for="np-fla">Nameplate FLA (A)</label><input class="tk-input" id="np-fla" name="fla" type="number" step="any" value="13.6"></div>
    <div><label class="tk-label" for="np-rpm">Base RPM</label><input class="tk-input" id="np-rpm" name="rpm" type="number" step="any" value="1760"></div>
    <div><label class="tk-label" for="np-hz">Frequency (Hz)</label><select class="tk-select" id="np-hz" name="hz"><option value="60" selected>60 Hz</option><option value="50">50 Hz</option></select></div>
    <div><label class="tk-label" for="np-sf">Service Factor (SF)</label><input class="tk-input" id="np-sf" name="sf" type="number" step="0.05" value="1.15"></div>
    <div><label class="tk-label" for="np-ins">Insulation Class</label><select class="tk-select" id="np-ins" name="ins"><option value="A">Class A (105°C)</option><option value="B">Class B (130°C)</option><option value="F" selected>Class F (155°C)</option><option value="H">Class H (180°C)</option></select></div>
    <div><label class="tk-label" for="np-enc">Enclosure</label><select class="tk-select" id="np-enc" name="enc"><option value="TEFC" selected>TEFC</option><option value="ODP">ODP</option><option value="TENV">TENV</option><option value="XP">XP (Explosion Proof)</option></select></div>
    <div><label class="tk-label" for="np-des">NEMA Design</label><select class="tk-select" id="np-des" name="des"><option value="A">Design A</option><option value="B" selected>Design B</option><option value="C">Design C</option><option value="D">Design D</option></select></div>
  </div>
  <div class="tk-actions">
    <button type="button" class="btn btn-primary" data-np-run>Decode Nameplate</button>
    <a class="btn btn-ghost" href="https://app.factorylm.com/signup/">Save motor specs in MIRA (Free)</a>
  </div>
  <div class="tk-result" data-np-out>Click Decode Nameplate to inspect poles, slip %, service-factor amps, thermal class, and VFD checks.</div>
</article>`;

  return renderToolkitPageShell({
    path: "/toolkit/nameplate-reader",
    title: "Motor Nameplate Reader & Decoder · FactoryLM",
    description:
      "Free NEMA/IEC motor nameplate decoder: compute poles, sync speed, slip %, service-factor amps, insulation class thermal limits, and VFD compatibility checks.",
    eyebrow: "FactoryLM Free Toolkit · Asset #7 · Interactive NEMA / IEC Decoder",
    h1: "Motor Nameplate Reader & Decoder",
    lede: "Translate stamped motor nameplate codes into plain-English commissioning checks, synchronous speed, slip, service-factor amps, and VFD compatibility flags.",
    breadcrumbName: "Motor Nameplate Reader",
    sourceTool: "toolkit-nameplate-reader",
    bodyHtml,
    faqs,
  });
}

// ---------------------------------------------------------------------------
// Asset 8: GET /toolkit/cross-reference
// ---------------------------------------------------------------------------
export function renderCrossReferencePageHtml(): string {
  const topPairs = SWAP_CATALOG.indexedPairs.slice(0, 12);
  const faqs: GuideFaq[] = [
    {
      question: "How does FactoryLM cross-reference parameters between different VFD brands?",
      answer: `FactoryLM's Rosetta Stone engine maps ${SWAP_CATALOG.concepts.length} canonical drive concepts across ${SWAP_CATALOG.models.length} verified OEM models (${SWAP_CATALOG.indexedPairs.length} indexed A→B swap guides), citing exact OEM manual page numbers for both drives—never AI-guessed equivalents.`,
    },
    {
      question: "What safety checks are mandatory before substituting an obsolete industrial component?",
      answer: "Never assume a parameter match equals drop-in safety compatibility. Always verify incoming line voltage/phase, continuous & overload current rating, Short-Circuit Current Rating (SCCR), Safe Torque Off (STO) SIL/PLe wiring, dynamic braking chopper/resistor specs, and enclosure rating against both OEM manuals.",
    },
    {
      question: "What if I need to cross-reference two drives that aren't paired yet?",
      answer: "Open a free MIRA workspace, attach both OEM manuals to an Equipment Notebook, and verify every parameter side-by-side with exact page citations.",
    },
  ];

  const bodyHtml = `${renderSafetyBanner("Parameter equivalents do not guarantee drop-in electrical, mechanical, or functional-safety (STO/SIL) equivalence. Always verify SCCR, braking, wiring terminals, and motor protection in both OEM manuals.")}
<div class="tk-grid">
  <article class="tk-card">
    <span class="tk-badge tk-badge--ok">Live Interactive Tool</span>
    <h3>Rosetta Stone Drive Swap Translator</h3>
    <p>Pick any Source Drive and Target Drive across ${SWAP_CATALOG.models.length} verified models to compare ${SWAP_CATALOG.concepts.length} fault and parameter concepts side-by-side with OEM page citations.</p>
    <div class="tk-actions"><a class="btn btn-primary" href="/swap" data-cta="xref_open_swap">Open Live Drive Swap Tool</a></div>
  </article>
  <article class="tk-card">
    <span class="tk-badge tk-badge--ok">1,893 Verified Parameters</span>
    <h3>Universal Parameter Catalog</h3>
    <p>Filter commissioning parameters across ${PACK_PARAMETER_GUIDES.length} OEM models with ranges, defaults, units, and direct cross-vendor equivalent chips.</p>
    <div class="tk-actions"><a class="btn btn-primary" href="/parameters" data-cta="xref_open_params">Open Parameter Catalog</a></div>
  </article>
</div>
<h2 style="margin-top:28px">Pre-Swap Engineering &amp; Safety Verification Checklist</h2>
<div class="tk-card">
  <ul class="oem-checks">
    <li><strong>Power &amp; Rating Match:</strong> Confirm supply voltage/phase, continuous output Amps (not just HP), and overload duty class (Normal Duty vs. Heavy Duty).</li>
    <li><strong>Fault &amp; Short-Circuit Protection:</strong> Verify upstream fusing/breaker type and SCCR per UL 508A / OEM manual.</li>
    <li><strong>Functional Safety (STO):</strong> Verify dual-channel Safe Torque Off terminal wiring, test-pulse tolerance, and required SIL / Performance Level (PLe).</li>
    <li><strong>Braking &amp; Thermal:</strong> Verify internal braking transistor availability, minimum ohm rating for external braking resistors, and panel cooling clearance.</li>
    <li><strong>Control &amp; Comms:</strong> Verify 24 VDC sink/source digital I/O logic, analog signal scaling (0–10 V vs. 4–20 mA), and fieldbus telegram/EDS/GSDML files.</li>
  </ul>
</div>
<h2 style="margin-top:28px">Popular Verified Cross-Brand Drive Swap Guides</h2>
<div class="tk-grid">
  ${topPairs
    .map(
      (p) => `<article class="tk-card">
    <span class="tk-badge tk-badge--muted">${p.sharedCount} verified equivalents</span>
    <h3><a href="${escapeHtml(p.path)}">${escapeHtml(p.sourceModel)} → ${escapeHtml(p.targetModel)}</a></h3>
    <p style="font-size:13px" class="muted">${p.faultCount} fault mappings · ${p.paramCount} parameter mappings · OEM page-cited.</p>
    <div class="pillar-links"><a href="${escapeHtml(p.path)}">Open swap table</a></div>
  </article>`,
    )
    .join("\n")}
</div>`;

  return renderToolkitPageShell({
    path: "/toolkit/cross-reference",
    title: "Industrial Component Cross-Reference · FactoryLM",
    description:
      "Cross-reference VFD fault codes and parameters across 20 industrial OEM drive models (45 verified swap guides + 1,893 parameters) plus pre-swap safety checks.",
    eyebrow: "FactoryLM Free Toolkit · Asset #8 · Rosetta Stone Cross-Reference",
    h1: "Industrial Component Cross-Reference",
    lede: "Translate parameters and fault codes across major industrial drive brands using clean-room OEM citations—paired with a mandatory pre-swap safety checklist.",
    breadcrumbName: "Component Cross-Reference",
    sourceTool: "toolkit-cross-reference",
    bodyHtml,
    faqs,
  });
}

// ---------------------------------------------------------------------------
// Asset 9: GET /toolkit/templates
// ---------------------------------------------------------------------------
export function renderTemplatesPageHtml(): string {
  const faqs: GuideFaq[] = [
    {
      question: "Can my crew fill these worksheets out on a phone or print blank copies?",
      answer: "Yes. Type directly into the fields on mobile or desktop and click Copy Plain-Text Summary (for pasting into your CMMS, email, or MIRA Shift Passdown) or Print / Save PDF for a clean shop-floor sheet.",
    },
    {
      question: "Does the LOTO checklist replace our site's OSHA 1910.147 energy-control procedure?",
      answer: "Never. It is a pre-work planning aid only. Every machine with multiple energy sources requires a plant-authorized, machine-specific LOTO procedure.",
    },
    {
      question: "How can our plant keep shift passdowns tied to each machine automatically?",
      answer: "MIRA Equipment Notebooks store machine manuals, fault notes, and Shift Passdown history in one place so the incoming shift never starts from scratch.",
    },
  ];

  const blocks = MAINTENANCE_TEMPLATES.map(
    (tpl) => `<article class="tk-card" id="${escapeHtml(tpl.id)}" data-template-card="${escapeHtml(tpl.id)}" style="margin-bottom:20px">
  <div class="tk-badges"><span class="tk-badge">Printable &amp; Copyable</span></div>
  <h2>${escapeHtml(tpl.title)}</h2>
  <p class="muted">${escapeHtml(tpl.subtitle)}</p>
  ${tpl.safetyNote ? `<div class="safety-card"><p>${escapeHtml(tpl.safetyNote)}</p></div>` : ""}
  <div class="tk-form-grid">
    ${tpl.fields
      .map(
        (f, i) => `<div>
      <label class="tk-label" for="${escapeHtml(tpl.id)}-f-${i}">${escapeHtml(f.label)}</label>
      <textarea class="tk-textarea" id="${escapeHtml(tpl.id)}-f-${i}" data-tpl-field="${escapeHtml(f.label)}" placeholder="${escapeHtml(f.placeholder)}"></textarea>
    </div>`,
      )
      .join("\n")}
  </div>
  <h3 style="margin-top:8px">Verification Checklist</h3>
  <ul style="list-style:none;padding:0;margin:0;display:grid;gap:8px">
    ${tpl.checklistItems
      .map(
        (item) =>
          `<li><label class="tk-consent" style="margin:0"><input type="checkbox" data-tpl-check="${escapeHtml(item)}"><span>${escapeHtml(item)}</span></label></li>`,
      )
      .join("\n")}
  </ul>
  <div class="tk-actions tk-no-print">
    <button type="button" class="btn btn-primary btn-sm" data-tpl-copy>Copy Plain-Text Summary</button>
    <button type="button" class="btn btn-ghost btn-sm" data-print-page>Print / Save PDF</button>
  </div>
  <p class="fine" data-tpl-copy-status role="status" aria-live="polite"></p>
</article>`,
  ).join("\n");

  const bodyHtml = `${renderSafetyBanner()}
<div class="tk-subnav tk-no-print" style="margin-bottom:18px">
  ${MAINTENANCE_TEMPLATES.map((t) => `<a class="tk-pill" href="#${escapeHtml(t.id)}">${escapeHtml(t.title)}</a>`).join("")}
</div>
${blocks}`;

  return renderToolkitPageShell({
    path: "/toolkit/templates",
    title: "Maintenance Templates & Worksheets · FactoryLM",
    description:
      "Four free printable and copyable shop-floor maintenance templates: 2 AM Shift Passdown Sheet, 5-Why RCA Worksheet, PM Checklist, and LOTO Planning Sheet.",
    eyebrow: "FactoryLM Free Toolkit · Asset #9 · 4 Printable Worksheets",
    h1: "Maintenance Templates & Worksheets",
    lede: "Standardized shop-floor worksheets you can fill in on a phone, copy cleanly into any CMMS or passdown log, or print for plant binders.",
    breadcrumbName: "Maintenance Templates",
    sourceTool: "toolkit-templates",
    bodyHtml,
    faqs,
  });
}

// ---------------------------------------------------------------------------
// Asset 10: GET /toolkit/machine-passport
// ---------------------------------------------------------------------------
export function renderMachinePassportHtml(): string {
  const defaultQrPayload = "https://factorylm.com/toolkit/fault-lookup?q=PowerFlex+525";
  const defaultQrSrc = `/api/toolkit/qr?text=${encodeURIComponent(defaultQrPayload)}`;

  const faqs: GuideFaq[] = [
    {
      question: "Does the Free Machine Passport store my plant's equipment data on FactoryLM servers?",
      answer: "No. This free generator builds your printable Machine Passport card directly in your browser and encodes only the public manual/lookup URL you choose into the QR image—zero login and zero plant data stored.",
    },
    {
      question: "Where should technicians mount a printed Machine Passport card?",
      answer: "Laminate the card and place it inside the control cabinet door or equipment binder pocket (never obstructing ventilation louvers, disconnect mechanisms, or arc-flash warning labels).",
    },
    {
      question: "How do I upgrade from a static QR card to a live Equipment Notebook?",
      answer: "Inside MIRA by FactoryLM (free for individual technicians), you can keep your OEM PDFs, readable electrical print sets, and shift passdown notes organized inside an Equipment Notebook.",
    },
  ];

  const bodyHtml = `${renderSafetyBanner("Mount laminated passport cards cleanly inside cabinet pockets without covering safety placards, nameplate data, or arc-flash labels.")}
<div data-machine-passport>
  <article class="tk-card tk-no-print">
    <span class="tk-badge">Live QR Card Builder · Zero Login</span>
    <h2>Build Your Printable Machine Passport</h2>
    <div class="tk-form-grid">
      <div><label class="tk-label" for="mp-tag">Asset Tag</label><input class="tk-input" id="mp-tag" name="tag" value="CV-101"></div>
      <div><label class="tk-label" for="mp-name">Machine Name</label><input class="tk-input" id="mp-name" name="name" value="Line 3 Discharge Conveyor"></div>
      <div><label class="tk-label" for="mp-loc">Area / Line</label><input class="tk-input" id="mp-loc" name="location" value="Packaging · Line 3"></div>
      <div><label class="tk-label" for="mp-model">Primary Drive / Controller</label><input class="tk-input" id="mp-model" name="model" value="Allen-Bradley PowerFlex 525 (25B-D4P0N104)"></div>
      <div><label class="tk-label" for="mp-elec">Voltage / FLA / Disconnect</label><input class="tk-input" id="mp-elec" name="electrical" value="480 VAC 3-Ph · 4.0 A · MCC-3B"></div>
      <div><label class="tk-label" for="mp-manual">OEM Manual Pub # &amp; Rev</label><input class="tk-input" id="mp-manual" name="manual" value="520-UM001O-EN-E (Sep 2025)"></div>
      <div><label class="tk-label" for="mp-spares">Critical Spares / Belt / Bearings</label><input class="tk-input" id="mp-spares" name="spares" value="25B-D4P0N104 drive · 2x 6205-2RS bearings"></div>
      <div><label class="tk-label" for="mp-qrurl">QR Destination URL (public URLs only — no secrets/tokens)</label><input class="tk-input" id="mp-qrurl" name="qrUrl" type="url" value="${escapeHtml(defaultQrPayload)}"></div>
    </div>
    <div class="tk-actions">
      <button type="button" class="btn btn-primary" data-mp-update>Update Passport &amp; QR</button>
      <button type="button" class="btn btn-ghost" data-print-page data-cta="passport_print">Print / Save Laminated Card</button>
      <a class="btn btn-ghost" href="https://app.factorylm.com/signup/">Save as live MIRA Notebook</a>
    </div>
    <div class="tk-result tk-result--stale is-hidden" data-mp-stale role="status" aria-live="polite" style="margin-top:12px"><strong>Passport fields edited — preview card &amp; QR are out of date.</strong> Click <strong>Update Passport &amp; QR</strong> before printing.</div>
  </article>

  <section class="tk-passport-card" aria-label="Printable Machine Passport preview">
    <div class="tk-passport-head">
      <div>
        <div style="font-size:11px;font-weight:800;letter-spacing:.1em;text-transform:uppercase;color:#c2410c">FACTORYLM MACHINE PASSPORT</div>
        <div style="font-size:22px;font-weight:800" data-mp-out="tag">CV-101</div>
        <div style="font-size:14px;color:#334155" data-mp-out="name">Line 3 Discharge Conveyor</div>
      </div>
      <div style="text-align:right;font-size:12px;color:#475569">
        <div data-mp-out="location">Packaging · Line 3</div>
        <div style="font-weight:700;color:#b91c1c;margin-top:4px">VERIFY ZERO ENERGY / LOTO</div>
      </div>
    </div>
    <div class="tk-passport-body">
      <dl class="tk-passport-dl">
        <div><dt>Primary Drive / Controller</dt><dd data-mp-out="model">Allen-Bradley PowerFlex 525 (25B-D4P0N104)</dd></div>
        <div><dt>Electrical / Isolation</dt><dd data-mp-out="electrical">480 VAC 3-Ph · 4.0 A · MCC-3B</dd></div>
        <div><dt>OEM Manual Reference</dt><dd data-mp-out="manual">520-UM001O-EN-E (Sep 2025)</dd></div>
        <div><dt>Critical Spares</dt><dd data-mp-out="spares">25B-D4P0N104 drive · 2x 6205-2RS bearings</dd></div>
      </dl>
      <div class="tk-passport-qr">
        <img data-mp-qr-img src="${escapeHtml(defaultQrSrc)}" alt="Machine Passport QR code" width="144" height="144">
        <span>Scan for verified fault lookup</span>
      </div>
    </div>
    <p style="margin:14px 0 0;padding-top:10px;border-top:1px solid #cbd5e1;font-size:11px;color:#475569">Verify all ratings against the machine nameplate and OEM manual. Follow site OSHA 1910.147 LOTO and NFPA 70E procedures.</p>
  </section>
</div>`;

  return renderToolkitPageShell({
    path: "/toolkit/machine-passport",
    title: "Machine Passport QR Asset Card · FactoryLM",
    description:
      "Generate a free printable QR Machine Passport card for control cabinets: asset tag, voltage/FLA, OEM manual reference, critical spares, and scannable QR.",
    eyebrow: "FactoryLM Free Toolkit · Asset #10 · Free QR Cabinet Card",
    h1: "Machine Passport QR Generator",
    lede: "Create a clean, print-ready equipment passport card with a live scannable QR code for any control cabinet door—zero account required.",
    breadcrumbName: "Machine Passport",
    sourceTool: "toolkit-machine-passport",
    bodyClass: "tk-page-machine-passport",
    bodyHtml,
    faqs,
  });
}

export function renderToolkitRoute(pathname: string): string | null {
  switch (pathname) {
    case "/toolkit":
      return renderToolkitHubHtml();
    case "/toolkit/flowchart":
      return renderFlowchartPageHtml();
    case "/toolkit/pocket-reference":
      return renderPocketReferenceHtml();
    case "/toolkit/fault-lookup":
      return renderFaultLookupPageHtml();
    case "/toolkit/manuals":
      return renderManualFinderPageHtml();
    case "/toolkit/calculators":
      return renderCalculatorsPageHtml();
    case "/toolkit/references":
      return renderDisciplineReferencesHtml();
    case "/toolkit/nameplate-reader":
      return renderNameplateReaderHtml();
    case "/toolkit/cross-reference":
      return renderCrossReferencePageHtml();
    case "/toolkit/templates":
      return renderTemplatesPageHtml();
    case "/toolkit/machine-passport":
      return renderMachinePassportHtml();
    default:
      return null;
  }
}
