// MIRA Voice Companion URL helpers (ADR-0034 compliant: external system browser only,
// HTTPS-only origin, zero ?t= URL tokens, zero hardcoded private numbers or hosts).

export const VOICE_COMPANION_URL_KEY = "flm.voice.companionUrl.v1";
export const DEFAULT_VOICE_COMPANION_BASE_URL = "https://voice.factorylm.com";

/**
 * Validate and normalize a MIRA Voice Companion base URL.
 * Returns a clean `https://host[:port][/prefix]` base URL with no trailing slash,
 * no query string (forbidding `?t=` tokens), no fragment, and no embedded credentials,
 * or `null` if invalid.
 */
export function normalizeVoiceCompanionBaseUrl(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;
  if (parsed.username || parsed.password) return null;
  // Strip trailing slashes, query parameters (?t=...), and hash fragments.
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  // Strip accidental /companion/join or /companion/join-reader suffix if pasted directly.
  const basePath = cleanPath.replace(/\/companion\/join(?:-reader)?$/i, "");
  return `${parsed.origin}${basePath}`;
}

export function buildVoiceCompanionJoinUrl(baseUrl: string): string | null {
  const clean = normalizeVoiceCompanionBaseUrl(baseUrl);
  return clean ? `${clean}/companion/join` : null;
}

export function buildVoiceCompanionReaderUrl(baseUrl: string): string | null {
  const clean = normalizeVoiceCompanionBaseUrl(baseUrl);
  return clean ? `${clean}/companion/join-reader` : null;
}

/**
 * Validate an optional configured hotline phone number for `tel:` links.
 * Returns a safe `tel:+...` href or null when unconfigured / invalid.
 */
export function sanitizeVoicePhoneHref(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/[\s().-]/g, "");
  if (!/^\+?\d{7,15}$/.test(normalized)) return null;
  return `tel:${normalized}`;
}

export function getDefaultVoiceCompanionBaseUrl(): string | null {
  const envVal = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
    ?.VITE_MIRA_VOICE_BASE_URL;
  return normalizeVoiceCompanionBaseUrl(envVal) ?? DEFAULT_VOICE_COMPANION_BASE_URL;
}

export function getConfiguredVoiceHotline(): { display: string; href: string } | null {
  const envVal = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
    ?.VITE_MIRA_VOICE_PHONE;
  const href = sanitizeVoicePhoneHref(envVal);
  if (!href || !envVal) return null;
  return { display: envVal.trim(), href };
}
