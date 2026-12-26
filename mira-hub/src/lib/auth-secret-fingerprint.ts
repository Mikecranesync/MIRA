import { createHash } from "node:crypto";

export type AuthSecretSource = "AUTH_SECRET" | "NEXTAUTH_SECRET" | "missing";

export interface AuthSecretFingerprint {
  service: "mira-hub";
  component: "auth";
  event: "auth.secret_fingerprint";
  source: AuthSecretSource;
  sha256_prefix: string | null;
}

const SHA256_PREFIX_LENGTH = 8;

/**
 * Compute an irreversible 8-hex SHA-256 fingerprint of the active NextAuth
 * signing secret without ever exposing raw secret characters.
 *
 * Precedence and truthiness match `mira-hub/src/auth.ts`
 * (`process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET`) and
 * `mira-hub/src/lib/session.ts` verbatim: any non-empty string is hashed as-is
 * (untrimmed UTF-8) because NextAuth, `session.ts`, and `middleware.ts` feed
 * the raw string directly into HKDF without trimming. Leaving whitespace
 * untrimmed ensures accidental leading/trailing whitespace or newlines produce
 * a distinct fingerprint instead of masking secret drift.
 */
export function buildAuthSecretFingerprint(
  env: Record<string, string | undefined> = process.env,
): AuthSecretFingerprint {
  const authSecret = typeof env?.AUTH_SECRET === "string" ? env.AUTH_SECRET : "";
  const nextAuthSecret = typeof env?.NEXTAUTH_SECRET === "string" ? env.NEXTAUTH_SECRET : "";

  let source: AuthSecretSource = "missing";
  let activeSecret = "";
  if (authSecret.length > 0) {
    source = "AUTH_SECRET";
    activeSecret = authSecret;
  } else if (nextAuthSecret.length > 0) {
    source = "NEXTAUTH_SECRET";
    activeSecret = nextAuthSecret;
  }

  const sha256_prefix =
    activeSecret.length > 0
      ? createHash("sha256")
          .update(activeSecret, "utf8")
          .digest("hex")
          .slice(0, SHA256_PREFIX_LENGTH)
      : null;

  return {
    service: "mira-hub",
    component: "auth",
    event: "auth.secret_fingerprint",
    source,
    sha256_prefix,
  };
}

/**
 * Emit the structured JSON startup fingerprint once during Node.js boot.
 * Never throws so diagnostic logging can never prevent container startup.
 */
export function logAuthSecretFingerprint(
  env: Record<string, string | undefined> = process.env,
  writeLine?: (line: string) => void,
): AuthSecretFingerprint | null {
  try {
    const payload = buildAuthSecretFingerprint(env);
    const line = JSON.stringify(payload);
    if (writeLine) {
      writeLine(line);
    } else {
      console.log(line);
    }
    return payload;
  } catch {
    return null;
  }
}
