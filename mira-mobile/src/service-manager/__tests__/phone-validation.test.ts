import { describe, expect, it } from "vitest";
import {
  buildSafeTelHref,
  isBlockedExternalCompanionUrl,
  isBlockedPublicVoiceDestination,
  validateE164Phone,
} from "../phone-validation";

describe("validateE164Phone & offline-safe launch guard", () => {
  it("normalizes presentation separators for valid international E.164 numbers", () => {
    const res = validateE164Phone("+1 (555) 234-5678");
    expect(res.valid).toBe(true);
    expect(res.normalizedE164).toBe("+15552345678");
    expect(res.errorCode).toBeNull();
    expect(res.reachabilityNote).toContain("does not verify carrier reachability");
  });

  it("accepts 7-to-15 digit international numbers", () => {
    expect(validateE164Phone("+44 20 7946 0958").normalizedE164).toBe("+442079460958");
    expect(validateE164Phone("+1234567").valid).toBe(true);
    expect(validateE164Phone("+123456789012345").valid).toBe(true);
  });

  it("rejects URI schemes, extensions, pauses, USSD, missing +, zero country prefix, and bad lengths", () => {
    expect(validateE164Phone("tel:+15551234567").errorCode).toBe("SCHEME_REJECTED");
    expect(validateE164Phone("sip:manager@factorylm.com").errorCode).toBe("SCHEME_REJECTED");
    expect(validateE164Phone("javascript:alert(1)").errorCode).toBe("SCHEME_REJECTED");
    expect(validateE164Phone("+15551234567 ext 201").errorCode).toBe("EXTENSION_REJECTED");
    expect(validateE164Phone("+15551234567 x42").errorCode).toBe("EXTENSION_REJECTED");
    expect(validateE164Phone("+15551234567,999").errorCode).toBe("USSD_OR_DTMF_REJECTED");
    expect(validateE164Phone("+15551234567;123").errorCode).toBe("USSD_OR_DTMF_REJECTED");
    expect(validateE164Phone("*#06#").errorCode).toBe("USSD_OR_DTMF_REJECTED");
    expect(validateE164Phone("15551234567").errorCode).toBe("MISSING_PLUS_PREFIX");
    expect(validateE164Phone("+0123456789").errorCode).toBe("ZERO_COUNTRY_PREFIX");
    expect(validateE164Phone("+123456").errorCode).toBe("TOO_SHORT");
    expect(validateE164Phone("+1234567890123456").errorCode).toBe("TOO_LONG");
  });

  it("blocks known public MIRA voice DIDs and companion URLs under hold guard while allowing verified human destinations", () => {
    expect(isBlockedPublicVoiceDestination("+1 (800) 555-0199")).toBe(true);
    expect(isBlockedPublicVoiceDestination("+1 (555) 010-2222")).toBe(false);

    expect(
      buildSafeTelHref("+1 (800) 555-0199", { enforceHoldGuard: true }),
    ).toBeNull();
    expect(
      buildSafeTelHref("+1 (555) 010-2222", { enforceHoldGuard: true }),
    ).toBe("tel:+15550102222");

    expect(
      isBlockedExternalCompanionUrl("https://voice.factorylm.com/companion/join"),
    ).toBe(true);
    expect(
      isBlockedExternalCompanionUrl("https://app.factorylm.com/docs/manual.pdf"),
    ).toBe(false);
  });
});
