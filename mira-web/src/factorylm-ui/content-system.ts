/**
 * Reusable, source-grounded SEO/GEO content publishing system for FactoryLM.com.
 *
 * Design principles:
 *  - Every published equipment page MUST declare a verified OEM source with exact
 *    equipment model, document title, publication number, revision/edition,
 *    page range, and verification date. Zero invented specifications or codes.
 *  - Every FAQ rendered in `FAQPage` JSON-LD is generated from the exact same
 *    array rendered in visible HTML (1:1 visible/schema parity by construction).
 *  - Reuses the existing `factorylm-next-assets` design tokens, typography,
 *    header, footer, and PostHog `[data-cta]` instrumentation.
 *  - Distinguishes currently demonstrated MIRA capabilities from planned /
 *    separately-scoped capabilities.
 */

import { classifyFaultEntry, getGuideQuarantineInfo, isGuideQuarantined } from "./fault-verification.js";

export const SITE_ORIGIN = "https://factorylm.com";
export const OG_IMAGE_URL = `${SITE_ORIGIN}/factorylm-next-assets/assets/og-image.jpg`;
export const OG_IMAGE_ALT =
  "A maintenance technician with a tablet beside a conveyor drive on a factory floor (AI-generated illustration)";

export interface OemSourceCitation {
  readonly title: string;
  readonly publicationNumber: string;
  readonly revision: string;
  readonly publishedDate: string;
  readonly section: string;
  readonly pages: string;
  readonly officialUrl?: string;
  readonly verifiedDate: string;
  readonly scopeNote: string;
}

export interface FaultEntry {
  readonly code: string;
  readonly name: string;
  readonly faultType: string;
  readonly pageRef: string;
  readonly manualUrl?: string;
  readonly summary: string;
  readonly oemChecks: readonly string[];
}

export interface ClearingProcedure {
  readonly heading: string;
  readonly pageRef?: string;
  readonly safetyNote: string;
  readonly steps: readonly string[];
}

export interface GuideFaq {
  readonly question: string;
  readonly answer: string;
}

export interface EquipmentGuide {
  readonly kind?: "fault";
  readonly slug: string;
  /** Canonical path starting with "/", e.g. "/powerflex-755-fault-codes". */
  readonly path: string;
  /** Alias paths that 302-redirect to `path` (e.g. "/equipment/powerflex-755"). */
  readonly aliases: readonly string[];
  readonly manufacturer: string;
  readonly exactModel: string;
  readonly series: string;
  readonly equipmentCategory: string;
  /** Page <title> — enforced <= 60 characters for Google SERP display. */
  readonly title: string;
  /** Meta description — enforced 120..160 characters. */
  readonly metaDescription: string;
  readonly eyebrow: string;
  readonly h1: string;
  readonly lede: string;
  /** ISO date YYYY-MM-DD of last substantive editorial/source verification. */
  readonly updated: string;
  readonly source: OemSourceCitation;
  readonly secondarySource?: OemSourceCitation;
  readonly faults: readonly FaultEntry[];
  readonly clearing: ClearingProcedure;
  readonly cautionNote?: string;
  readonly faqs: readonly GuideFaq[];
  readonly relatedLinks: readonly { readonly href: string; readonly title: string; readonly subtitle: string }[];
}

export interface EquipmentCatalogCard {
  readonly title?: string;
  readonly path: string;
  readonly manufacturer: string;
  readonly exactModel: string;
  readonly summary: string;
  readonly publicationNumber: string;
  readonly revision: string;
  readonly pages: string;
  readonly codeCountLabel: string;
}

export interface KnowledgePillar {
  readonly id: string;
  readonly title: string;
  readonly categoryLabel: string;
  readonly status: "demonstrated" | "partial_or_scoped";
  readonly summary: string;
  readonly whatMiraDoesToday: string;
  readonly scopeNote: string;
  readonly links: readonly { readonly label: string; readonly href: string }[];
}

export const ORGANIZATION_SCHEMA = {
  "@type": "Organization",
  "@id": `${SITE_ORIGIN}/#organization`,
  name: "FactoryLM",
  legalName: "Michael J. Harper, doing business as FactoryLM",
  url: `${SITE_ORIGIN}/`,
  logo: `${SITE_ORIGIN}/factorylm-next-assets/favicon.svg`,
  email: "mike@factorylm.com",
  founder: {
    "@type": "Person",
    name: "Mike Harper",
    jobTitle: "Founder & CEO",
  },
  sameAs: [
    "https://www.linkedin.com/company/factorylm",
    "https://github.com/Mikecranesync",
    "https://www.youtube.com/@FactoryLM_AI",
  ],
} as const;

export const WEBSITE_SCHEMA = {
  "@type": "WebSite",
  "@id": `${SITE_ORIGIN}/#website`,
  name: "FactoryLM",
  url: `${SITE_ORIGIN}/`,
  publisher: { "@id": `${SITE_ORIGIN}/#organization` },
} as const;

export const SOFTWARE_APPLICATION_SCHEMA = {
  "@type": "SoftwareApplication",
  "@id": `${SITE_ORIGIN}/mira#software`,
  name: "MIRA by FactoryLM",
  alternateName: ["MIRA", "Maintenance Intelligence Resource Agent"],
  applicationCategory: "BusinessApplication",
  operatingSystem: "Web",
  url: `${SITE_ORIGIN}/mira`,
  publisher: { "@id": `${SITE_ORIGIN}/#organization` },
  description:
    "A general industrial maintenance AI assistant that becomes increasingly equipment-specific as verified OEM documentation, equipment identity, and maintenance history accumulate, citing source pages so technicians can verify answers.",
  offers: {
    "@type": "Offer",
    price: "0",
    priceCurrency: "USD",
    url: `${SITE_ORIGIN}/free-technicians`,
    description: "Free for individual technicians, with no trial deadline or credit card.",
  },
} as const;

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
}

export function faultAnchorId(code: string): string {
  const slug = code
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `fault-${slug || "code"}`;
}

/** Escape `<` inside inline JSON-LD `<script>` tags so `</script>` can never break out. */
export function serializeJsonLd(payload: unknown): string {
  return JSON.stringify(payload).replaceAll("<", "\\u003c");
}

/** Strict source-grounding & SEO metadata validator. Returns an array of error strings (empty = valid). */
export function validateEquipmentGuide(guide: EquipmentGuide): string[] {
  const errors: string[] = [];
  if (!/^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(guide.path)) {
    errors.push(`${guide.slug}: canonical path must match /^\\/[a-z0-9-]+(?:\\/[a-z0-9-]+)*$/`);
  }
  if (guide.title.length > 60) {
    errors.push(`${guide.slug}: title length ${guide.title.length} exceeds 60 chars`);
  }
  if (guide.metaDescription.length < 120 || guide.metaDescription.length > 160) {
    errors.push(`${guide.slug}: metaDescription length ${guide.metaDescription.length} outside 120..160`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(guide.updated)) {
    errors.push(`${guide.slug}: updated date must be ISO YYYY-MM-DD`);
  }
  if (!guide.manufacturer.trim() || !guide.exactModel.trim()) {
    errors.push(`${guide.slug}: manufacturer and exactModel are required`);
  }
  if (!guide.source.publicationNumber.trim() || !guide.source.revision.trim() || !guide.source.pages.trim()) {
    errors.push(`${guide.slug}: OEM source must specify publicationNumber, revision, and pages`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(guide.source.verifiedDate)) {
    errors.push(`${guide.slug}: source.verifiedDate must be ISO YYYY-MM-DD`);
  }
  if (guide.faults.length === 0) {
    errors.push(`${guide.slug}: must include at least one verified fault entry`);
  }
  if (guide.kind === "fault" && !guide.source.officialUrl?.startsWith("https://")) {
    errors.push(`${guide.slug}: fault guide must link to an HTTPS OEM manual`);
  }
  const seenCodes = new Set<string>();
  for (const f of guide.faults) {
    if (!f.code.trim() || !f.name.trim() || !f.pageRef.trim()) {
      errors.push(`${guide.slug}: fault entry missing code, name, or pageRef`);
    }
    if (seenCodes.has(f.code)) {
      errors.push(`${guide.slug}: duplicate fault code ${f.code}`);
    }
    seenCodes.add(f.code);
    if (f.oemChecks.length === 0) {
      errors.push(`${guide.slug}: fault ${f.code} must list at least one verified OEM check`);
    }
  }
  if (guide.clearing.steps.length === 0) {
    errors.push(`${guide.slug}: clearing procedure must include steps`);
  }
  const clearingPageRef = guide.clearing.pageRef?.trim() ?? "";
  if (guide.kind === "fault") {
    if (clearingPageRef) {
      errors.push(`${guide.slug}: fault guide hand-off steps must not attach an OEM pageRef`);
    }
  } else if (!clearingPageRef) {
    errors.push(`${guide.slug}: clearing procedure must cite pageRef`);
  }
  if (guide.faqs.length < 3) {
    errors.push(`${guide.slug}: must include at least 3 structured FAQs`);
  }
  for (const faq of guide.faqs) {
    if (!faq.question.trim() || !faq.answer.trim()) {
      errors.push(`${guide.slug}: FAQ question and answer must be non-empty`);
    }
  }
  return errors;
}

export function buildEquipmentGuideJsonLd(guide: EquipmentGuide): Record<string, unknown> {
  const url = `${SITE_ORIGIN}${guide.path}`;
  if (isGuideQuarantined(guide.slug)) {
    return {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "WebPage",
          "@id": `${url}#webpage`,
          name: guide.title,
          url,
          publisher: { "@id": `${SITE_ORIGIN}/#organization` },
        },
        ORGANIZATION_SCHEMA,
        WEBSITE_SCHEMA,
      ],
    };
  }
  const citation = `${guide.source.title}, ${guide.manufacturer} publication ${guide.source.publicationNumber} (${guide.source.revision}, ${guide.source.publishedDate}), ${guide.source.pages}`;
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "TechArticle",
        "@id": `${url}#article`,
        headline: guide.title,
        description: guide.metaDescription,
        url,
        datePublished: guide.updated,
        dateModified: guide.updated,
        author: { "@id": `${SITE_ORIGIN}/#organization` },
        publisher: { "@id": `${SITE_ORIGIN}/#organization` },
        image: OG_IMAGE_URL,
        about: {
          "@type": "Thing",
          name: `${guide.manufacturer} ${guide.exactModel}`,
          description: `${guide.equipmentCategory} (${guide.series})`,
        },
        citation,
      },
      {
        "@type": "FAQPage",
        "@id": `${url}#faq`,
        mainEntity: guide.faqs.map((faq) => ({
          "@type": "Question",
          name: faq.question,
          acceptedAnswer: {
            "@type": "Answer",
            text: faq.answer,
          },
        })),
      },
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "FactoryLM", item: `${SITE_ORIGIN}/` },
          { "@type": "ListItem", position: 2, name: "Equipment guides", item: `${SITE_ORIGIN}/equipment` },
          { "@type": "ListItem", position: 3, name: guide.kind === "fault" ? guide.h1 : `${guide.exactModel} fault codes`, item: url },
        ],
      },
      ORGANIZATION_SCHEMA,
      WEBSITE_SCHEMA,
      SOFTWARE_APPLICATION_SCHEMA,
    ],
  };
}

export function renderSharedHeader(): string {
  return `<a class="skip" href="#main">Skip to content</a>
<header class="nav">
  <div class="wrap nav-inner">
    <a class="logo" href="/" aria-label="FactoryLM home"><svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true"><rect width="28" height="28" rx="7" fill="#FF6B1A"/><path d="M7 20V8h3.2l3.8 6 3.8-6H21v12h-3v-7.2l-4 6.2-4-6.2V20z" fill="#0B1220"/></svg><span>FactoryLM</span></a>
    <nav class="nav-links" aria-label="Primary">
      <a href="/toolkit">Free Toolkit</a>
      <a href="/equipment">Equipment Library</a>
      <a href="/swap">Drive Swap</a>
      <a href="/mira">MIRA</a>
      <a href="/about">About</a>
    </nav>
    <div class="nav-cta">
      <a class="link-quiet" href="https://app.factorylm.com/login/">Sign in</a>
      <a class="btn btn-primary btn-sm" href="https://app.factorylm.com/signup/">Start free</a>
      <button class="burger" type="button" data-burger aria-controls="drawer" aria-expanded="false" aria-label="Open menu"><span></span><span></span><span></span></button>
    </div>
  </div>
  <div class="drawer" id="drawer" hidden>
    <a href="/toolkit">Free Toolkit</a>
    <a href="/equipment">Equipment Library</a>
    <a href="/toolkit/fault-lookup">Fault Lookup</a>
    <a href="/toolkit/flowchart">Troubleshooting Flowchart</a>
    <a href="/swap">Drive Swap</a>
    <a href="/parameters">Parameter Catalog</a>
    <a href="/mira">MIRA</a>
    <a href="/about">About</a>
    <a href="/blog">Blog</a>
    <a href="/security">Security</a>
    <div class="drawer-ctas">
      <a class="btn btn-primary" href="https://app.factorylm.com/signup/">Start free</a>
      <a class="btn btn-ghost" href="/demo">Request a demo</a>
      <a class="btn btn-ghost" href="https://app.factorylm.com/login/">Sign in</a>
    </div>
  </div>
</header>`;
}

export function renderSharedFooter(): string {
  return `<footer class="footer">
  <div class="wrap foot-grid">
    <div class="foot-brand">
      <a class="logo" href="/"><svg width="24" height="24" viewBox="0 0 28 28" aria-hidden="true"><rect width="28" height="28" rx="7" fill="#FF6B1A"/><path d="M7 20V8h3.2l3.8 6 3.8-6H21v12h-3v-7.2l-4 6.2-4-6.2V20z" fill="#0B1220"/></svg><span>FactoryLM</span></a>
      <p>MIRA is a general industrial maintenance AI assistant that grows more equipment-specific as your verified manuals, equipment identity, and maintenance history accumulate.</p>
      <p class="safety">Informational aid for qualified personnel only. Verify against the exact OEM manual, follow site OSHA 1910.147 LOTO &amp; NFPA 70E procedures, and verify zero energy (Live-Dead-Live, VFD DC-bus bleed, bled air/hydraulic pressure, blocked loads). FactoryLM is not affiliated with or endorsed by any OEM.</p>
    </div>
    <div><h4>Free Toolkit</h4><a href="/toolkit">All 10 Free Tools</a><a href="/toolkit/flowchart">Troubleshooting Flowchart</a><a href="/toolkit/fault-lookup">Fault-Code Lookup</a><a href="/toolkit/manuals">OEM Manual Finder</a><a href="/toolkit/calculators">Engineering Calculators</a><a href="/swap">Drive Swap Cross-Ref</a><a href="/toolkit/machine-passport">Machine Passport QR</a></div>
    <div><h4>Platform</h4><a href="/mira">MIRA</a><a href="/equipment">Equipment Library</a><a href="/parameters">Parameter Catalog</a><a href="https://app.factorylm.com/signup/">Start free</a><a href="/blog">Blog</a><a href="/demo">Plant walkthrough</a><a href="/about">About</a><a href="/status">Status</a></div>
    <div><h4>Trust</h4><a href="/security">Security</a><a href="/trust">Trust center</a><a href="/limitations">Limitations &amp; safety</a></div>
    <div><h4>Legal</h4><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="/free-technicians">Free access policy</a></div>
  </div>
  <div class="wrap foot-bottom"><span>© 2026 FactoryLM · Florida, USA</span><span>Free for technicians.</span></div>
</footer>`;
}

export function renderHead(opts: {
  readonly title: string;
  readonly description: string;
  readonly canonicalPath: string;
  readonly jsonLd: Record<string, unknown>;
  readonly ogType?: "website" | "article";
  readonly extraStyles?: string;
  readonly noindex?: boolean;
}): string {
  const urlEsc = escapeHtml(`${SITE_ORIGIN}${opts.canonicalPath}`);
  const titleEsc = escapeHtml(opts.title);
  const descEsc = escapeHtml(opts.description);
  const ogType = opts.ogType ?? "article";
  const robots = opts.noindex ? "noindex, follow" : "index, follow";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="${robots}">
<title>${titleEsc}</title>
<meta name="description" content="${descEsc}">
<link rel="icon" href="/factorylm-next-assets/favicon.svg" type="image/svg+xml">
<meta name="theme-color" content="#0B1220">
<link rel="stylesheet" href="/factorylm-next-assets/assets/mira-workspace-tokens.css">
<link rel="stylesheet" href="/factorylm-next-assets/styles.css">
<link rel="stylesheet" href="/factorylm-next-assets/next.css">
<link rel="canonical" href="${urlEsc}">
<meta property="og:type" content="${ogType}">
<meta property="og:title" content="${titleEsc}">
<meta property="og:description" content="${descEsc}">
<meta property="og:url" content="${urlEsc}">
<meta property="og:image" content="${OG_IMAGE_URL}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${escapeHtml(OG_IMAGE_ALT)}">
<meta property="og:site_name" content="FactoryLM">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${titleEsc}">
<meta name="twitter:description" content="${descEsc}">
<meta name="twitter:image" content="${OG_IMAGE_URL}">
<script type="application/ld+json">${serializeJsonLd(opts.jsonLd)}</script>${opts.extraStyles ? `\n<style>${opts.extraStyles}</style>` : ""}
</head>`;
}

export const GUIDE_EXTRA_CSS = `
.oem-source-card{border:1px solid var(--border-hi,rgba(255,255,255,.16));border-left:4px solid var(--accent,#FF6B1A);border-radius:10px;padding:16px 18px;margin:0 0 24px;background:var(--surface,#131A2B)}
.oem-source-card dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px 18px;margin:10px 0 0}
.oem-source-card dt{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted,#94A3B8)}
.oem-source-card dd{margin:2px 0 0;font-size:14px;font-weight:600}
.oem-checks{margin:6px 0 0;padding-left:18px;font-size:14px}
.oem-checks li{margin:2px 0}
.guide-cta-strip{margin:28px 0;padding:22px 24px;border:1px solid var(--border-hi,rgba(255,255,255,.16));border-radius:14px;background:var(--surface,#131A2B);display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:16px}
.guide-cta-strip p{margin:4px 0 0;color:var(--muted,#94A3B8);max-width:44ch}
.pillar-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:18px;margin:24px 0}
.pillar-card{padding:22px;border:1px solid var(--border,rgba(255,255,255,.12));border-radius:14px;background:var(--surface,#131A2B);display:flex;flex-direction:column;gap:10px}
.pillar-badge{display:inline-flex;align-self:flex-start;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;background:rgba(47,191,113,.15);color:#6ee7b7}
.pillar-badge--scoped{background:rgba(240,160,0,.15);color:#fcd34d}
.pillar-links{display:flex;flex-wrap:wrap;gap:10px;margin-top:auto;padding-top:6px}
.pillar-links a{font-size:14px;font-weight:600;text-decoration:underline;text-underline-offset:3px}
tr[id^="fault-"]{scroll-margin-top:96px}
tr[id^="fault-"]:target{background:rgba(255,107,26,.16);outline:2px solid var(--accent,#FF6B1A);outline-offset:-2px}
`;

export function renderEquipmentGuideHtml(guide: EquipmentGuide, opts: { readonly includePricing?: boolean } = {}): string {
  const isFaultGuide = guide.kind === "fault";
  const clearLabel = isFaultGuide ? "Before a reset" : "Clearing a fault";
  const clearingRef = isFaultGuide ? "" : (guide.clearing.pageRef?.trim() ?? "");
  const clearingHeading = clearingRef
    ? `${escapeHtml(guide.clearing.heading)} (${escapeHtml(clearingRef)})`
    : escapeHtml(guide.clearing.heading);
  const jsonLd = buildEquipmentGuideJsonLd(guide);
  const quarantine = getGuideQuarantineInfo(guide.slug);
  const displayFaults = quarantine
    ? guide.faults
    : guide.faults.filter((f) => Boolean(classifyFaultEntry(guide, f).verificationTier));
  const excludedCount = quarantine ? 0 : guide.faults.length - displayFaults.length;
  const rows = displayFaults
    .map((f) => {
      const checks = f.oemChecks.map((c) => `<li>${escapeHtml(c)}</li>`).join("");
      const page = f.manualUrl?.startsWith("https://")
        ? `<a href="${escapeHtml(f.manualUrl)}">${escapeHtml(f.pageRef)}</a>`
        : escapeHtml(f.pageRef);
      const rowId = faultAnchorId(f.code);
      return `<tr id="${escapeHtml(rowId)}"><td><strong>${escapeHtml(f.code)}</strong></td><td>${escapeHtml(f.name)}</td><td>${escapeHtml(f.faultType)}</td><td>${escapeHtml(f.summary)}<ul class="oem-checks">${checks}</ul></td><td>${page}</td></tr>`;
    })
    .join("\n");

  const secondarySourceHtml = guide.secondarySource
    ? `<p style="margin-top:10px;font-size:14px"><strong>Cross-referenced OEM source:</strong> ${escapeHtml(guide.secondarySource.title)}, publication ${escapeHtml(guide.secondarySource.publicationNumber)} (${escapeHtml(guide.secondarySource.revision)}, ${escapeHtml(guide.secondarySource.publishedDate)}), ${escapeHtml(guide.secondarySource.pages)}. ${escapeHtml(guide.secondarySource.scopeNote)}</p>`
    : "";

  const sourceLink = guide.source.officialUrl?.startsWith("https://")
    ? `<p><a href="${escapeHtml(guide.source.officialUrl)}">Open OEM manual</a></p>`
    : "";
  const guideCtas = isFaultGuide
    ? `${opts.includePricing ? '<a class="btn btn-ghost" href="/pricing" data-cta="view_pricing">View MIRA pricing</a>' : ""}<a class="btn btn-ghost" href="/demo?intent=connected-pilot" data-cta="request_connected_pilot">Request a pilot</a>`
    : '<a class="btn btn-ghost" href="/demo">Request a demo</a>';
  const clearingItems = guide.clearing.steps.map((step) => `<li>${escapeHtml(step)}</li>`).join("\n");
  const faqItems = guide.faqs
    .map((faq) => `<h3>${escapeHtml(faq.question)}</h3>\n<p>${escapeHtml(faq.answer)}</p>`)
    .join("\n");
  const relatedItems = guide.relatedLinks
    .map((r) => `<a href="${escapeHtml(r.href)}"><b>${escapeHtml(r.title)}</b><span>${escapeHtml(r.subtitle)}</span></a>`)
    .join("");

  const quarantineBanner = quarantine
    ? `<div class="safety-card" data-quarantine-banner style="border-left-color:#ef4444;background:rgba(239,68,68,.12);margin-bottom:20px"><p><strong>VERIFICATION HOLD (Quarantined Legacy Index):</strong> ${escapeHtml(quarantine.summary)}${
        quarantine.replacementPath
          ? ` <a href="${escapeHtml(quarantine.replacementPath)}">${escapeHtml(quarantine.replacementLabel ?? "Open verified guide")}</a>.`
          : ""
      }</p></div>`
    : "";
  const sourceCardHeading = quarantine ? "Quarantined legacy source metadata (unverified)" : "Verified OEM source reference";
  const faultListHeading = quarantine ? "Quarantined legacy entries (held for verification)" : "Verified fault codes";
  const filteredNote =
    excludedCount > 0
      ? `<p class="fine" style="margin:6px 0 10px">Showing ${displayFaults.length} verified fault codes only (${excludedCount} non-fault parameter/spec or incomplete extractor rows excluded; browse parameters in the <a href="/parameters">Parameter Catalog</a>).</p>`
      : "";
  const footerSummaryText = quarantine
    ? "This legacy page is held under verification quarantine and is NOT a verified OEM fault reference. Verify all fault codes directly in the manufacturer's official manual for your exact catalog number."
    : "This reference summarizes verified OEM fault entries and cites the manual pages where they appear. It is not a site repair procedure. Always verify against the exact revision of your equipment's manual and follow site lockout/tagout and arc flash procedures.";

  return `${renderHead({
    title: guide.title,
    description: guide.metaDescription,
    canonicalPath: guide.path,
    jsonLd,
    extraStyles: GUIDE_EXTRA_CSS,
    noindex: Boolean(quarantine),
  })}
<body>
${renderSharedHeader()}
<main id="main">
<section class="page-hero"><div class="wrap"><p class="eyebrow">${escapeHtml(guide.eyebrow)}</p><h1>${escapeHtml(guide.h1)}</h1><p class="lede">${escapeHtml(guide.lede)}</p></div></section>
<section class="doc"><div class="wrap doc-grid"><nav class="toc" aria-label="On this page"><a href="#source">OEM source</a><a href="#list">Fault code list</a><a href="#clear">${clearLabel}</a><a href="#faq">Questions</a><a href="#safety">Safety</a></nav><div>
${quarantineBanner}<div class="oem-source-card" id="source">
  <strong>${sourceCardHeading}</strong>
  <dl>
    <div><dt>Equipment model</dt><dd>${escapeHtml(guide.manufacturer)} ${escapeHtml(guide.exactModel)}</dd></div>
    <div><dt>Document</dt><dd>${escapeHtml(guide.source.title)}</dd></div>
    <div><dt>Publication / revision</dt><dd>${escapeHtml(guide.source.publicationNumber)} · ${escapeHtml(guide.source.revision)} (${escapeHtml(guide.source.publishedDate)})</dd></div>
    <div><dt>Verified pages</dt><dd>${escapeHtml(guide.source.section)} · ${escapeHtml(guide.source.pages)} (checked ${escapeHtml(guide.source.verifiedDate)})</dd></div>
  </dl>
  <p style="margin-top:10px;font-size:14px">${escapeHtml(guide.source.scopeNote)}</p>${sourceLink}${secondarySourceHtml}
</div>
${isFaultGuide ? `<div class="safety-card"><p>${escapeHtml(guide.clearing.safetyNote)}</p></div>` : ""}
<h2 id="list">${faultListHeading}</h2>
${filteredNote}<div class="table-wrap"><table>
<thead><tr><th>Code</th><th>Fault</th><th>Type / Class</th><th>OEM description &amp; checks</th><th>Manual page</th></tr></thead>
<tbody>
${rows}
</tbody></table></div>
${guide.cautionNote ? `<div class="safety-card"><p>${escapeHtml(guide.cautionNote)}</p></div>` : ""}
<h2 id="clear">${clearingHeading}</h2>
${isFaultGuide ? '<p class="fine">FactoryLM hand-off checklist — follow site procedures and the OEM manual cited above before resetting.</p>' : `<div class="safety-card"><p>${escapeHtml(guide.clearing.safetyNote)}</p></div>`}
<ol>
${clearingItems}
</ol>
<div class="guide-cta-strip">
  <div>
    <strong>Troubleshoot your ${escapeHtml(guide.exactModel)} with MIRA</strong>
    <p>Start with general industrial maintenance help, then attach your exact ${escapeHtml(guide.exactModel)} manual, prints, and shift history so MIRA cites your manual's page.</p>
  </div>
  <div class="cta-row"><a class="btn btn-primary" href="https://app.factorylm.com/signup/">Start free</a>${guideCtas}</div>
</div>
<h2 id="faq">Questions</h2>
${faqItems}
<h2 id="safety">Safety</h2>
<div class="safety-card"><p>Disconnect power per the equipment manual and lock out per site procedure. Verify zero energy before opening covers or touching power wiring.</p></div>
<p style="margin-top:16px">${footerSummaryText}</p>
<div class="related">${relatedItems}</div>
</div></div></section>
</main>
${renderSharedFooter()}
<script src="/factorylm-next-assets/site.js?v=b218ca6f9825" defer></script>
<script src="/factorylm-next-assets/toolkit.js" defer></script>
</body>
</html>`;
}

export function renderKnowledgeHubHtml(opts: {
  readonly updated: string;
  readonly equipmentCards: readonly EquipmentCatalogCard[];
  readonly pillars: readonly KnowledgePillar[];
  readonly faqs: readonly GuideFaq[];
}): string {
  const title = "Industrial Equipment Manuals & Fault Guides · FactoryLM";
  const description =
    "Source-grounded VFD fault code guides for PowerFlex 525/755, DuraPulse GS10, SINAMICS G120, ABB ACS580 and Yaskawa GA500, plus PLC and maintenance workflows.";
  const url = `${SITE_ORIGIN}/equipment`;
  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "CollectionPage",
        "@id": `${url}#page`,
        name: title,
        description,
        url,
        dateModified: opts.updated,
        isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
        mainEntity: {
          "@type": "ItemList",
          itemListElement: opts.equipmentCards.map((c, idx) => ({
            "@type": "ListItem",
            position: idx + 1,
            name: c.title ?? `${c.manufacturer} ${c.exactModel} Fault Codes`,
            url: `${SITE_ORIGIN}${c.path}`,
          })),
        },
      },
      {
        "@type": "FAQPage",
        "@id": `${url}#faq`,
        mainEntity: opts.faqs.map((faq) => ({
          "@type": "Question",
          name: faq.question,
          acceptedAnswer: { "@type": "Answer", text: faq.answer },
        })),
      },
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "FactoryLM", item: `${SITE_ORIGIN}/` },
          { "@type": "ListItem", position: 2, name: "Equipment guides", item: url },
        ],
      },
      ORGANIZATION_SCHEMA,
      WEBSITE_SCHEMA,
      SOFTWARE_APPLICATION_SCHEMA,
    ],
  };

  const equipmentCardsHtml = opts.equipmentCards
    .map(
      (c) => `<article class="pillar-card">
  <span class="pillar-badge">${escapeHtml(c.manufacturer)}</span>
  <h3><a href="${escapeHtml(c.path)}">${escapeHtml(c.title ?? `${c.exactModel} Fault Codes`)}</a></h3>
  <p>${escapeHtml(c.summary)}</p>
  <p style="font-size:13px;color:var(--muted,#94A3B8)"><strong>OEM source:</strong> ${escapeHtml(c.publicationNumber)} (${escapeHtml(c.revision)}), ${escapeHtml(c.pages)} · ${escapeHtml(c.codeCountLabel)}</p>
  <div class="pillar-links"><a href="${escapeHtml(c.path)}">${c.title ? "Open troubleshooting guide" : "Open verified fault table"}</a></div>
</article>`,
    )
    .join("\n");

  const pillarsHtml = opts.pillars
    .map((p) => {
      const badgeClass = p.status === "demonstrated" ? "pillar-badge" : "pillar-badge pillar-badge--scoped";
      const badgeLabel = p.status === "demonstrated" ? "Demonstrated today" : "Scoped / evolving";
      const links = p.links.map((l) => `<a href="${escapeHtml(l.href)}">${escapeHtml(l.label)}</a>`).join("");
      return `<article class="pillar-card" id="${escapeHtml(p.id)}">
  <span class="${badgeClass}">${badgeLabel} · ${escapeHtml(p.categoryLabel)}</span>
  <h3>${escapeHtml(p.title)}</h3>
  <p>${escapeHtml(p.summary)}</p>
  <p style="font-size:14px"><strong>Today in MIRA:</strong> ${escapeHtml(p.whatMiraDoesToday)}</p>
  <p style="font-size:13px;color:var(--muted,#94A3B8)">${escapeHtml(p.scopeNote)}</p>
  <div class="pillar-links">${links}</div>
</article>`;
    })
    .join("\n");

  const faqHtml = opts.faqs
    .map((f) => `<h3>${escapeHtml(f.question)}</h3>\n<p>${escapeHtml(f.answer)}</p>`)
    .join("\n");

  return `${renderHead({
    title,
    description,
    canonicalPath: "/equipment",
    ogType: "website",
    jsonLd,
    extraStyles: GUIDE_EXTRA_CSS,
  })}
<body>
${renderSharedHeader()}
<main id="main">
<section class="page-hero"><div class="wrap"><p class="eyebrow">OEM-verified maintenance reference · Updated ${escapeHtml(opts.updated)}</p><h1>Industrial equipment &amp; fault code guides</h1><p class="lede">Every fault code table below cites the exact OEM publication, revision, and page number. MIRA starts as a general industrial maintenance AI assistant and becomes equipment-specific as you add verified manuals, equipment identity, and shift history.</p><div class="cta-row"><a class="btn btn-primary" href="https://app.factorylm.com/signup/">Start free in MIRA</a><a class="btn btn-ghost" href="/demo">Request a plant demo</a></div></div></section>
<section class="doc"><div class="wrap">
<h2 id="drives">OEM equipment fault-code guides</h2>
<p>Each guide below was audited against primary manufacturer documentation with exact document revisions and page citations. No specifications or fault meanings are invented.</p>
<div class="pillar-grid">
${equipmentCardsHtml}
</div>
<h2 id="pillars" style="margin-top:40px">Maintenance knowledge areas &amp; MIRA capabilities</h2>
<p>MIRA is not just a PDF viewer. It is a general industrial maintenance AI assistant that gets progressively more specific to your plant as verified manuals, nameplate identity, and maintenance history accumulate. Each area below clearly states what is demonstrated today versus what requires a scoped plant rollout.</p>
<div class="pillar-grid">
${pillarsHtml}
</div>
<div class="guide-cta-strip">
  <div>
    <strong>Bring one machine and one real question</strong>
    <p>Individual technicians get a free MIRA workspace with no credit card. Plant teams can book a 30-minute technical walkthrough with the FactoryLM engineering team using your own manuals or electrical prints.</p>
  </div>
  <div class="cta-row"><a class="btn btn-primary" href="https://app.factorylm.com/signup/">Create free account</a><a class="btn btn-ghost" href="/demo">Book 30-min demo</a></div>
</div>
<h2 id="faq">Frequently asked questions</h2>
${faqHtml}
</div></section>
</main>
${renderSharedFooter()}
<script src="/factorylm-next-assets/site.js?v=b218ca6f9825" defer></script>
</body>
</html>`;
}
