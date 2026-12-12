/**
 * FactoryLM Rosetta Stone — Universal Cross-Vendor Parameter & Fault Crosswalk.
 *
 * Serves:
 *   - GET /swap                 (Interactive "From Drive A -> To Drive B" picker across all indexed models)
 *   - GET /swap/{a}-to-{b}      (Top 50 canonical high-demand cross-brand SEO swap pages)
 *   - GET /swap/{b}-to-{a}      (Redirects to canonical /swap/{a}-to-{b} to avoid duplicate indexing)
 *
 * Strict Clean-Room & Zero-Invention Rule:
 *   - Shows ONLY verified cited mappings from pack-swaps.generated.json.
 *   - Zero verbatim OEM excerpts, zero AI-guessed equivalents.
 *   - Unmapped concepts explicitly point technicians to MIRA with both manuals attached.
 */
import { readFileSync } from "node:fs";
import {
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
  serializeJsonLd,
  type GuideFaq,
} from "./content-system.js";

export interface SwapConcept {
  readonly conceptId: string;
  readonly kind: string;
  readonly label: string;
}

export interface SwapMappingEntry {
  readonly code: string;
  readonly title: string;
  readonly pageRef: string;
}

export interface SwapModel {
  readonly slug: string;
  readonly manufacturer: string;
  readonly exactModel: string;
  readonly series: string;
  readonly pubNumber: string;
  readonly faultGuidePath: string | null;
  readonly mappings: Readonly<Record<string, SwapMappingEntry>>;
}

export interface SwapPairGuide {
  readonly slug: string;
  readonly path: string;
  readonly reversePath: string;
  readonly sourceSlug: string;
  readonly targetSlug: string;
  readonly sourceManufacturer: string;
  readonly targetManufacturer: string;
  readonly sourceModel: string;
  readonly targetModel: string;
  readonly sharedConceptIds: readonly string[];
  readonly sharedCount: number;
  readonly faultCount: number;
  readonly paramCount: number;
  readonly title: string;
  readonly metaDescription: string;
  readonly updated: string;
  readonly faqs: readonly GuideFaq[];
}

export interface SwapCatalog {
  readonly updated: string;
  readonly concepts: readonly SwapConcept[];
  readonly models: readonly SwapModel[];
  readonly indexedPairs: readonly SwapPairGuide[];
}

export const SWAP_CATALOG: SwapCatalog = Object.freeze(
  JSON.parse(
    readFileSync(new URL("./pack-swaps.generated.json", import.meta.url), "utf8"),
  ) as SwapCatalog,
);

export const SWAP_MODEL_BY_SLUG = new Map<string, SwapModel>(
  SWAP_CATALOG.models.map((m) => [m.slug, m]),
);

export const SWAP_CONCEPT_BY_ID = new Map<string, SwapConcept>(
  SWAP_CATALOG.concepts.map((c) => [c.conceptId, c]),
);

export const SWAP_PAIR_BY_PATH = new Map<string, SwapPairGuide>(
  SWAP_CATALOG.indexedPairs.map((p) => [p.path, p]),
);

export const SWAP_REVERSE_REDIRECTS: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(SWAP_CATALOG.indexedPairs.map((p) => [p.reversePath, p.path] as const)),
);

const SWAP_EXTRA_CSS = `${GUIDE_EXTRA_CSS}
.tool-tabs { display:flex; flex-wrap:wrap; gap:8px; margin:18px 0 22px; }
.tool-tab { display:inline-block; padding:8px 14px; border-radius:999px; font-size:14px; font-weight:600; text-decoration:none; border:1px solid var(--border,rgba(148,163,184,0.28)); color:var(--text,#E2E8F0); }
.tool-tab.is-active { background:var(--accent,#F59E0B); color:#0F172A; border-color:var(--accent,#F59E0B); }
.swap-picker { display:grid; grid-template-columns:1fr auto 1fr; gap:12px; align-items:end; margin:20px 0 14px; }
@media (max-width:720px) { .swap-picker { grid-template-columns:1fr; } }
.swap-select-group label { display:block; font-size:12px; font-weight:600; text-transform:uppercase; letter-spacing:0.05em; color:var(--muted,#94A3B8); margin-bottom:6px; }
.swap-select { width:100%; padding:11px 12px; border-radius:10px; border:1px solid var(--border,rgba(148,163,184,0.35)); background:var(--surface,#0F172A); color:var(--text,#F8FAFC); font-size:15px; }
.swap-flip-btn { padding:11px 16px; border-radius:10px; border:1px solid var(--accent,#F59E0B); background:rgba(245,158,11,0.14); color:var(--accent,#F59E0B); font-weight:700; cursor:pointer; }
.filter-bar { display:flex; flex-wrap:wrap; align-items:center; gap:12px; margin:14px 0 16px; }
.filter-input { flex:1 1 280px; padding:11px 14px; border-radius:10px; border:1px solid var(--border,rgba(148,163,184,0.35)); background:var(--surface,#0F172A); color:var(--text,#F8FAFC); font-size:15px; }
.filter-count { font-size:13px; color:var(--muted,#94A3B8); white-space:nowrap; }
.badge-verified { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px; font-weight:600; background:rgba(16,185,129,0.16); color:#34D399; border:1px solid rgba(16,185,129,0.35); }
.badge-kind { display:inline-block; padding:2px 7px; border-radius:6px; font-size:11px; font-weight:600; text-transform:uppercase; border:1px solid rgba(148,163,184,0.3); color:var(--muted,#94A3B8); }
.unmapped-box { margin-top:16px; padding:14px 16px; border-radius:10px; border:1px dashed rgba(148,163,184,0.35); font-size:14px; color:var(--muted,#CBD5E1); }
.is-filtered-out { display:none !important; }
`;

export function validateSwapPair(pair: SwapPairGuide): string[] {
  const errors: string[] = [];
  if (!/^\/swap\/[a-z0-9-]+-to-[a-z0-9-]+$/.test(pair.path)) {
    errors.push(`${pair.slug}: canonical path must match /swap/{a}-to-{b}`);
  }
  if (pair.sourceSlug >= pair.targetSlug) {
    errors.push(`${pair.slug}: canonical sourceSlug must sort before targetSlug`);
  }
  if (pair.title.length > 60) {
    errors.push(`${pair.slug}: title length ${pair.title.length} exceeds 60 chars`);
  }
  if (pair.metaDescription.length < 120 || pair.metaDescription.length > 160) {
    errors.push(`${pair.slug}: metaDescription length ${pair.metaDescription.length} outside 120..160`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(pair.updated)) {
    errors.push(`${pair.slug}: updated must be ISO YYYY-MM-DD`);
  }
  const src = SWAP_MODEL_BY_SLUG.get(pair.sourceSlug);
  const tgt = SWAP_MODEL_BY_SLUG.get(pair.targetSlug);
  if (!src || !tgt) {
    errors.push(`${pair.slug}: missing source or target model in SWAP_CATALOG`);
  }
  if (pair.sharedConceptIds.length < 2) {
    errors.push(`${pair.slug}: indexed pair must have at least two cited concepts`);
  }
  if (src && tgt && pair.sharedConceptIds.some((id) => !src.mappings[id]?.pageRef || !tgt.mappings[id]?.pageRef)) {
    errors.push(`${pair.slug}: each indexed equivalent needs citations from both models`);
  }
  if (pair.faqs.length < 3) {
    errors.push(`${pair.slug}: must include at least 3 FAQs`);
  }
  return errors;
}

const SWAP_HUB_FAQS: readonly GuideFaq[] = [
  {
    question: "How does the FactoryLM Rosetta Stone drive swap tool work?",
    answer:
      "Select your existing drive (From) and replacement drive (To). FactoryLM maps each brand's fault codes and core commissioning parameters — such as Overcurrent, DC Bus Overvoltage, Accel Time, Decel Time, Motor FLA, and Fault Reset — side by side with exact OEM manual page citations.",
  },
  {
    question: "Are cross-vendor parameter mappings AI-guessed or manual-verified?",
    answer:
      "Every row shown in the Rosetta Stone table comes strictly from verified OEM manual packs with zero AI guessing. If a specific parameter is not mapped between two drives yet, the tool tells you explicitly so you can attach both PDFs inside MIRA.",
  },
  {
    question: "What safety steps are required before swapping a VFD on the plant floor?",
    answer:
      "Follow site lockout/tagout (OSHA 1910.147) and NFPA 70E arc-flash rules, verify zero energy, allow DC bus capacitors to discharge fully, and confirm voltage class, horsepower rating, motor FLA, and safety interlock wiring before applying power.",
  },
];

function renderRowsHtml(src: SwapModel, tgt: SwapModel, concepts: readonly SwapConcept[]): { rowsHtml: string; sharedCount: number; unmappedCount: number } {
  const shared = concepts.filter((c) => src.mappings[c.conceptId]?.pageRef && tgt.mappings[c.conceptId]?.pageRef);
  const unmappedCount = concepts.length - shared.length;
  const rowsHtml = shared
    .map((c) => {
      const s = src.mappings[c.conceptId];
      const t = tgt.mappings[c.conceptId];
      const cite = [s.pageRef, t.pageRef].join(" ↔ ");
      const searchBlob = `${c.label} ${c.kind} ${s.code} ${s.title} ${t.code} ${t.title}`.toLowerCase();
      return `<tr id="concept-${escapeHtml(c.conceptId.replaceAll(":", "-"))}" data-swap-row data-search="${escapeHtml(searchBlob)}">
  <td><span class="badge-kind">${escapeHtml(c.kind)}</span><br><strong>${escapeHtml(c.label)}</strong></td>
  <td><code><strong>${escapeHtml(s.code)}</strong></code> · ${escapeHtml(s.title)}</td>
  <td><code><strong>${escapeHtml(t.code)}</strong></code> · ${escapeHtml(t.title)}</td>
  <td style="white-space:nowrap;font-size:13px">${escapeHtml(cite)}</td>
  <td><span class="badge-verified">Verified</span></td>
</tr>`;
    })
    .join("\n");
  return { rowsHtml, sharedCount: shared.length, unmappedCount };
}

function renderPickerHtml(defaultSrc: SwapModel, defaultTgt: SwapModel): string {
  const optionsFor = (selectedSlug: string) =>
    SWAP_CATALOG.models
      .map(
        (m) =>
          `<option value="${escapeHtml(m.slug)}"${m.slug === selectedSlug ? " selected" : ""}>${escapeHtml(m.manufacturer)} ${escapeHtml(m.exactModel)}</option>`,
      )
      .join("\n");

  return `<div class="swap-picker">
  <div class="swap-select-group">
    <label for="swap-from">From Drive (Source)</label>
    <select id="swap-from" class="swap-select" data-swap-from>
      ${optionsFor(defaultSrc.slug)}
    </select>
  </div>
  <button type="button" class="swap-flip-btn" data-swap-flip aria-label="Swap source and target drives">⇄ Swap</button>
  <div class="swap-select-group">
    <label for="swap-to">To Drive (Target)</label>
    <select id="swap-to" class="swap-select" data-swap-to>
      ${optionsFor(defaultTgt.slug)}
    </select>
  </div>
</div>
<div class="filter-bar">
  <input class="filter-input" type="search" data-swap-filter placeholder="Filter by fault code, parameter, or concept (e.g., F004, ocA, Accel, Motor FLA)..." aria-label="Filter crosswalk rows">
  <span class="filter-count" data-swap-count></span>
</div>`;
}

function renderMatrixDataTag(): string {
  const payload = {
    concepts: SWAP_CATALOG.concepts,
    models: SWAP_CATALOG.models.map((m) => ({
      slug: m.slug,
      manufacturer: m.manufacturer,
      exactModel: m.exactModel,
      pubNumber: m.pubNumber,
      mappings: m.mappings,
    })),
    indexedPaths: Object.fromEntries(SWAP_CATALOG.indexedPairs.map((p) => [`${p.sourceSlug}|${p.targetSlug}`, p.path])),
  };
  return `<script type="application/json" id="rosetta-matrix-data">${serializeJsonLd(payload)}</script>`;
}

export function renderSwapHubHtml(): string {
  const defaultPair = SWAP_CATALOG.indexedPairs[0];
  const defaultSrc = SWAP_MODEL_BY_SLUG.get(defaultPair.sourceSlug) ?? SWAP_CATALOG.models[0];
  const defaultTgt = SWAP_MODEL_BY_SLUG.get(defaultPair.targetSlug) ?? SWAP_CATALOG.models[1];
  const totalInteractivePairs = (SWAP_CATALOG.models.length * (SWAP_CATALOG.models.length - 1)) / 2;
  const title = "Rosetta Stone VFD Swap & Crosswalk Tool · FactoryLM";
  const description = `Compare ${SWAP_CATALOG.models.length} industrial drives (${totalInteractivePairs} pairs) side by side: verified fault codes & commissioning parameters with OEM page citations. FactoryLM.`;
  const url = `${SITE_ORIGIN}/swap`;

  const { rowsHtml, sharedCount, unmappedCount } = renderRowsHtml(defaultSrc, defaultTgt, SWAP_CATALOG.concepts);

  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "CollectionPage",
        "@id": `${url}#page`,
        name: title,
        description,
        url,
        dateModified: SWAP_CATALOG.updated,
        isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
        mainEntity: {
          "@type": "ItemList",
          itemListElement: SWAP_CATALOG.indexedPairs.map((p, idx) => ({
            "@type": "ListItem",
            position: idx + 1,
            name: `${p.sourceModel} to ${p.targetModel} Swap Guide`,
            url: `${SITE_ORIGIN}${p.path}`,
          })),
        },
      },
      {
        "@type": "FAQPage",
        "@id": `${url}#faq`,
        mainEntity: SWAP_HUB_FAQS.map((faq) => ({
          "@type": "Question",
          name: faq.question,
          acceptedAnswer: { "@type": "Answer", text: faq.answer },
        })),
      },
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "FactoryLM", item: `${SITE_ORIGIN}/` },
          { "@type": "ListItem", position: 2, name: "Equipment Library", item: `${SITE_ORIGIN}/equipment` },
          { "@type": "ListItem", position: 3, name: "Rosetta Stone Swap", item: url },
        ],
      },
      ORGANIZATION_SCHEMA,
      WEBSITE_SCHEMA,
      SOFTWARE_APPLICATION_SCHEMA,
    ],
  };

  const featuredCardsHtml = SWAP_CATALOG.indexedPairs
    .slice(0, 24)
    .map(
      (p) => `<article class="pillar-card">
  <span class="pillar-badge">${escapeHtml(p.sourceManufacturer)} ↔ ${escapeHtml(p.targetManufacturer)}</span>
  <h3><a href="${escapeHtml(p.path)}">${escapeHtml(p.sourceModel)} → ${escapeHtml(p.targetModel)}</a></h3>
  <p><strong>${p.sharedCount} verified equivalents</strong> (${p.faultCount} faults · ${p.paramCount} parameters) cited across both OEM manuals.</p>
  <div class="pillar-links"><a href="${escapeHtml(p.path)}">Open side-by-side table</a></div>
</article>`,
    )
    .join("\n");

  const faqHtml = SWAP_HUB_FAQS.map(
    (f) => `<h3>${escapeHtml(f.question)}</h3>\n<p>${escapeHtml(f.answer)}</p>`,
  ).join("\n");

  return `${renderHead({
    title,
    description,
    canonicalPath: "/swap",
    ogType: "website",
    jsonLd,
    extraStyles: SWAP_EXTRA_CSS,
  })}
<body>
${renderSharedHeader()}
<main id="main">
<section class="page-hero"><div class="wrap">
  <p class="eyebrow">FactoryLM Rosetta Stone · ${SWAP_CATALOG.models.length} indexed drives · ${totalInteractivePairs} verified pairs</p>
  <h1>Universal VFD Parameter &amp; Fault Crosswalk</h1>
  <p class="lede">Replacing a burned-up drive with a different brand? Pick any two indexed drives below to translate fault codes and commissioning parameters side by side — cited to exact OEM manual pages, with zero AI guessing.</p>
  <nav class="tool-tabs" aria-label="Equipment tools">
    <a class="tool-tab" href="/equipment">Fault Code Guides</a>
    <a class="tool-tab is-active" href="/swap" aria-current="page">Rosetta Stone Swap</a>
  </nav>
</div></section>
<section class="doc"><div class="wrap" data-rosetta-swap>
  ${renderPickerHtml(defaultSrc, defaultTgt)}
  <div class="safety-box">
    <p><strong>OSHA 1910.147 &amp; NFPA 70E LOTO Notice:</strong> Verify zero energy, allow DC bus capacitors to discharge, and confirm voltage class, motor FLA, and control wiring before swapping drives.</p>
  </div>
  <div class="table-wrap" style="margin-top:16px">
    <table class="fault-table">
      <thead>
        <tr>
          <th>Universal Concept</th>
          <th data-swap-col-src>${escapeHtml(defaultSrc.exactModel)} (Source)</th>
          <th data-swap-col-tgt>${escapeHtml(defaultTgt.exactModel)} (Target)</th>
          <th>OEM Citations</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody data-swap-tbody>
        ${rowsHtml}
      </tbody>
    </table>
  </div>
  <div class="unmapped-box" data-swap-unmapped>
    Showing <strong>${sharedCount} verified equivalents</strong> (${unmappedCount} concepts not yet mapped between these two models). Need a parameter not listed here? <a href="https://app.factorylm.com/signup/" data-cta="swap_mira_handoff">Open both manuals in MIRA — Free</a>.
  </div>
  <p data-swap-permalink style="margin-top:12px;font-size:14px">Direct page: <a href="${escapeHtml(defaultPair.path)}">${escapeHtml(defaultPair.sourceModel)} → ${escapeHtml(defaultPair.targetModel)} Swap Guide</a></p>
  <h2 id="popular-swaps" style="margin-top:40px">Popular Cross-Vendor Drive Swap Guides</h2>
  <p>Top ${SWAP_CATALOG.indexedPairs.length} cross-brand drive migration tables, indexed with exact OEM manual citations.</p>
  <div class="pillar-grid">
    ${featuredCardsHtml}
  </div>
  <div class="guide-cta-strip" style="margin-top:36px">
    <div>
      <strong>Doing a drive retrofit or 2:00 AM swap?</strong>
      <p>Attach both OEM manuals inside a free MIRA workspace for step-by-step wiring and startup checks with page citations.</p>
    </div>
    <div class="cta-row"><a class="btn btn-primary" href="https://app.factorylm.com/signup/" data-cta="swap_mira_handoff">Open this swap in MIRA — Free</a><a class="btn btn-ghost" href="/equipment">Browse all fault guides</a></div>
  </div>
  <h2 id="faq" style="margin-top:36px">Frequently asked questions</h2>
  ${faqHtml}
</div></section>
</main>
${renderSharedFooter()}
${renderMatrixDataTag()}
<script src="/factorylm-next-assets/site.js?v=fa1eca2b7333" defer></script>
</body>
</html>`;
}

export function renderSwapPairHtml(pair: SwapPairGuide): string {
  const src = SWAP_MODEL_BY_SLUG.get(pair.sourceSlug)!;
  const tgt = SWAP_MODEL_BY_SLUG.get(pair.targetSlug)!;
  const url = `${SITE_ORIGIN}${pair.path}`;
  const citation = `${src.manufacturer} ${src.exactModel} (${src.pubNumber}) & ${tgt.manufacturer} ${tgt.exactModel} (${tgt.pubNumber})`;
  const { rowsHtml, sharedCount, unmappedCount } = renderRowsHtml(src, tgt, SWAP_CATALOG.concepts);

  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "TechArticle",
        "@id": `${url}#article`,
        headline: pair.title,
        description: pair.metaDescription,
        url,
        datePublished: pair.updated,
        dateModified: pair.updated,
        author: { "@id": `${SITE_ORIGIN}/#organization` },
        publisher: { "@id": `${SITE_ORIGIN}/#organization` },
        image: OG_IMAGE_URL,
        about: [
          { "@type": "Thing", name: `${src.manufacturer} ${src.exactModel}`, description: src.series },
          { "@type": "Thing", name: `${tgt.manufacturer} ${tgt.exactModel}`, description: tgt.series },
        ],
        citation,
      },
      {
        "@type": "FAQPage",
        "@id": `${url}#faq`,
        mainEntity: pair.faqs.map((faq) => ({
          "@type": "Question",
          name: faq.question,
          acceptedAnswer: { "@type": "Answer", text: faq.answer },
        })),
      },
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "FactoryLM", item: `${SITE_ORIGIN}/` },
          { "@type": "ListItem", position: 2, name: "Rosetta Stone Swap", item: `${SITE_ORIGIN}/swap` },
          { "@type": "ListItem", position: 3, name: `${src.exactModel} → ${tgt.exactModel}`, item: url },
        ],
      },
      ORGANIZATION_SCHEMA,
      WEBSITE_SCHEMA,
      SOFTWARE_APPLICATION_SCHEMA,
    ],
  };

  const faqHtml = pair.faqs
    .map((f) => `<h3>${escapeHtml(f.question)}</h3>\n<p>${escapeHtml(f.answer)}</p>`)
    .join("\n");

  const modelLinks: string[] = [];
  if (src.faultGuidePath) {
    modelLinks.push(`<a class="tool-tab" href="${escapeHtml(src.faultGuidePath)}">${escapeHtml(src.exactModel)} Fault Codes</a>`);
  }
  if (tgt.faultGuidePath) {
    modelLinks.push(`<a class="tool-tab" href="${escapeHtml(tgt.faultGuidePath)}">${escapeHtml(tgt.exactModel)} Fault Codes</a>`);
  }

  return `${renderHead({
    title: pair.title,
    description: pair.metaDescription,
    canonicalPath: pair.path,
    ogType: "article",
    jsonLd,
    extraStyles: SWAP_EXTRA_CSS,
  })}
<body>
${renderSharedHeader()}
<main id="main">
<section class="page-hero"><div class="wrap">
  <p class="eyebrow">FactoryLM Rosetta Stone · ${escapeHtml(src.manufacturer)} ↔ ${escapeHtml(tgt.manufacturer)} · ${sharedCount} verified equivalents</p>
  <h1>${escapeHtml(src.exactModel)} → ${escapeHtml(tgt.exactModel)} Parameter &amp; Fault Crosswalk</h1>
  <p class="lede">Side-by-side verified migration table mapping ${pair.faultCount} fault codes and ${pair.paramCount} commissioning parameters between ${escapeHtml(src.manufacturer)} ${escapeHtml(src.exactModel)} (${escapeHtml(src.pubNumber)}) and ${escapeHtml(tgt.manufacturer)} ${escapeHtml(tgt.exactModel)} (${escapeHtml(tgt.pubNumber)}).</p>
  <nav class="tool-tabs" aria-label="Related equipment tools">
    <a class="tool-tab" href="/equipment">Equipment Library</a>
    <a class="tool-tab is-active" href="/swap">All Drive Swaps</a>
    ${modelLinks.join("\n    ")}
  </nav>
</div></section>
<section class="doc"><div class="wrap" data-rosetta-swap>
  ${renderPickerHtml(src, tgt)}
  <div class="source-box">
    <p><strong>Verified OEM Sources:</strong> ${escapeHtml(src.manufacturer)} ${escapeHtml(src.exactModel)} (${escapeHtml(src.pubNumber)}) ↔ ${escapeHtml(tgt.manufacturer)} ${escapeHtml(tgt.exactModel)} (${escapeHtml(tgt.pubNumber)}).</p>
    <p style="margin-top:6px;font-size:13px">Structured cross-vendor index for interoperability; FactoryLM is not affiliated with or endorsed by ${escapeHtml(src.manufacturer)} or ${escapeHtml(tgt.manufacturer)}. Confirm exact model, voltage class, and firmware revision before acting.</p>
  </div>
  <div class="safety-box" style="margin-top:16px">
    <p><strong>OSHA 1910.147 &amp; NFPA 70E LOTO Notice:</strong> Follow site lockout/tagout, verify zero energy, and allow DC bus capacitors to discharge before opening enclosures or swapping power/control wiring.</p>
  </div>
  <div class="table-wrap" style="margin-top:16px">
    <table class="fault-table">
      <thead>
        <tr>
          <th>Universal Concept</th>
          <th data-swap-col-src>${escapeHtml(src.exactModel)} (Source)</th>
          <th data-swap-col-tgt>${escapeHtml(tgt.exactModel)} (Target)</th>
          <th>OEM Citations</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody data-swap-tbody>
        ${rowsHtml}
      </tbody>
    </table>
  </div>
  <div class="unmapped-box" data-swap-unmapped>
    Showing <strong>${sharedCount} verified equivalents</strong> (${unmappedCount} concepts not yet mapped between these two models). Need a parameter not mapped here? <a href="https://app.factorylm.com/signup/" data-cta="swap_mira_handoff">Open both manuals in MIRA — Free</a>.
  </div>
  <div class="guide-cta-strip" style="margin-top:32px">
    <div>
      <strong>Swapping a ${escapeHtml(src.exactModel)} for a ${escapeHtml(tgt.exactModel)}?</strong>
      <p>Ask MIRA with both manuals attached for step-by-step wiring, I/O terminal, and startup checks — free for individual technicians.</p>
    </div>
    <div class="cta-row"><a class="btn btn-primary" href="https://app.factorylm.com/signup/" data-cta="swap_mira_handoff">Open this swap in MIRA — Free</a><a class="btn btn-ghost" href="/swap">Compare other drives</a></div>
  </div>
  <h2 id="faq" style="margin-top:36px">Frequently asked questions</h2>
  ${faqHtml}
</div></section>
</main>
${renderSharedFooter()}
${renderMatrixDataTag()}
<script src="/factorylm-next-assets/site.js?v=fa1eca2b7333" defer></script>
</body>
</html>`;
}
