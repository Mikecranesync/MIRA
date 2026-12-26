/**
 * Canonical Typed Rosetta Stone Crosswalk Semantics.
 *
 * Explicitly distinguishes conceptual equivalence (`functional_similarity`),
 * parameter-to-parameter mapping (`parameter_correspondence`), and verified
 * physical/electrical drop-in compatibility (`validated_replacement_compatible`).
 * Always defaults `validated_replacement_compatible: false` with an explicit
 * non-interchangeability notice unless complete verification metadata exists.
 */

export type CrosswalkRelationshipType =
  | "functional_similarity"
  | "parameter_correspondence"
  | "validated_replacement_compatible";

export const DEFAULT_CROSSWALK_REPLACEMENT_WARNING =
  "Functional/parameter equivalent ONLY — NOT a validated drop-in physical/electrical " +
  "replacement without verifying voltage, FLA, SCCR, frame, I/O, and safety ratings.";

export interface CrosswalkVerificationMetadata {
  verification_record_id?: string;
  verified_electrical?: boolean;
  verified_mechanical?: boolean;
  verified_frame?: boolean;
  verified_safety?: boolean;
}

export interface CrosswalkSemantics {
  relationship_type: CrosswalkRelationshipType;
  validated_replacement_compatible: boolean;
  replacement_warning: string;
  scaling_caveats: string[];
}

const UNIT_MENTION_RE =
  /(?<![A-Za-z0-9])(%|°\s*[cf]|percent|a(?:mps?|rms)?|v(?:ac|dc)?|hz|khz|rpm|s(?:ec(?:onds?)?)?|ms|min|kw|hp|bar|psi)(?![A-Za-z0-9])/gi;

function extractFactUnits(facts: Record<string, unknown>, title: string): string[] {
  const blobs = [
    ...["unit", "units", "default", "default_value", "range", "setting_range", "scaling"].map((k) =>
      typeof facts[k] === "string" || typeof facts[k] === "number" ? String(facts[k]) : "",
    ),
    title,
  ];
  const seen = new Set<string>();
  const units: string[] = [];
  for (const blob of blobs) {
    if (!blob) continue;
    for (const match of blob.matchAll(UNIT_MENTION_RE)) {
      let u = match[1].toLowerCase().replace(/\s+/g, "");
      if (u === "percent") u = "%";
      else if (u === "amp" || u === "amps" || u === "arms") u = "a";
      else if (u === "sec" || u === "second" || u === "seconds") u = "s";
      if (!seen.has(u)) {
        seen.add(u);
        units.push(u);
      }
    }
  }
  return units;
}

export function isValidatedReplacementCompatible(
  meta?: CrosswalkVerificationMetadata | null,
): boolean {
  if (!meta) return false;
  const recId =
    typeof meta.verification_record_id === "string" ? meta.verification_record_id.trim() : "";
  return Boolean(
    recId &&
      meta.verified_electrical === true &&
      meta.verified_mechanical === true &&
      meta.verified_frame === true &&
      meta.verified_safety === true,
  );
}

/**
 * Attach canonical Typed Rosetta Stone semantics to a crosswalk pair.
 * Always defaults `validated_replacement_compatible: false` with an explicit
 * non-interchangeability notice unless complete electrical/mechanical/frame/
 * safety verification metadata is supplied.
 */
export function classifyCrosswalkPairSemantics(
  pair: {
    concept_id: string;
    kind: string;
    source: { title?: string; structured_facts?: Record<string, unknown> };
    target: { title?: string; structured_facts?: Record<string, unknown> };
  },
  verification?: CrosswalkVerificationMetadata | null,
): CrosswalkSemantics {
  const kindNorm = pair.kind.trim().toLowerCase();
  const conceptNorm = pair.concept_id.trim().toLowerCase();
  const isParam = kindNorm === "parameter" || conceptNorm.startsWith("param:");
  const validated = isValidatedReplacementCompatible(verification);

  const relationship_type: CrosswalkRelationshipType = validated
    ? "validated_replacement_compatible"
    : isParam
      ? "parameter_correspondence"
      : "functional_similarity";

  const replacement_warning = validated ? "" : DEFAULT_CROSSWALK_REPLACEMENT_WARNING;
  const scaling_caveats: string[] = [];

  if (isParam) {
    const srcFacts = pair.source.structured_facts ?? {};
    const tgtFacts = pair.target.structured_facts ?? {};
    const srcUnits = extractFactUnits(srcFacts, pair.source.title ?? "");
    const tgtUnits = extractFactUnits(tgtFacts, pair.target.title ?? "");
    if (
      srcUnits.length > 0 &&
      tgtUnits.length > 0 &&
      (srcUnits.length !== tgtUnits.length || srcUnits.some((u) => !tgtUnits.includes(u)))
    ) {
      scaling_caveats.push(
        `Unit/scaling difference detected: source uses [${srcUnits.join(", ")}] vs target uses [${tgtUnits.join(", ")}]; convert values explicitly before commissioning.`,
      );
    }
    const srcDef = String(srcFacts.default_value ?? srcFacts.default ?? "").trim();
    const tgtDef = String(tgtFacts.default_value ?? tgtFacts.default ?? "").trim();
    if (srcDef && tgtDef && srcDef.toLowerCase() !== tgtDef.toLowerCase()) {
      scaling_caveats.push(
        `Factory default differs: source default="${srcDef}" vs target default="${tgtDef}".`,
      );
    }
    const srcRange = String(srcFacts.setting_range ?? srcFacts.range ?? "").trim();
    const tgtRange = String(tgtFacts.setting_range ?? tgtFacts.range ?? "").trim();
    if (srcRange && tgtRange && srcRange.toLowerCase() !== tgtRange.toLowerCase()) {
      scaling_caveats.push(
        `Setting range differs: source range="${srcRange}" vs target range="${tgtRange}".`,
      );
    }
    if (scaling_caveats.length === 0) {
      scaling_caveats.push(
        "Verify parameter units, decimal scaling, min/max range, and factory default in both OEM manuals.",
      );
    }
  }

  return {
    relationship_type,
    validated_replacement_compatible: validated,
    replacement_warning,
    scaling_caveats,
  };
}
