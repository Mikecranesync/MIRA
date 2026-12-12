// Workstream B (PRD §8.2): /api/health must report the EFFECTIVE, non-secret
// retrieval-approval gate so the beta gate and the production probe can assert
// they run against the production gate rather than a compose default.
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@/capabilities/auth-schema",()=>({assertAuthMigrationReady:vi.fn(async()=>undefined)}));
import { admitCv101Turn, bookCv101ProviderAttempt, resetCv101TurnsForTests, signCv101GrantProof, withCv101SpendScope } from "@/capabilities/cv101-frozen-spend";
import { GET } from "../route";

const saved = { ...process.env };

afterEach(() => {
  process.env = { ...saved };
});

describe("GET /api/health approvedRetrievalEnforced", () => {
  it("is true only when MIRA_ENFORCE_APPROVED_RETRIEVAL is exactly 'true'", async () => {
    process.env.NEON_DATABASE_URL = "postgres://x";
    process.env.INGEST_URL = "http://ingest";
    for (const [value, expected] of [
      ["true", true],
      ["false", false],
      ["1", false],
      [undefined, false],
    ] as const) {
      if (value === undefined) delete process.env.MIRA_ENFORCE_APPROVED_RETRIEVAL;
      else process.env.MIRA_ENFORCE_APPROVED_RETRIEVAL = value;
      const body = await (await GET()).json();
      expect(body.status).toBe("ok");
      expect(body.approvedRetrievalEnforced).toBe(expected);
    }
  });

  it("exposes no secret values", async () => {
    process.env.NEON_DATABASE_URL = "postgres://user:hunter2@host/db";
    process.env.INGEST_URL = "http://ingest";
    process.env.MIRA_ENFORCE_APPROVED_RETRIEVAL = "true";
    const text = JSON.stringify(await (await GET()).json());
    expect(text).not.toContain("hunter2");
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(
      [
        "approvedRetrievalEnforced",
        "builtAt",
        "deploymentGeneration",
        "gitSha",
        "inferenceFingerprint",
        "service",
        "status",
        "telemetry",
        "ts",
        "version",
      ],
    );
  });

  // #4507 — runtime identity for the Stranger Walk (F1/F2 of #4461).
  describe("runtime identity", () => {
    it("reports one deploymentGeneration for the life of the process", async () => {
      process.env.NEON_DATABASE_URL = "postgres://x";
      process.env.INGEST_URL = "http://ingest";
      const a = await (await GET()).json();
      const b = await (await GET()).json();
      expect(typeof a.deploymentGeneration).toBe("string");
      expect(a.deploymentGeneration.length).toBeGreaterThanOrEqual(20);
      expect(b.deploymentGeneration).toBe(a.deploymentGeneration);
    });

    it("reports the effective cascade as a hash plus summary, and no provider secret", async () => {
      process.env.NEON_DATABASE_URL = "postgres://x";
      process.env.INGEST_URL = "http://ingest";
      process.env.MIRA_CANONICAL_SEAM = "1";
      process.env.OPENAI_API_KEY = "sk-test-hunter5";
      process.env.OPENAI_MODEL = "gpt-5.4-mini";
      const body = await (await GET()).json();
      expect(body.inferenceFingerprint.hash).toMatch(/^[0-9a-f]{16}$/);
      expect(body.inferenceFingerprint.summary.providers[0]).toEqual({
        name: "OpenAI",
        model: "gpt-5.4-mini",
        pricePerMtok: { input: 0.75, cached_input: 0.075, output: 4.5 },
      });
      expect(JSON.stringify(body)).not.toContain("hunter5");
    });

    it("changes the fingerprint when the serving model changes, without a redeploy", async () => {
      process.env.NEON_DATABASE_URL = "postgres://x";
      process.env.INGEST_URL = "http://ingest";
      process.env.MIRA_CANONICAL_SEAM = "1";
      process.env.OPENAI_API_KEY = "sk-test-not-a-real-key";
      process.env.OPENAI_MODEL = "gpt-5.4-mini";
      const before = await (await GET()).json();
      process.env.OPENAI_MODEL = "gpt-5.4";
      const after = await (await GET()).json();
      expect(after.inferenceFingerprint.hash).not.toBe(before.inferenceFingerprint.hash);
      expect(after.deploymentGeneration).toBe(before.deploymentGeneration);
    });
  });

  it("publishes CV-101 spend counters only for the approved staging grant", async () => {
    process.env.NEON_DATABASE_URL = "postgres://x";
    process.env.INGEST_URL = "http://ingest";
    resetCv101TurnsForTests();
    try {
      process.env.OTEL_RESOURCE_ATTRIBUTES = "deployment.environment.name=staging";
      delete process.env.MIRA_CV101_SPEND_GRANT;
      expect(await (await GET()).json()).not.toHaveProperty("cv101AvailableTurns");
      process.env.MIRA_CV101_SPEND_GRANT = "grant-7258172175";
      delete process.env.MIRA_CV101_SPEND_PROOF_KEY;
      process.env.NOTEBOOK_LIVING_SHEET = "0";
      expect(await (await GET()).json()).not.toHaveProperty("cv101AvailableTurns");
      process.env.NOTEBOOK_LIVING_SHEET = "1";
      process.env.NOTEBOOK_ENERGIZED_HARD_STOP = "0";
      expect(await (await GET()).json()).not.toHaveProperty("cv101AvailableTurns");
      process.env.NOTEBOOK_ENERGIZED_HARD_STOP = "1";
      process.env.MIRA_CANONICAL_SEAM = "1";
      process.env.OPENAI_API_KEY = "sk-test-not-a-real-key";
      process.env.OPENAI_MODEL = "gpt-5.4-mini";
      expect(await (await GET()).json()).not.toHaveProperty("cv101AvailableTurns");
      process.env.MIRA_CV101_SPEND_PROOF_KEY = "ab".repeat(32);
      const start = await (await GET()).json();
      expect(start).toMatchObject({ cv101AvailableTurns: 8, cv101BookedMicros: 0, cv101NoCallViolations: 0 });
      expect(JSON.stringify(start)).not.toContain(process.env.MIRA_CV101_SPEND_PROOF_KEY);
      expect(start.inferenceFingerprint.summary.cv101FrozenSpend).toEqual({
        runId: "grant-7258172175", fundedChat: true, signedReservation: true, turns: 8, paidTurns: 6, limitMicros: 1_150_000, microsPerTurn: 191_666,
        zeroCostSteps: ["S5b-caution", "S12-recall"],
      });

      withCv101SpendScope(start.deploymentGeneration, () => {
        expect(admitCv101Turn("strangerwalk-cv101-grant-7258172175@factorylm.com", start.deploymentGeneration, "What is the listed contact rating?", true)).toBeNull();
        expect(bookCv101ProviderAttempt({ name: "Jev", model: "jev-1.13.0" }, 65_536, 0)).toBe(true);
      }, signCv101GrantProof(Buffer.from("ab".repeat(32), "hex"), start.deploymentGeneration, 123));
      const active = await (await GET()).json();
      expect(active).toMatchObject({ cv101AvailableTurns: 7, cv101BookedMicros: 2753 });
      expect(active.inferenceFingerprint.hash).toBe(start.inferenceFingerprint.hash);

      process.env.OTEL_RESOURCE_ATTRIBUTES = "deployment.environment.name=production";
      const production = await (await GET()).json();
      expect(production).not.toHaveProperty("cv101AvailableTurns");
      expect(production).not.toHaveProperty("cv101BookedMicros");
      expect(production.inferenceFingerprint.summary).not.toHaveProperty("cv101FrozenSpend");
    } finally {
      resetCv101TurnsForTests();
    }
  });

  describe("telemetry", () => {
    it("reports disabled with no exporter/endpoint when OTEL_EXPORTER_OTLP_ENDPOINT is unset", async () => {
      process.env.NEON_DATABASE_URL = "postgres://x";
      process.env.INGEST_URL = "http://ingest";
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
      const body = await (await GET()).json();
      expect(body.telemetry).toEqual({
        tracing: "disabled",
        exporter: null,
        environment: "unknown",
        contentCapture: false,
      });
    });

    it("reports enabled + otlp-http, environment, and content-capture flag when configured", async () => {
      process.env.NEON_DATABASE_URL = "postgres://x";
      process.env.INGEST_URL = "http://ingest";
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "https://collector.example.com/v1/traces";
      process.env.OTEL_RESOURCE_ATTRIBUTES = "deployment.environment.name=staging";
      process.env.MIRA_OTEL_CAPTURE_CONTENT = "1";
      const body = await (await GET()).json();
      expect(body.telemetry).toEqual({
        tracing: "enabled",
        exporter: "otlp-http",
        environment: "staging",
        contentCapture: true,
      });
      const text = JSON.stringify(body);
      expect(text).not.toContain("collector.example.com");
    });
  });
});
