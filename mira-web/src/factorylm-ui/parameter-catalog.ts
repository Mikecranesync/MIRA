/**
 * Clean-room Universal Parameter Lookup catalog & SSR HTML renderer for FactoryLM.com.
 *
 * Serves /parameters (directory across all indexed drives/PLCs/soft starters) and
 * /parameters/{slug} (full SSR parameter reference with instant client-side filter,
 * Range/Default/OEM Page citations, plain-English factual explanations, and live
 * cross-vendor Rosetta Stone equivalent links).
 */
import { readFileSync } from "node:fs";
import {
  driveActions,
  GUIDE_EXTRA_CSS,
  OG_IMAGE_URL,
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

export interface ParameterEquivalent {
  readonly slug: string;
  readonly manufacturer: string;
  readonly exactModel: string;
  readonly code: string;
  readonly pageRef: string;
  readonly href: string;
}

export interface ParameterEntry {
  readonly code: string;
  readonly anchor: string;
  readonly name: string;
  readonly range: string | null;
  readonly defaultValue: string | null;
  readonly units: string | null;
  readonly whatItDoes: string;
  readonly pageRef: string;
  readonly conceptId?: string;
  readonly conceptLabel?: string;
  readonly equivalents?: readonly ParameterEquivalent[];
}

export interface ParameterGuide {
  readonly slug: string;
  readonly path: string;
  readonly faultGuidePath: string | null;
  readonly manufacturer: string;
  readonly exactModel: string;
  readonly series: string;
  readonly equipmentCategory: string;
  readonly pubNumber: string;
  readonly manualTitle: string;
  readonly revision: string;
  readonly pages: string;
  readonly updated: string;
  readonly title: string;
  readonly metaDescription: string;
  readonly scopeNote: string;
  readonly officialUrl?: string;
  readonly parameters: readonly ParameterEntry[];
  readonly faqs: readonly GuideFaq[];
}

export const PACK_PARAMETER_GUIDES: readonly ParameterGuide[] = Object.freeze(
  (JSON.parse(
    readFileSync(new URL("./pack-parameters.generated.json", import.meta.url), "utf8"),
  ) as ParameterGuide[]).map(guide => {
    if (guide.path === "/parameters/powerflex-525") return {
      ...guide,
      title: "PowerFlex 525 Parameter List, Defaults & Manual Pages",
      metaDescription: "Look up Allen-Bradley PowerFlex 525 parameters by number or name. Check ranges and defaults against the cited Rockwell manual pages before making changes.",
    };
    if (guide.path === "/parameters/siemens-sinamics-g120") return {
      ...guide,
      title: "Siemens SINAMICS G120 Parameter Lookup & Defaults",
      metaDescription: "Search Siemens SINAMICS G120 parameters by code or name. Compare ranges and defaults and open the cited manual page to verify the setting for your drive.",
    };
    return guide;
  }),
);

export const PARAMETER_GUIDE_BY_PATH = new Map<string, ParameterGuide>(
  PACK_PARAMETER_GUIDES.map((g) => [g.path, g]),
);

export const PARAMETER_CATALOG_UPDATED =
  PACK_PARAMETER_GUIDES.reduce((latest, g) => (g.updated > latest ? g.updated : latest), "2026-12-11");

const PARAM_EXTRA_CSS = `${GUIDE_EXTRA_CSS}
.tool-tabs { display:flex; flex-wrap:wrap; gap:8px; margin:18px 0 22px; }
.tool-tab { display:inline-block; padding:8px 14px; border-radius:999px; font-size:14px; font-weight:600; text-decoration:none; border:1px solid var(--border,rgba(148,163,184,0.28)); color:var(--text,#E2E8F0); }
.tool-tab.is-active { background:var(--accent,#F59E0B); color:#0F172A; border-color:var(--accent,#F59E0B); }
.filter-bar { display:flex; flex-wrap:wrap; align-items:center; gap:12px; margin:18px 0 16px; }
.filter-input { flex:1 1 280px; padding:11px 14px; border-radius:10px; border:1px solid var(--border,rgba(148,163,184,0.35)); background:var(--surface,#0F172A); color:var(--text,#F8FAFC); font-size:15px; }
.filter-count { font-size:13px; color:var(--muted,#94A3B8); white-space:nowrap; }
.mfg-pills { display:flex; flex-wrap:wrap; gap:8px; margin:12px 0 20px; }
.mfg-pill { padding:6px 12px; border-radius:999px; font-size:13px; font-weight:600; border:1px solid var(--border,rgba(148,163,184,0.3)); background:transparent; color:var(--text,#E2E8F0); cursor:pointer; }
.mfg-pill[aria-pressed="true"] { background:var(--accent,#F59E0B); color:#0F172A; border-color:var(--accent,#F59E0B); }
.equiv-list { display:flex; flex-wrap:wrap; gap:6px; margin-top:6px; }
.equiv-chip { display:inline-block; font-size:12px; padding:2px 8px; border-radius:6px; border:1px solid rgba(56,189,248,0.4); color:var(--link,#38BDF8); text-decoration:none; }
.equiv-chip:hover { text-decoration:underline; }
.is-filtered-out { display:none !important; }
`;

/** Strict SEO, citation & clean-room validator for ParameterGuide entries. */
export function validateParameterGuide(guide: ParameterGuide): string[] {
  const errors: string[] = [];
  if (!/^\/parameters\/[a-z0-9-]+$/.test(guide.path)) {
    errors.push(`${guide.slug}: canonical path must match /^\\/parameters\\/[a-z0-9-]+$/`);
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
  if (!guide.manufacturer.trim() || !guide.exactModel.trim() || !guide.pubNumber.trim()) {
    errors.push(`${guide.slug}: manufacturer, exactModel, and pubNumber are required`);
  }
  if (!guide.scopeNote.includes("not affiliated with or endorsed by")) {
    errors.push(`${guide.slug}: scopeNote must include OEM independence notice`);
  }
  if (guide.parameters.length < 15) {
    errors.push(`${guide.slug}: must include at least 15 verified parameters`);
  }
  const seenCodes = new Set<string>();
  for (const p of guide.parameters) {
    if (!p.code.trim() || !p.name.trim() || !p.pageRef.trim() || !p.whatItDoes.trim()) {
      errors.push(`${guide.slug}: parameter missing code, name, pageRef, or whatItDoes`);
    }
    if ("verbatim_excerpt" in p || "excerpt" in p) {
      errors.push(`${guide.slug}: parameter ${p.code} must not expose verbatim excerpt`);
    }
    const key = p.code.toUpperCase();
    if (seenCodes.has(key)) {
      errors.push(`${guide.slug}: duplicate parameter code ${p.code}`);
    }
    seenCodes.add(key);
  }
  if (guide.faqs.length < 3) {
    errors.push(`${guide.slug}: must include at least 3 structured FAQs`);
  }
  return errors;
}

const PARAMETER_INDEX_FAQS: readonly GuideFaq[] = [
  {
    question: "How do I look up a VFD or PLC parameter on FactoryLM?",
    answer:
      "Select your drive, soft starter, or PLC model below and filter by parameter number (such as P01.12 or P031) or plain-English keyword (such as accel, motor FLA, or fault reset). Every entry lists the cited OEM manual page.",
  },
  {
    question: "Are the parameter ranges and defaults verified against OEM manuals?",
    answer:
      "Yes. Every parameter listed in this index was extracted from public manufacturer documentation with its exact PDF or printed page reference. Confirm your exact model and firmware revision on the equipment nameplate before editing parameters.",
  },
  {
    question: "How do cross-vendor parameter equivalents work?",
    answer:
      "Common commissioning parameters — such as Acceleration Time, Deceleration Time, Motor FLA, Base Frequency, and Fault Reset — link directly to their cited equivalents on other indexed drives so technicians can cross-reference replacements without searching two manuals.",
  },
];

export function renderParameterIndexHtml(guides: readonly ParameterGuide[] = PACK_PARAMETER_GUIDES): string {
  const totalParams = guides.reduce((sum, g) => sum + g.parameters.length, 0);
  const manufacturers = [...new Set(guides.map((g) => g.manufacturer))].sort();
  const title = "VFD & PLC Parameter Lookup Directory · FactoryLM";
  const description = `Search ${totalParams} page-cited parameters across ${guides.length} industrial drives, PLCs, and soft starters with ranges, defaults, and cross-vendor links. FactoryLM.`;
  const url = `${SITE_ORIGIN}/parameters`;

  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "CollectionPage",
        "@id": `${url}#page`,
        name: title,
        description,
        url,
        dateModified: PARAMETER_CATALOG_UPDATED,
        isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
        mainEntity: {
          "@type": "ItemList",
          itemListElement: guides.map((g, idx) => ({
            "@type": "ListItem",
            position: idx + 1,
            name: `${g.manufacturer} ${g.exactModel} Parameters`,
            url: `${SITE_ORIGIN}${g.path}`,
          })),
        },
      },
      {
        "@type": "FAQPage",
        "@id": `${url}#faq`,
        mainEntity: PARAMETER_INDEX_FAQS.map((faq) => ({
          "@type": "Question",
          name: faq.question,
          acceptedAnswer: { "@type": "Answer", text: faq.answer },
        })),
      },
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "FactoryLM", item: `${SITE_ORIGIN}/` },
          { "@type": "ListItem", position: 2, name: "Equipment guides", item: `${SITE_ORIGIN}/equipment` },
          { "@type": "ListItem", position: 3, name: "Parameter lookup", item: url },
        ],
      },
      ORGANIZATION_SCHEMA,
      WEBSITE_SCHEMA,
      SOFTWARE_APPLICATION_SCHEMA,
    ],
  };

  const mfgPillsHtml = [
    `<button type="button" class="mfg-pill" data-mfg-filter="all" aria-pressed="true">All (${guides.length})</button>`,
    ...manufacturers.map(
      (m) =>
        `<button type="button" class="mfg-pill" data-mfg-filter="${escapeHtml(m.toLowerCase())}" aria-pressed="false">${escapeHtml(m)}</button>`,
    ),
  ].join("\n");

  const cardsHtml = guides
    .map(
      (g) => `<article class="pillar-card" data-filter-item data-mfg="${escapeHtml(g.manufacturer.toLowerCase())}" data-search="${escapeHtml(`${g.manufacturer} ${g.exactModel} ${g.series} ${g.pubNumber} ${g.equipmentCategory}`.toLowerCase())}">
  <span class="pillar-badge">${escapeHtml(g.manufacturer)} · ${escapeHtml(g.equipmentCategory)}</span>
  <h3><a href="${escapeHtml(g.path)}">${escapeHtml(g.exactModel)} Parameter List</a></h3>
  <p>${escapeHtml(g.manualTitle)} (${escapeHtml(g.pubNumber)}) · ${escapeHtml(g.pages)}.</p>
  <p style="font-size:13px;color:var(--muted,#94A3B8)"><strong>${g.parameters.length} cited parameters</strong> · ${escapeHtml(g.revision)}</p>
  <div class="pillar-links"><a href="${escapeHtml(g.path)}">Search ${g.parameters.length} parameters</a>${g.faultGuidePath ? ` <a href="${escapeHtml(g.faultGuidePath)}">Fault codes</a>` : ""}</div>
</article>`,
    )
    .join("\n");

  const faqHtml = PARAMETER_INDEX_FAQS.map(
    (f) => `<h3>${escapeHtml(f.question)}</h3>\n<p>${escapeHtml(f.answer)}</p>`,
  ).join("\n");

  return `${renderHead({
    title,
    description,
    canonicalPath: "/parameters",
    ogType: "website",
    jsonLd,
    extraStyles: PARAM_EXTRA_CSS,
  })}
<body>
${renderSharedHeader()}
<main id="main">
<section class="page-hero"><div class="wrap">
  <p class="eyebrow">OEM-cited commissioning reference · ${totalParams} parameters · ${guides.length} models</p>
  <h1>Universal VFD &amp; PLC Parameter Lookup</h1>
  <p class="lede">Pick any indexed drive, soft starter, or PLC to look up parameter numbers, valid ranges, factory defaults, plain-English summaries, exact OEM manual pages, and cross-vendor equivalents.</p>
  <nav class="tool-tabs" aria-label="Equipment tools">
    <a class="tool-tab" href="/equipment">Fault Code Guides</a>
    <a class="tool-tab is-active" href="/parameters" aria-current="page">Parameter Lookup</a>
  </nav>
</div></section>
<section class="doc"><div class="wrap" data-filter-scope data-tool="parameter-index">
  <div class="filter-bar">
    <input class="filter-input" type="search" maxlength="160" data-filter-input placeholder="Filter by manufacturer, model, or publication (e.g., PowerFlex 525, GS4, SINAMICS V20, Magnetek)..." aria-label="Filter equipment models">
    <span class="filter-count" data-filter-count>${guides.length} models</span>
  </div>
  <div class="mfg-pills" role="group" aria-label="Filter by manufacturer">
    ${mfgPillsHtml}
  </div>
  <div class="pillar-grid">
    ${cardsHtml}
  </div>
  <div class="guide-cta-strip" style="margin-top:36px">
    <div>
      <strong>Need help commissioning a drive not listed here?</strong>
      <p>Attach your OEM manual PDF inside a free MIRA workspace and ask parameter questions with exact page citations.</p>
    </div>
    <div class="cta-row"><a class="btn btn-primary" href="https://app.factorylm.com/signup/" data-cta="param_mira_handoff">Open MIRA free</a><a class="btn btn-ghost" href="/equipment">Browse fault guides</a></div>
  </div>
  <h2 id="faq" style="margin-top:36px">Frequently asked questions</h2>
  ${faqHtml}
</div></section>
</main>
${renderSharedFooter()}
<script src="/factorylm-next-assets/site.js?v=dd4eae3466ed" defer></script>
</body>
</html>`;
}

export function renderParameterGuideHtml(guide: ParameterGuide): string {
  const url = `${SITE_ORIGIN}${guide.path}`;
  const citation = `${guide.manualTitle}, ${guide.manufacturer} publication ${guide.pubNumber} (${guide.revision}), ${guide.pages}`;
  const jsonLd = {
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
          acceptedAnswer: { "@type": "Answer", text: faq.answer },
        })),
      },
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "FactoryLM", item: `${SITE_ORIGIN}/` },
          { "@type": "ListItem", position: 2, name: "Parameter lookup", item: `${SITE_ORIGIN}/parameters` },
          { "@type": "ListItem", position: 3, name: `${guide.exactModel} parameters`, item: url },
        ],
      },
      ORGANIZATION_SCHEMA,
      WEBSITE_SCHEMA,
      SOFTWARE_APPLICATION_SCHEMA,
    ],
  };

  const rowsHtml = guide.parameters
    .map((p) => {
      const rangeText = p.range ? `<strong>Range:</strong> ${escapeHtml(p.range)}` : "See OEM manual";
      const defText = p.defaultValue ? `<br><strong>Default:</strong> ${escapeHtml(p.defaultValue)}` : "";
      const equivsHtml = p.equivalents?.length
        ? `<div class="equiv-list"><span style="font-size:12px;color:var(--muted,#94A3B8)">Cross-vendor:</span> ${p.equivalents
            .map(
              (eq) =>
                `<a class="equiv-chip" href="${escapeHtml(eq.href)}">${escapeHtml(eq.exactModel)} ${escapeHtml(eq.code)}</a>`,
            )
            .join(" ")}</div>`
        : "";
      const searchBlob = `${p.code} ${p.name} ${p.range ?? ""} ${p.defaultValue ?? ""} ${p.conceptLabel ?? ""} ${p.whatItDoes}`.toLowerCase();
      return `<tr id="${escapeHtml(p.anchor)}" data-filter-item data-search="${escapeHtml(searchBlob)}">
  <td><code><strong>${escapeHtml(p.code)}</strong></code></td>
  <td><strong>${escapeHtml(p.name)}</strong>${p.conceptLabel ? `<br><span style="font-size:12px;color:var(--muted,#94A3B8)">${escapeHtml(p.conceptLabel)}</span>` : ""}</td>
  <td style="font-size:13px">${rangeText}${defText}</td>
  <td>${escapeHtml(p.whatItDoes)}${equivsHtml}</td>
  <td style="white-space:nowrap">${escapeHtml(p.pageRef)}</td>
</tr>`;
    })
    .join("\n");

  const faqHtml = guide.faqs
    .map((f) => `<h3>${escapeHtml(f.question)}</h3>\n<p>${escapeHtml(f.answer)}</p>`)
    .join("\n");

  const officialLinkHtml = guide.officialUrl
    ? ` · <a href="${escapeHtml(guide.officialUrl)}" rel="noopener noreferrer" target="_blank">Official OEM manual PDF</a>`
    : "";

  return `${renderHead({
    title: guide.title,
    description: guide.metaDescription,
    canonicalPath: guide.path,
    ogType: "article",
    jsonLd,
    extraStyles: PARAM_EXTRA_CSS,
  })}
<body>
${renderSharedHeader()}
<main id="main" data-filter-scope data-tool="parameter-guide" data-slug="${escapeHtml(guide.slug)}">
<section class="page-hero"><div class="wrap">
  <p class="eyebrow">${escapeHtml(guide.manufacturer)} · ${escapeHtml(guide.pubNumber)} · ${guide.parameters.length} cited parameters</p>
  <h1>${escapeHtml(guide.manufacturer)} ${escapeHtml(guide.exactModel)} Parameter List &amp; Lookup</h1>
  <div class="filter-bar">
    <input class="filter-input" type="search" maxlength="160" data-filter-input placeholder="Filter ${guide.parameters.length} ${escapeHtml(guide.exactModel)} parameters by code or keyword (e.g., accel, FLA, frequency, reset)..." aria-label="Filter ${escapeHtml(guide.exactModel)} parameters">
    <span class="filter-count" data-filter-count aria-live="polite">${guide.parameters.length} parameters</span>
  </div>
  ${driveActions(guide.path)}
  <p class="lede">Search ${guide.parameters.length} verified ${escapeHtml(guide.exactModel)} parameters from ${escapeHtml(guide.manualTitle)} (${escapeHtml(guide.pages)}) with ranges, defaults, plain-English explanations, and cross-vendor links.</p>
  <nav class="tool-tabs" aria-label="Equipment tools">
    <a class="tool-tab" href="/equipment">Fault Code Guides</a>
    <a class="tool-tab is-active" href="/parameters" aria-current="page">All Parameter Lists</a>
    ${guide.faultGuidePath ? `<a class="tool-tab" href="${escapeHtml(guide.faultGuidePath)}">${escapeHtml(guide.exactModel)} Fault Codes</a>` : ""}
  </nav>
</div></section>
<section class="doc"><div class="wrap">
  <div class="source-box">
    <p><strong>Verified OEM Source:</strong> ${escapeHtml(guide.manualTitle)} — ${escapeHtml(guide.manufacturer)} ${escapeHtml(guide.pubNumber)} (${escapeHtml(guide.revision)}, ${escapeHtml(guide.pages)})${officialLinkHtml}</p>
    <p style="margin-top:6px;font-size:13px">${escapeHtml(guide.scopeNote)}</p>
  </div>
  <div class="safety-box" style="margin-top:16px">
    <p><strong>OSHA 1910.147 &amp; NFPA 70E Safety Notice:</strong> Record as-found parameter values before changing settings. Follow site lockout/tagout (LOTO), verify zero energy, and allow DC bus capacitor discharge before opening enclosures or servicing ${escapeHtml(guide.exactModel)} power circuits.</p>
  </div>
  <div class="table-wrap">
    <table class="fault-table">
      <thead>
        <tr>
          <th>Code</th>
          <th>Parameter</th>
          <th>Range / Default</th>
          <th>What It Does &amp; Equivalents</th>
          <th>OEM Page</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml}
      </tbody>
    </table>
  </div>
  <div class="guide-cta-strip" style="margin-top:32px">
    <div>
      <strong>Commissioning or troubleshooting a ${escapeHtml(guide.exactModel)}?</strong>
      <p>Ask MIRA with your exact manual attached for step-by-step checks and cited page references — free for individual maintenance technicians.</p>
    </div>
    <div class="cta-row"><a class="btn btn-primary" href="https://app.factorylm.com/signup/" data-cta="param_mira_handoff">Ask MIRA about ${escapeHtml(guide.exactModel)}</a><a class="btn btn-ghost" href="/parameters">All parameter lists</a></div>
  </div>
  <h2 id="faq" style="margin-top:36px">Frequently asked questions</h2>
  ${faqHtml}
</div></section>
</main>
${renderSharedFooter()}
<script src="/factorylm-next-assets/site.js?v=dd4eae3466ed" defer></script>
</body>
</html>`;
}
