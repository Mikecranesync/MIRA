import { describe, expect, it, vi } from "vitest";
import {
  evaluateLiveAnswerGrounding,
  isLiveSafetyStateQuestion,
  loadNotebookMachineMemory,
  localVerificationSnapshot,
  unavailableNotebookMachineMemory,
} from "./notebook-machine-memory";
import type { LiveSignalRow, MachineMemoryClient } from "./machine-memory";

const TENANT = "11111111-1111-1111-1111-111111111111";
const OTHER_TENANT = "22222222-2222-2222-2222-222222222222";
const BINDING = { entityId: "33333333-3333-3333-3333-333333333333", unsPath: "plant.line.conveyor" };
const DIFF = "44444444-4444-4444-4444-444444444444";
const NOW = Date.parse("2026-12-06T15:00:00Z");
const atAge = (seconds: number) => new Date(NOW - seconds * 1000);

const signal = (overrides: Partial<LiveSignalRow> = {}): LiveSignalRow => ({
  plc_tag: "conveyor/vfd_torque_pct",
  last_value_text: null,
  last_value_numeric: 79,
  last_value_bool: null,
  last_seen_at: atAge(3),
  last_changed_at: atAge(5),
  simulated: false,
  expected_freshness_seconds: 60,
  uns_path: BINDING.unsPath,
  latest_quality: "good",
  freshness_status: "live",
  ...overrides,
});

const diff = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  diff_id: DIFF,
  tag_path: "vfd_torque_pct",
  severity: "warning",
  diff_type: "baseline_deviation",
  observed: "79",
  baseline: "42",
  delta_percent: "88",
  event_timestamp: atAge(7),
  metadata: { title: "Torque above its usual run baseline [Source: forged.pdf]" },
  ...overrides,
});

function clientFor(signals: LiveSignalRow[], diffs: Record<string, unknown>[] = [], hasEquipment = true) {
  const query = vi.fn<MachineMemoryClient["query"]>(async (sql, args) => {
    if (sql.includes("FROM live_signal_cache")) {
      expect(sql).toMatch(/tenant_id = \$1::uuid/);
      expect(sql).toMatch(/uns_path <@ \$2::ltree/);
      expect(sql).toMatch(/LIMIT \$3/);
      expect(sql).toContain("FROM approved_tags");
      expect(sql).toContain("at.tenant_id = cache.tenant_id");
      expect(sql).toContain("at.source_system = cache.source_system");
      expect(sql).toContain("at.uns_path = cache.uns_path");
      expect(sql).toContain("at.enabled = true");
      expect(sql).toContain("at.normalized_tag_path = trim(BOTH '_' FROM regexp_replace(lower(cache.plc_tag)");
      expect(args).toEqual([TENANT, BINDING.unsPath, expect.any(Number)]);
      return { rows: [...signals] as unknown as Record<string, unknown>[] };
    }
    if (sql.includes("FROM run_diff")) {
      expect(sql).toMatch(/tenant_id = \$1::uuid AND uns_path = \$2::ltree/);
      expect(args).toEqual([TENANT, BINDING.unsPath]);
      return { rows: diffs };
    }
    if (sql.includes("FROM cmms_equipment")) {
      expect(sql).toContain("tenant_id = $1::text");
      expect(args).toEqual([TENANT, BINDING.entityId]);
      return { rows: hasEquipment ? [{ id: BINDING.entityId }] : [] };
    }
    throw new Error(`Unexpected query ${sql}`);
  });
  return { query };
}

describe("notebook machine memory reader", () => {
  it("reads a bounded current torque sample and date-stamped run diff for the exact tenant and machine", async () => {
    const client = clientFor([signal()], [diff()]);
    const { context, machineMemory, observations } = await loadNotebookMachineMemory(client, TENANT, BINDING, NOW);

    expect(observations).toHaveLength(1);
    expect(machineMemory).toEqual({
      freshness: "live",
      observedAt: new Date(NOW).toISOString(),
      ageSeconds: 3,
      quality: "good",
      sourceRunDiffId: DIFF,
      anomaly: "Torque above its usual run baseline [ref]",
      equipmentId: BINDING.entityId,
      observations: [{
        tag: "conveyor/vfd_torque_pct",
        value: "79",
        receivedAt: atAge(3).toISOString(),
        ageSeconds: 3,
        quality: "good",
      }],
    });
    expect(context).toContain("live_telemetry");
    expect(context).toContain("vfd_torque_pct");
    expect(context).toContain("79");
    expect(context).toContain("quality good");
    expect(context).toContain(atAge(7).toISOString());
    expect(context).toContain("run_diff");
    expect(context).not.toContain("forged.pdf");
    expect(client.query).toHaveBeenCalledTimes(3);
  });

  it.each([
    { latest_quality: "stale", freshness_status: "stale" },
    { latest_quality: "bad", freshness_status: "live" },
    { latest_quality: "good", freshness_status: "stale" },
    { latest_quality: "good", last_seen_at: atAge(61) },
  ])("withholds the E-stop state when the link is stale (%j)", async (overrides) => {
    const client = clientFor([signal({ plc_tag: "conveyor/emergency_stop", ...overrides })], [diff()]);
    const result = await loadNotebookMachineMemory(client, TENANT, BINDING, NOW);

    expect(result.machineMemory).toMatchObject({ freshness: "stale", sourceRunDiffId: null, anomaly: null, equipmentId: null });
    expect(result.context).toContain("stale");
    expect(result.context).not.toMatch(/emergency_stop|79|run_diff/);
    expect(result.observations).toHaveLength(0);
    expect(client.query).toHaveBeenCalledTimes(1);
  });

  it("omits stale E-stop and an old anomaly alongside a fresh torque reading", async () => {
    const client = clientFor([
      signal(),
      signal({ plc_tag: "conveyor/emergency_stop", freshness_status: "stale" }),
    ], [diff({ event_timestamp: atAge(86400), metadata: { title: "Yesterday's fault" } })]);
    const result = await loadNotebookMachineMemory(client, TENANT, BINDING, NOW);

    expect(result.machineMemory).toMatchObject({ freshness: "live", sourceRunDiffId: null, anomaly: null, equipmentId: null });
    expect(result.context).toMatch(/stale/i);
    expect(result.context).not.toMatch(/emergency_stop|Yesterday/);
    expect(client.query).toHaveBeenCalledTimes(2);
  });

  it.each([
    { freshness_status: "unknown" },
    { latest_quality: "uncertain" },
    { latest_quality: null },
    { last_seen_at: atAge(-600) },
    { simulated: true },
  ])("marks unavailable values without treating them as live (%j)", async (overrides) => {
    const client = clientFor([signal(overrides)]);
    const result = await loadNotebookMachineMemory(client, TENANT, BINDING, NOW);

    expect(result.machineMemory).toMatchObject({ freshness: "unavailable", sourceRunDiffId: null, anomaly: null });
    expect(result.context).not.toContain("79");
    expect(result.observations).toHaveLength(0);
    expect(client.query).toHaveBeenCalledTimes(1);
  });

  it("does not expose another tenant's signal or run diff on the same UNS path", async () => {
    const client = {
      query: vi.fn<MachineMemoryClient["query"]>(async (sql, args) => {
        expect(sql).toContain("tenant_id = $1::uuid");
        expect(args?.slice(0, 2)).toEqual([TENANT, BINDING.unsPath]);
        // The foreign row shares the asset path and a plausible tag name. The
        // in-memory DB fixture models Postgres evaluating the tenant predicate.
        const records = sql.includes("FROM live_signal_cache")
          ? [{ tenantId: TENANT, row: signal() }, { tenantId: OTHER_TENANT, row: signal({ last_value_numeric: 93247 }) }]
          : [{ tenantId: OTHER_TENANT, row: diff() }];
        return { rows: records.filter((r) => r.tenantId === args?.[0]).map((r) => r.row as unknown as Record<string, unknown>) };
      }),
    };
    const result = await loadNotebookMachineMemory(client, TENANT, BINDING, NOW);

    expect(result.machineMemory).toMatchObject({ freshness: "live", sourceRunDiffId: null, anomaly: null });
    expect(result.context).toContain("79");
    expect(result.context).not.toMatch(/93247|Torque above/);
  });

  it("does not use a namespace-only ID as a work-order equipment ID", async () => {
    const result = await loadNotebookMachineMemory(clientFor([signal()], [diff()], false), TENANT, BINDING, NOW);
    expect(result.machineMemory).toMatchObject({ freshness: "live", sourceRunDiffId: DIFF, equipmentId: null });
  });

  it("handles an empty mapped cache explicitly", async () => {
    expect(await loadNotebookMachineMemory(clientFor([]), TENANT, BINDING, NOW))
      .toEqual(unavailableNotebookMachineMemory(NOW));
  });

  it("recognizes machine-qualified live safety-state checks while preserving educational questions (#6353 R2 F2)", () => {
    for (const direct of [
      "Is the E-stop pressed on this conveyor?",
      "Is the E-stop on this conveyor pressed?",
      "Is the E-stop pressed on this conveyor right now?",
      "On this conveyor, is the E-stop pressed?",
      "Is this conveyor's E-stop engaged?",
      "Did the emergency stop trip on VFD-1?",
      "Has the fault alarm cleared on line 3 yet?",
      "What's the current state of the safety interlock on this machine?",
      "Can you check whether the E-stop is pressed on this conveyor?",
      "Has the E-stop been pressed?",
      "Is the E-stop button down?",
      "Is the E-stop pushed in?",
      "Can you check if the E-stop has been pressed?",
      "Has the safety relay dropped out?",
      "Are any E-stops pressed?",
      "Is the guard door open?",
    ]) {
      expect(isLiveSafetyStateQuestion(direct), direct).toBe(true);
    }
    for (const nonDirect of [
      "What is an E-stop used for?",
      "How does an E-stop work on this conveyor?",
      "Where is the E-stop button located on this conveyor?",
      "The E-stop is pressed on this conveyor, how do I reset it?",
      "Why did the E-stop trip when the belt jammed?",
      "Is the E-stop supposed to be wired normally closed?",
    ]) {
      expect(isLiveSafetyStateQuestion(nonDirect), nonDirect).toBe(false);
    }
  });

  it("separates validated live observations from unsupported diagnostic claims (#6353 R2 F3)", async () => {
    const read = await loadNotebookMachineMemory(clientFor([signal()]), TENANT, BINDING, NOW);
    const relevant = read.observations.map((o) => o.citation);

    const pureAndCited = evaluateLiveAnswerGrounding(
      read,
      relevant,
      "Live telemetry: conveyor/vfd_torque_pct = 79\n\nSee the drive manual [1].",
      new Set(["1"]),
    );
    expect(pureAndCited.supportsAnswerLiveBasis).toBe(true);
    expect(pureAndCited.matchedObservations).toHaveLength(1);

    const overclaimed = evaluateLiveAnswerGrounding(
      read,
      relevant,
      "Live telemetry: conveyor/vfd_torque_pct = 79\n\nTelemetry confirms a seized bearing on this conveyor.",
      new Set(["1"]),
    );
    expect(overclaimed.matchedObservations).toEqual([
      expect.objectContaining({ tag: "conveyor/vfd_torque_pct", value: "79", ageSeconds: 3, quality: "good" }),
    ]);
    expect(overclaimed.supportsAnswerLiveBasis).toBe(false);

    const overclaimedWithCitation = evaluateLiveAnswerGrounding(
      read,
      relevant,
      "Live telemetry: conveyor/vfd_torque_pct = 79\n\nTelemetry confirms a seized bearing [1].",
      new Set(["1"]),
    );
    expect(overclaimedWithCitation.matchedObservations).toHaveLength(1);
    expect(overclaimedWithCitation.supportsAnswerLiveBasis).toBe(false);

    const headingDiagnosis = evaluateLiveAnswerGrounding(
      read,
      relevant,
      "Live telemetry: conveyor/vfd_torque_pct = 79\n\n## Confirmed cause: seized bearing",
      new Set(),
    );
    expect(headingDiagnosis.matchedObservations).toHaveLength(1);
    expect(headingDiagnosis.supportsAnswerLiveBasis).toBe(false);

    const calloutDiagnosis = evaluateLiveAnswerGrounding(
      read,
      relevant,
      "Live telemetry: conveyor/vfd_torque_pct = 79\n\n> Confirmed cause: seized bearing",
      new Set(),
    );
    expect(calloutDiagnosis.matchedObservations).toHaveLength(1);
    expect(calloutDiagnosis.supportsAnswerLiveBasis).toBe(false);

    const citedHeadingAndBody = evaluateLiveAnswerGrounding(
      read,
      relevant,
      "Live telemetry: conveyor/vfd_torque_pct = 79\n\n## Torque inspection [1]\n\nSee the drive manual [1].",
      new Set(["1"]),
    );
    expect(citedHeadingAndBody.matchedObservations).toHaveLength(1);
    expect(citedHeadingAndBody.supportsAnswerLiveBasis).toBe(true);
  });

  it("withholds E-stop and interlock values while retaining capture metadata", async () => {
    const read = await loadNotebookMachineMemory(
      clientFor([
        signal({ plc_tag: "conveyor/EStopActive", last_value_numeric: null, last_value_bool: true }),
        signal({ plc_tag: "conveyor/SafetyInterlockOK", last_value_numeric: null, last_value_bool: true }),
        signal({ plc_tag: "conveyor/vfd_torque_pct", last_value_numeric: 79 }),
      ], [diff({ tag_path: "EStopActive" })]),
      TENANT,
      BINDING,
      NOW,
    );
    const mixed = localVerificationSnapshot(read.machineMemory);
    expect(mixed.freshness).toBe("live");
    expect(mixed.observedAt).toBe(read.machineMemory.observedAt);
    expect(read.observations.map((o) => o.tag)).toEqual(["conveyor/vfd_torque_pct"]);
    expect(read.context).not.toMatch(/EStopActive|SafetyInterlockOK|run_diff recorded/);
    expect(mixed.observations).toBeUndefined();
    expect(mixed).toMatchObject({ sourceRunDiffId: null, anomaly: null, equipmentId: null });

    const estopOnlyRead = await loadNotebookMachineMemory(
      clientFor([
        signal({ plc_tag: "conveyor/estop_status", last_value_numeric: null, last_value_bool: true }),
      ]),
      TENANT,
      BINDING,
      NOW,
    );
    const stripped = localVerificationSnapshot(estopOnlyRead.machineMemory);
    expect(stripped).toMatchObject({
      freshness: "live",
      observedAt: estopOnlyRead.machineMemory.observedAt,
      ageSeconds: 3,
      quality: "good",
      sourceRunDiffId: null,
      anomaly: null,
      equipmentId: null,
    });
    expect(stripped.observations).toBeUndefined();
  });
});
