/**
 * Deterministic OEM Fault-Code Verification & Quarantine Gate.
 *
 * Enforces FactoryLM's zero-invention, zero-mis-citation credibility standard:
 *   1. Non-fault items (Parameters, Specifications, Safety Cautions) are strictly
 *      excluded from public fault-code search (parameters belong in /parameters).
 *   2. Legacy Neon-imported pack guides lacking a SHA-256-pinned OEM PDF or
 *      carrying a confirmed publication mismatch are quarantined (noindex +
 *      excluded from public fault lookup, manual finder, sitemap, and llms.txt).
 *   3. Row-level extractor defects (circular names like "Fault F5123",
 *      placeholder "No Fault" rows, or corrupted page references like "p. 04")
 *      are quarantined from public fault lookup.
 */
import type { EquipmentGuide, FaultEntry } from "./content-system.js";

export type FaultVerificationTier = "primary_pdf" | "sha256_pack";

export type FaultDisposition =
  | "verified_primary_pdf"
  | "verified_sha256_pack"
  | "excluded_non_fault"
  | "quarantined_guide"
  | "quarantined_row";

export interface QuarantinedGuideInfo {
  readonly slug: string;
  readonly reasonCode: string;
  readonly summary: string;
  readonly replacementPath?: string;
  readonly replacementLabel?: string;
}

/**
 * Pack-generated equipment guides quarantined after deterministic audit against
 * mira_offline_packs_v2.db and primary OEM PDFs (2026-12-14):
 *   - allen-bradley-e300-193-overload: stamped 193-UM015 onto 193-um002 + 193-um011 rows (no PDF SHA)
 *   - allen-bradley-guardmaster: stamped 440R-UM013 onto 440c-um001_-en-p.pdf rows (no PDF SHA)
 *   - allen-bradley-controllogix-1756: legacy neon_public_fault_code export (no PDF SHA)
 *   - powerflex-700: legacy neon_public_fault_code export (no PDF SHA)
 */
export const QUARANTINED_PACK_GUIDES: Readonly<Record<string, QuarantinedGuideInfo>> = Object.freeze({
  "allen-bradley-e300-193-overload": {
    slug: "allen-bradley-e300-193-overload",
    reasonCode: "pub_mismatch_193_um015_vs_193_um002",
    summary:
      "This legacy generated index mixed Bulletin 193 E3/E3 Plus (193-UM002) and E300 (193-UM015) entries under one publication label and is held under verification quarantine. Do not rely on these page citations without verifying against the exact Rockwell manual for your relay catalog number.",
    replacementPath: "/bulletin-193-e3-plus-f004",
    replacementLabel: "Open verified Bulletin 193 E3 / E3 Plus F004 (Ground Fault) guide — 193-UM002I-EN-P p. 186",
  },
  "allen-bradley-guardmaster": {
    slug: "allen-bradley-guardmaster",
    reasonCode: "pub_mismatch_440r_um013_vs_440c_um001",
    summary:
      "This legacy generated index mapped Bulletin 440C-CR30 (440C-UM001) entries under publication 440R-UM013 and is held under verification quarantine until clean-room re-extraction from primary Rockwell PDFs.",
  },
  "allen-bradley-controllogix-1756": {
    slug: "allen-bradley-controllogix-1756",
    reasonCode: "unverified_neon_export_missing_pdf_sha256",
    summary:
      "This legacy generated index originated from an unhashed public table export without SHA-256 OEM PDF verification and is held under verification quarantine until clean-room re-extraction.",
  },
  "powerflex-700": {
    slug: "powerflex-700",
    reasonCode: "unverified_neon_export_missing_pdf_sha256",
    summary:
      "This legacy generated index originated from an unhashed public table export without SHA-256 OEM PDF verification and is held under verification quarantine until clean-room re-extraction from Rockwell 20B-UM002.",
  },
  "siemens-s7-1200": {
    slug: "siemens-s7-1200",
    reasonCode: "zero_verified_faults_non_fault_and_corrupt_page",
    summary:
      "This generated S7-1200 entry contained 59 non-fault parameter/instruction rows and 1 corrupted page citation (p. 04) with zero verified PLC fault codes, and is held under verification quarantine.",
  },
});

/**
 * Equipment guides verified directly against primary OEM PDFs or manual-verified
 * truth-pinned packs (drive-commander.test.ts).
 */
export const PRIMARY_PDF_VERIFIED_SLUGS: ReadonlySet<string> = new Set([
  "powerflex-755",
  "durapulse-gs10",
  "siemens-sinamics-g120",
  "abb-acs580",
  "powerflex-40",
]);

const NON_FAULT_TYPES = new Set(["parameter", "specification", "safety caution"]);
const PLACEHOLDER_FAULT_NAMES = /^(?:no fault|none|reserved|n\/a|unknown|spare)$/i;

export function getGuideQuarantineInfo(slug: string): QuarantinedGuideInfo | null {
  return QUARANTINED_PACK_GUIDES[slug] ?? null;
}

export function isGuideQuarantined(slug: string): boolean {
  return Object.prototype.hasOwnProperty.call(QUARANTINED_PACK_GUIDES, slug);
}

function escapeRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isCorruptedPageRef(pageRef: string): boolean {
  const trimmed = pageRef.trim();
  if (!trimmed || !/[1-9]/.test(trimmed)) return true;
  // Leading-zero page refs like "p. 04" come from corrupted footer/section-number parses (e.g. S7-1200 p. 581 -> "p. 04")
  if (/\bp\.?\s*0\d+\b/i.test(trimmed)) return true;
  return false;
}

function isCircularFaultName(code: string, name: string): boolean {
  const cleanCode = code.trim();
  const cleanName = name.trim();
  if (!cleanCode || !cleanName) return true;
  const re = new RegExp(`^(?:fault|error|alarm)\\s+${escapeRegex(cleanCode)}$`, "i");
  return re.test(cleanName);
}

export interface FaultClassification {
  readonly disposition: FaultDisposition;
  readonly verificationTier: FaultVerificationTier | null;
  readonly reason: string | null;
}

/**
 * Classifies a single fault entry from any published EquipmentGuide.
 */
export function classifyFaultEntry(guide: EquipmentGuide, fault: FaultEntry): FaultClassification {
  // 1. Hand-crafted focused fault guides are always Primary OEM PDF verified.
  if (guide.kind === "fault") {
    return { disposition: "verified_primary_pdf", verificationTier: "primary_pdf", reason: null };
  }

  // 2. Quarantined legacy guides are rejected before row inspection.
  const qInfo = getGuideQuarantineInfo(guide.slug);
  if (qInfo) {
    return { disposition: "quarantined_guide", verificationTier: null, reason: qInfo.reasonCode };
  }

  // 3. Non-fault rows (Parameters, Specifications, Safety Cautions) never belong in Fault Lookup.
  const ftLower = fault.faultType.trim().toLowerCase();
  if (NON_FAULT_TYPES.has(ftLower)) {
    return { disposition: "excluded_non_fault", verificationTier: null, reason: `non_fault_type:${ftLower}` };
  }

  // 4. Row-level hygiene gate applies to ALL non-focused guides (including truth-pinned packs).
  if (PLACEHOLDER_FAULT_NAMES.test(fault.name.trim())) {
    return { disposition: "quarantined_row", verificationTier: null, reason: "placeholder_fault_name" };
  }
  if (isCircularFaultName(fault.code, fault.name)) {
    return { disposition: "quarantined_row", verificationTier: null, reason: "circular_fault_name" };
  }
  if (isCorruptedPageRef(fault.pageRef)) {
    return { disposition: "quarantined_row", verificationTier: null, reason: `corrupted_page_ref:${fault.pageRef}` };
  }

  // 5. Primary PDF-verified flagship & truth-pinned guides.
  if (PRIMARY_PDF_VERIFIED_SLUGS.has(guide.slug)) {
    return { disposition: "verified_primary_pdf", verificationTier: "primary_pdf", reason: null };
  }

  return { disposition: "verified_sha256_pack", verificationTier: "sha256_pack", reason: null };
}

export interface FaultCatalogAuditSummary {
  readonly totalInputRows: number;
  readonly verifiedPrimaryPdf: number;
  readonly verifiedSha256Pack: number;
  readonly totalPublicVerified: number;
  readonly excludedNonFault: number;
  readonly quarantinedGuideRows: number;
  readonly quarantinedRowDefects: number;
  readonly quarantinedGuideSlugs: readonly string[];
}

export function auditPublishedFaultCatalog(guides: readonly EquipmentGuide[]): FaultCatalogAuditSummary {
  let totalInputRows = 0;
  let verifiedPrimaryPdf = 0;
  let verifiedSha256Pack = 0;
  let excludedNonFault = 0;
  let quarantinedGuideRows = 0;
  let quarantinedRowDefects = 0;

  for (const guide of guides) {
    for (const fault of guide.faults) {
      totalInputRows += 1;
      const cls = classifyFaultEntry(guide, fault);
      switch (cls.disposition) {
        case "verified_primary_pdf":
          verifiedPrimaryPdf += 1;
          break;
        case "verified_sha256_pack":
          verifiedSha256Pack += 1;
          break;
        case "excluded_non_fault":
          excludedNonFault += 1;
          break;
        case "quarantined_guide":
          quarantinedGuideRows += 1;
          break;
        case "quarantined_row":
          quarantinedRowDefects += 1;
          break;
      }
    }
  }

  return {
    totalInputRows,
    verifiedPrimaryPdf,
    verifiedSha256Pack,
    totalPublicVerified: verifiedPrimaryPdf + verifiedSha256Pack,
    excludedNonFault,
    quarantinedGuideRows,
    quarantinedRowDefects,
    quarantinedGuideSlugs: Object.keys(QUARANTINED_PACK_GUIDES),
  };
}
