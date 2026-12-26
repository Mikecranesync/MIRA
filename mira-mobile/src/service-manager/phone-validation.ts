/**
 * Strict E.164 international phone validation & offline-safe launch guard
 * (Spec §2.1, §3, ADR-0041).
 *
 * - Normalizes presentation separators (spaces, hyphens, parentheses, dots).
 * - Rejects URI schemes (tel:, sip:, http:, etc.), extensions (ext, x),
 *   DTMF pauses (, ;), USSD codes (*, #), missing leading '+', zero country
 *   prefix (+0...), and digit counts outside [7, 15].
 * - Distinguishes syntax validity from reachability.
 * - Blocks known public/procedural MIRA voice DIDs and external companion URLs
 *   during unresolved holds or unverified continuity.
 */

export type PhoneValidationErrorCode =
  | "EMPTY"
  | "SCHEME_REJECTED"
  | "USSD_OR_DTMF_REJECTED"
  | "EXTENSION_REJECTED"
  | "MISSING_PLUS_PREFIX"
  | "ZERO_COUNTRY_PREFIX"
  | "INVALID_CHARACTERS"
  | "TOO_SHORT"
  | "TOO_LONG";

export interface PhoneValidationResult {
  readonly valid: boolean;
  /** Canonical E.164 string (e.g. "+15551234567") when valid, else null. */
  readonly normalizedE164: string | null;
  readonly errorCode: PhoneValidationErrorCode | null;
  readonly errorMessage: string | null;
  /** Always explicit: syntax validity never proves carrier/line reachability. */
  readonly reachabilityNote: string;
}

const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:/i;
const USSD_OR_DTMF_PATTERN = /[*#,;]/;
const EXTENSION_PATTERN = /(?:^|[\s.-])(?:ext\.?|x)\s*\d*/i;
const PRESENTATION_SEPARATORS = /[\s().-]+/g;

export function validateE164Phone(rawInput: string): PhoneValidationResult {
  const trimmed = rawInput.trim();
  const reachabilityNote = "Format check only — does not verify carrier reachability.";

  if (!trimmed) {
    return {
      valid: false,
      normalizedE164: null,
      errorCode: "EMPTY",
      errorMessage: "Enter an international phone number starting with +.",
      reachabilityNote,
    };
  }

  if (SCHEME_PATTERN.test(trimmed)) {
    return {
      valid: false,
      normalizedE164: null,
      errorCode: "SCHEME_REJECTED",
      errorMessage: "Remove URI schemes like tel: or sip: — enter digits with + prefix only.",
      reachabilityNote,
    };
  }

  if (USSD_OR_DTMF_PATTERN.test(trimmed)) {
    return {
      valid: false,
      normalizedE164: null,
      errorCode: "USSD_OR_DTMF_REJECTED",
      errorMessage: "USSD codes (*, #) and dial pauses (, ;) are not allowed.",
      reachabilityNote,
    };
  }

  if (EXTENSION_PATTERN.test(trimmed)) {
    return {
      valid: false,
      normalizedE164: null,
      errorCode: "EXTENSION_REJECTED",
      errorMessage: "Phone extensions (ext / x) are not allowed.",
      reachabilityNote,
    };
  }

  if (!trimmed.startsWith("+")) {
    return {
      valid: false,
      normalizedE164: null,
      errorCode: "MISSING_PLUS_PREFIX",
      errorMessage: "Include a leading + and country code (for example +1 555 010 1234).",
      reachabilityNote,
    };
  }

  const stripped = "+" + trimmed.slice(1).replace(PRESENTATION_SEPARATORS, "");

  if (!/^\+\d+$/.test(stripped)) {
    return {
      valid: false,
      normalizedE164: null,
      errorCode: "INVALID_CHARACTERS",
      errorMessage: "Only digits and standard separators (spaces, hyphens, parentheses) are allowed.",
      reachabilityNote,
    };
  }

  const digits = stripped.slice(1);
  if (digits.startsWith("0")) {
    return {
      valid: false,
      normalizedE164: null,
      errorCode: "ZERO_COUNTRY_PREFIX",
      errorMessage: "Country code must start with a nonzero digit (1–9).",
      reachabilityNote,
    };
  }

  if (digits.length < 7) {
    return {
      valid: false,
      normalizedE164: null,
      errorCode: "TOO_SHORT",
      errorMessage: "Phone number must contain at least 7 digits.",
      reachabilityNote,
    };
  }

  if (digits.length > 15) {
    return {
      valid: false,
      normalizedE164: null,
      errorCode: "TOO_LONG",
      errorMessage: "E.164 phone numbers may contain at most 15 digits.",
      reachabilityNote,
    };
  }

  return {
    valid: true,
    normalizedE164: stripped,
    errorCode: null,
    errorMessage: null,
    reachabilityNote,
  };
}

/**
 * Signed offline-safe destination policy: known public/procedural MIRA voice DIDs
 * that MUST be blocked from app-originated dialer fallback during unresolved holds
 * or unverified continuity (Spec §3 "Fallback and rollback hold continuity").
 */
export interface OfflineSafeDestinationPolicy {
  readonly blockedPublicVoiceDids: readonly string[];
  readonly blockedCompanionHosts: readonly string[];
}

export const DEFAULT_OFFLINE_SAFE_POLICY: OfflineSafeDestinationPolicy = {
  blockedPublicVoiceDids: [
    "+18005550199", // placeholder known public MIRA voice DID fixture
  ],
  blockedCompanionHosts: ["voice.factorylm.com"],
};

export function isBlockedPublicVoiceDestination(
  rawPhone: string,
  policy: OfflineSafeDestinationPolicy = DEFAULT_OFFLINE_SAFE_POLICY,
): boolean {
  const parsed = validateE164Phone(rawPhone);
  if (!parsed.valid || !parsed.normalizedE164) return false;
  return policy.blockedPublicVoiceDids.includes(parsed.normalizedE164);
}

export function isBlockedExternalCompanionUrl(
  rawUrl: string,
  policy: OfflineSafeDestinationPolicy = DEFAULT_OFFLINE_SAFE_POLICY,
): boolean {
  try {
    const u = new URL(rawUrl);
    if (policy.blockedCompanionHosts.includes(u.hostname.toLowerCase())) {
      return u.pathname.startsWith("/companion");
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Builds a safe `tel:` href for system dialer handoff (never CALL_PHONE,
 * never routed to Twilio). Returns null if invalid or blocked by offline hold guard.
 */
export function buildSafeTelHref(
  rawPhone: string,
  opts: {
    readonly enforceHoldGuard: boolean;
    readonly policy?: OfflineSafeDestinationPolicy;
  },
): string | null {
  const parsed = validateE164Phone(rawPhone);
  if (!parsed.valid || !parsed.normalizedE164) return null;
  if (
    opts.enforceHoldGuard &&
    isBlockedPublicVoiceDestination(parsed.normalizedE164, opts.policy)
  ) {
    return null;
  }
  return `tel:${parsed.normalizedE164}`;
}
