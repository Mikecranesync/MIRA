/**
 * Deliberate Failure-Injection Mutation Proof for the Permanent Customer-Journey
 * Acceptance Suite (#5232).
 *
 * Proves that EVERY mandatory customer outcome gate passes on valid evidence and
 * FAILS CLOSED when each broken outcome or loophole is deliberately injected.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertAllowedNetworkUrl,
  assertDeployedIdentity,
  assertIngestionAndCitationGrounding,
  assertLogoutAndWorkRecovery,
  assertNoSecretsInArtifact,
  assertStagingOrigins,
  assertSubscriptionLifecycle,
  assertWizardStabilityAndNameCleanup,
  extractVerifiedLinkFromEmail,
  requireMandatoryJourneyConfig,
  resolveStagingAlias,
  sanitizeEvidence,
  type IngestionAndCitationEvidence,
  type LogoutAndRecoveryEvidence,
  type PlanEntitlementSnapshot,
  type SubscriptionLifecycleEvidence,
  type WizardEvidence,
} from "../../../tests/e2e/customer-journey-guards";

const SHA_A = "c1351f8f7ade6e1796069f44f7545c02e94aed12";
const SHA_B = "6132e92f7ade6e1796069f44f7545c02e94aed99";

const FREE_SNAP: PlanEntitlementSnapshot = {
  status: "approved",
  plan: "technician_free",
  entitlements: {
    tier: "technician_free",
    canAccessWorkspace: true,
    canUseMiraChat: true,
    canExportShiftReports: false,
    canInviteTeam: false,
    canManageTeam: false,
    canUseCmmsSync: false,
    canUsePlantAnalytics: false,
  },
};

const SOLO_SNAP: PlanEntitlementSnapshot = {
  status: "approved",
  plan: "solo_tech",
  entitlements: {
    tier: "solo_tech",
    canAccessWorkspace: true,
    canUseMiraChat: true,
    canExportShiftReports: true,
    canInviteTeam: false,
    canManageTeam: false,
    canUseCmmsSync: false,
    canUsePlantAnalytics: false,
  },
};

const PLANT_SNAP: PlanEntitlementSnapshot = {
  status: "approved",
  plan: "plant_team",
  entitlements: {
    tier: "plant_team",
    canAccessWorkspace: true,
    canUseMiraChat: true,
    canExportShiftReports: true,
    canInviteTeam: true,
    canManageTeam: true,
    canUseCmmsSync: true,
    canUsePlantAnalytics: true,
  },
};

describe("Customer-journey acceptance suite — deliberate failure-injection proof", () => {
  let tmpDir: string;
  let pdfPath: string;
  let photoPath: string;
  let googleStatePath: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cj-mutation-"));
    pdfPath = path.join(tmpDir, "micro810.pdf");
    photoPath = path.join(tmpDir, "nameplate.jpg");
    googleStatePath = path.join(tmpDir, "google-state.json");
    fs.writeFileSync(pdfPath, "%PDF-1.4\n");
    fs.writeFileSync(photoPath, "fake-jpg-bytes");
    fs.writeFileSync(googleStatePath, JSON.stringify({ cookies: [], origins: [] }));
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const validEnv = (): NodeJS.ProcessEnv => ({
    NODE_ENV: "test",
    WEB_URL: "https://staging.factorylm.com",
    HUB_URL: "https://app-staging.factorylm.com",
    EXPECT_WEB_GIT_SHA: SHA_A,
    EXPECT_HUB_GIT_SHA: SHA_A,
    JOURNEY_INBOX_API_URL: "https://inbox.staging.example.test/messages",
    JOURNEY_INBOX_EMAIL_DOMAIN: "inbox.staging.example.test",
    JOURNEY_MANUAL_PDF: pdfPath,
    JOURNEY_PHOTO_PATH: photoPath,
    JOURNEY_MACHINE_NAME: "Synthetic Micro810",
    JOURNEY_MACHINE_MANUFACTURER: "Allen-Bradley",
    JOURNEY_MACHINE_MODEL: "Micro810",
    JOURNEY_EXPECTED_MANUAL_TITLE: "Micro810 Programmable Controllers",
    JOURNEY_EXPECTED_PUB_NUMBER: "2080-UM001G-EN-E",
    JOURNEY_EXPECTED_TITLE_PAGES: "1,2",
    JOURNEY_FORBIDDEN_TITLE_PAGES: "38",
    JOURNEY_TROUBLESHOOTING_QUESTION: "What is the documented cause of this fault?",
    JOURNEY_EXPECTED_TROUBLESHOOTING_TEXT: "supply voltage",
    JOURNEY_EXPECTED_TROUBLESHOOTING_PAGES: "38",
    JOURNEY_GOOGLE_STORAGE_STATE: googleStatePath,
    JOURNEY_STRIPE_TEST_ENABLED: "1",
  });

  it("validates the exact staging alias destination before any redirect is followed", () => {
    const web = "https://staging.factorylm.com";
    expect(resolveStagingAlias(web, "/buy", "/pricing", 302, "/pricing").href).toBe(`${web}/pricing`);
    for (const location of [undefined, "/mira", "/pricing?unexpected=1", "https://factorylm.com/pricing"]) {
      expect(() => resolveStagingAlias(web, "/buy", "/pricing", 302, location)).toThrow(/canonical staging URL/);
    }
    expect(() => resolveStagingAlias(web, "/buy", "/pricing", 200, "/pricing")).toThrow(/canonical staging URL/);
  });

  describe("1. Zero-skip mandatory prerequisite validation & staging allowlist", () => {
    it("passes with complete staging configuration", () => {
      const cfg = requireMandatoryJourneyConfig(validEnv());
      expect(cfg.expectWebGitSha).toBe(SHA_A);
      expect(cfg.expectHubGitSha).toBe(SHA_A);
      expect(cfg.expectedTitlePages).toEqual([1, 2]);
      expect(cfg.forbiddenTitlePages).toEqual([38]);
    });

    it("MUTATION: missing EXPECT_WEB_GIT_SHA or EXPECT_HUB_GIT_SHA fails hard (never skips)", () => {
      const noWeb = validEnv();
      delete noWeb.EXPECT_WEB_GIT_SHA;
      expect(() => requireMandatoryJourneyConfig(noWeb)).toThrow(/EXPECT_WEB_GIT_SHA/);

      const noHub = validEnv();
      delete noHub.EXPECT_HUB_GIT_SHA;
      expect(() => requireMandatoryJourneyConfig(noHub)).toThrow(/EXPECT_HUB_GIT_SHA/);
    });

    it("MUTATION: missing manual PDF, photo, inbox, Google state, or Stripe test flag fails hard", () => {
      for (const key of [
        "JOURNEY_INBOX_API_URL",
        "JOURNEY_MANUAL_PDF",
        "JOURNEY_PHOTO_PATH",
        "JOURNEY_GOOGLE_STORAGE_STATE",
        "JOURNEY_STRIPE_TEST_ENABLED",
      ] as const) {
        const mutated = validEnv();
        delete mutated[key];
        expect(() => requireMandatoryJourneyConfig(mutated)).toThrow(new RegExp(key));
      }
    });

    it("MUTATION: production WEB_URL or HUB_URL is strictly refused", () => {
      expect(() => assertStagingOrigins("https://factorylm.com", "https://app-staging.factorylm.com")).toThrow(
        /FORBIDDEN PRODUCTION TARGET/,
      );
      expect(() => assertStagingOrigins("https://staging.factorylm.com", "https://app.factorylm.com")).toThrow(
        /FORBIDDEN PRODUCTION TARGET/,
      );
      expect(() => assertStagingOrigins("https://evil.example.com", "https://app-staging.factorylm.com")).toThrow(
        /strict staging allowlist/,
      );
    });

    it("MUTATION: network firewall blocks accidental production requests and live Stripe keys", () => {
      const allowed = new Set(["https://staging.factorylm.com", "https://app-staging.factorylm.com"]);
      expect(() => assertAllowedNetworkUrl("https://staging.factorylm.com/pricing", allowed)).not.toThrow();
      expect(() => assertAllowedNetworkUrl("https://checkout.stripe.com/c/pay/cs_test_123", allowed)).not.toThrow();
      expect(() => assertAllowedNetworkUrl("https://factorylm.com/api/health", allowed)).toThrow(
        /ACCIDENTAL PRODUCTION INTERACTION BLOCKED/,
      );
      expect(() => assertAllowedNetworkUrl("https://app.factorylm.com/login/", allowed)).toThrow(
        /ACCIDENTAL PRODUCTION INTERACTION BLOCKED/,
      );
      expect(() => assertAllowedNetworkUrl("https://checkout.stripe.com/c/pay/cs_live_123", allowed)).toThrow(
        /LIVE STRIPE IDENTIFIER BLOCKED/,
      );
      expect(() => assertAllowedNetworkUrl("https://untrusted.attacker.test/steal", allowed)).toThrow(
        /BLOCKED NON-ALLOWLISTED NETWORK TARGET/,
      );
    });
  });

  describe("2. Deployed Web & Hub revision identity gate", () => {
    const okWeb = { status: "ok", service: "mira-web", version: "3.500.1", gitSha: SHA_A };
    const okHub = { status: "ok", service: "mira-hub", version: "3.500.1", gitSha: SHA_A };

    it("passes when both Web and Hub SHAs match", () => {
      expect(() => assertDeployedIdentity(okWeb, okHub, SHA_A, SHA_A)).not.toThrow();
    });

    it("MUTATION: Web SHA drift or Hub SHA drift fails hard", () => {
      expect(() => assertDeployedIdentity({ ...okWeb, gitSha: SHA_B }, okHub, SHA_A, SHA_A)).toThrow(/mira-web SHA drift/);
      expect(() => assertDeployedIdentity(okWeb, { ...okHub, gitSha: SHA_B }, SHA_A, SHA_A)).toThrow(/mira-hub SHA drift/);
    });
  });

  describe("3. Email verification & magic-link extraction security", () => {
    it("extracts valid staging fragment link and produces redacted URL", () => {
      const html = '<p><a href="https://app-staging.factorylm.com/magic/#token=abc1234567890def1234">Sign in</a></p>';
      const res = extractVerifiedLinkFromEmail(html, "https://app-staging.factorylm.com", "login");
      expect(res.url).toContain("#token=abc1234567890def1234");
      expect(res.redactedUrl).toBe("https://app-staging.factorylm.com/magic/#token=[REDACTED]");
    });

    it("MUTATION: rejects link leaking token in query string or targeting production host", () => {
      const queryLeak = '<a href="https://app-staging.factorylm.com/magic/?token=abc1234567890def1234">Sign in</a>';
      expect(() => extractVerifiedLinkFromEmail(queryLeak, "https://app-staging.factorylm.com", "login")).toThrow(
        /query string/,
      );

      const prodLink = '<a href="https://app.factorylm.com/magic/#token=abc1234567890def1234">Sign in</a>';
      expect(() => extractVerifiedLinkFromEmail(prodLink, "https://app-staging.factorylm.com", "login")).toThrow(
        /No valid login link/,
      );
    });
  });

  describe("4. Project wizard stability, stale-name clearing & creation", () => {
    const goodWizard: WizardEvidence = {
      machineCount: 3,
      generalTopBeforeLoad: 120,
      generalTopAfterLoad: 120,
      nameAfterMachineSelect: "GS10",
      nameAfterSwitchBackToGeneral: "",
      createdProjectName: "QA Journey 1",
      projectCreateStatus: 201,
      createdNotebookId: "nb-123",
    };

    it("passes on stable General button, cleared stale name, and 201 project creation", () => {
      expect(() => assertWizardStabilityAndNameCleanup(goodWizard)).not.toThrow();
    });

    it("MUTATION: detects zero machines, >2px reflow, stale GS10 name, and failed creation", () => {
      expect(() => assertWizardStabilityAndNameCleanup({ ...goodWizard, machineCount: 0 })).toThrow(/machine/);
      expect(() => assertWizardStabilityAndNameCleanup({ ...goodWizard, generalTopAfterLoad: 168 })).toThrow(/REFLOW FAILURE/);
      expect(() => assertWizardStabilityAndNameCleanup({ ...goodWizard, nameAfterSwitchBackToGeneral: "GS10" })).toThrow(
        /STALE NAME FAILURE/,
      );
      expect(() => assertWizardStabilityAndNameCleanup({ ...goodWizard, projectCreateStatus: 500, createdNotebookId: null })).toThrow(
        /PERSISTENCE FAILURE/,
      );
    });
  });

  describe("5. Manual + photo ingestion, citation accuracy, viewer match & equipment record", () => {
    const goodIngest: IngestionAndCitationEvidence = {
      manualUploaded: true,
      manualUploadStatus: 201,
      manualIngestState: "chat_ready_basic",
      sourceCount: 1,
      photoUploaded: true,
      photoUploadStatus: 201,
      photoPersistedId: "photo-1",
      answerText: "The manual title is Micro810 Programmable Controllers (p. 1), publication number 2080-UM001G-EN-E (p. 2).",
      expectedManualTitle: "Micro810 Programmable Controllers",
      expectedPubNumber: "2080-UM001G-EN-E",
      expectedTitlePages: [1, 2],
      forbiddenTitlePages: [38],
      citedPages: [1, 2],
      citationViewerOpened: true,
      citationViewerPage: 1,
      citationViewerText: "User Manual — Micro810 Programmable Controllers",
      troubleshootingAnswerText: "Check fault code 0x0012 power supply voltage per troubleshooting table (p. 38).",
      troubleshootingCitedPages: [38],
      equipmentRecordPersisted: true,
      equipmentRecordId: "obs-1",
    };

    it("passes when manual, photo, title+pub citation, viewer text, troubleshooting, and record all succeed", () => {
      expect(() => assertIngestionAndCitationGrounding(goodIngest)).not.toThrow();
    });

    it("rejects misleading readiness labels, unrelated pages, and reuse of the metadata answer", () => {
      for (const manualIngestState of ["not_ready", "unindexed"]) {
        expect(() => assertIngestionAndCitationGrounding({ ...goodIngest, manualIngestState })).toThrow(/INGESTION FAILURE/);
      }
      expect(() => assertIngestionAndCitationGrounding({ ...goodIngest, citedPages: [1, 47] })).toThrow(/unsupported pages/);
      expect(() => assertIngestionAndCitationGrounding({ ...goodIngest, troubleshootingAnswerText: goodIngest.answerText })).toThrow(/TROUBLESHOOTING FAILURE/);
    });

    it("MUTATION: catches missing manual upload, missing photo, omitted title, wrong citation p.38, viewer mismatch, and missing record", () => {
      expect(() => assertIngestionAndCitationGrounding({ ...goodIngest, manualUploaded: false })).toThrow(/INGESTION FAILURE/);
      expect(() => assertIngestionAndCitationGrounding({ ...goodIngest, photoUploaded: false, photoPersistedId: null })).toThrow(
        /photo/,
      );
      expect(() =>
        assertIngestionAndCitationGrounding({
          ...goodIngest,
          answerText: "Publication number 2080-UM001G-EN-E (p. 38).",
          citedPages: [38],
        }),
      ).toThrow(/omitted expected manual title/);
      expect(() =>
        assertIngestionAndCitationGrounding({
          ...goodIngest,
          citedPages: [38],
        }),
      ).toThrow(/forbidden non-title page p\.38/);
      expect(() =>
        assertIngestionAndCitationGrounding({
          ...goodIngest,
          citationViewerPage: 38,
          citationViewerText: "Error code table F001 F002",
        }),
      ).toThrow(/CITATION VIEWER FAILURE/);
      expect(() =>
        assertIngestionAndCitationGrounding({
          ...goodIngest,
          equipmentRecordPersisted: false,
          equipmentRecordId: null,
        }),
      ).toThrow(/PERSISTENCE FAILURE/);
    });
  });

  describe("6. Stripe sandbox purchase, plan change, cancellation & revocation", () => {
    const goodSub: SubscriptionLifecycleEvidence = {
      checkoutUsedTestMode: true,
      checkoutSessionUrl: "https://checkout.stripe.com/c/pay/cs_test_a1b2c3",
      portalOpened: true,
      portalUrl: "https://billing.stripe.com/p/session/test_xyz",
      initialFree: FREE_SNAP,
      afterSoloPurchase: SOLO_SNAP,
      afterPlanChange: PLANT_SNAP,
      afterCancellation: FREE_SNAP,
      paidOnlyEndpointStatusAfterCancel: 403,
    };

    it("passes on complete sandbox purchase -> change -> cancel -> revocation lifecycle", () => {
      expect(() => assertSubscriptionLifecycle(goodSub)).not.toThrow();
    });

    it("rejects partial paid access and lingering paid capabilities after cancellation", () => {
      const badPlant = { ...PLANT_SNAP, entitlements: { ...PLANT_SNAP.entitlements, canAccessWorkspace: false } };
      expect(() => assertSubscriptionLifecycle({ ...goodSub, afterPlanChange: badPlant })).toThrow(/ENTITLEMENT FAILURE/);
      const badFree = { ...FREE_SNAP, entitlements: { ...FREE_SNAP.entitlements, canUsePlantAnalytics: true } };
      expect(() => assertSubscriptionLifecycle({ ...goodSub, afterCancellation: badFree })).toThrow(/REVOCATION FAILURE/);
    });

    it("MUTATION: catches non-test-mode checkout, missing paid upgrade, unrevoked access, and non-403 paid API", () => {
      expect(() => assertSubscriptionLifecycle({ ...goodSub, checkoutUsedTestMode: false })).toThrow(/TEST MODE/);
      expect(() => assertSubscriptionLifecycle({ ...goodSub, afterSoloPurchase: FREE_SNAP })).toThrow(/solo_tech/);
      expect(() => assertSubscriptionLifecycle({ ...goodSub, afterPlanChange: SOLO_SNAP })).toThrow(/Plant Team/);
      expect(() => assertSubscriptionLifecycle({ ...goodSub, afterCancellation: PLANT_SNAP })).toThrow(/REVOCATION FAILURE/);
      expect(() => assertSubscriptionLifecycle({ ...goodSub, paidOnlyEndpointStatusAfterCancel: 200 })).toThrow(/expected 403/);
    });
  });

  describe("7. Logout invalidation, re-login & saved-work recovery", () => {
    const goodRecovery: LogoutAndRecoveryEvidence = {
      meStatusAfterLogout: 401,
      v3RedirectedToLoginAfterLogout: true,
      meStatusAfterRelogin: 200,
      recoveredProjectVisible: true,
      recoveredManualVisible: true,
      recoveredPhotoVisible: true,
      recoveredTurnVisible: true,
      recoveredEquipmentRecordVisible: true,
    };

    it("passes when logout clears session and re-login recovers all saved artifacts", () => {
      expect(() => assertLogoutAndWorkRecovery(goodRecovery)).not.toThrow();
    });

    it("MUTATION: catches broken logout (still 200) and any missing recovered artifact", () => {
      expect(() => assertLogoutAndWorkRecovery({ ...goodRecovery, meStatusAfterLogout: 200 })).toThrow(/LOGOUT FAILURE/);
      expect(() => assertLogoutAndWorkRecovery({ ...goodRecovery, recoveredPhotoVisible: false })).toThrow(/uploaded equipment photo/);
      expect(() => assertLogoutAndWorkRecovery({ ...goodRecovery, recoveredEquipmentRecordVisible: false })).toThrow(
        /persistent equipment record/,
      );
    });
  });

  describe("8. Evidence sanitization & zero-secret enforcement", () => {
    it("redacts tokens, Stripe keys, cookies, emails, and password fields", () => {
      const dirty = {
        url: "https://app-staging.factorylm.com/magic/#token=super-secret-uuid-1234",
        header: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
        stripe: "sk_test_1234567890abcdef",
        cookie: "next-auth.session-token=raw-session-cookie-val",
        email: "tech@example.com",
        password: "MyPassword123!",
      };
      const clean = sanitizeEvidence(dirty);
      const serialized = JSON.stringify(clean);
      expect(serialized).not.toContain("super-secret-uuid-1234");
      expect(serialized).not.toContain("eyJhbGciOiJIUzI1NiJ9");
      expect(serialized).not.toContain("sk_test_1234567890abcdef");
      expect(serialized).not.toContain("raw-session-cookie-val");
      expect(serialized).not.toContain("MyPassword123!");
      expect(() => assertNoSecretsInArtifact(serialized)).not.toThrow();
    });

    it("MUTATION: assertNoSecretsInArtifact fails hard if an unredacted token leaks into an artifact", () => {
      expect(() =>
        assertNoSecretsInArtifact('{"link":"https://app-staging.factorylm.com/magic/#token=unredacted-secret-1234"}'),
      ).toThrow(/EVIDENCE SANITIZATION FAILURE/);
    });
  });
});
