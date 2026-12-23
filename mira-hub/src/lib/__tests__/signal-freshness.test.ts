import { describe, expect, it } from "vitest";
import {
  clampWindowMinutes,
  evaluateFreshness,
  extractSignalTransitions,
  normalizeSignalEventRow,
} from "@/lib/signal-freshness";

describe("evaluateFreshness (#3161 parity)", () => {
  const NOW = new Date("2026-12-23T08:00:00.000Z");

  it("returns live when quality is good/uncertain and within maxAgeSeconds", () => {
    expect(
      evaluateFreshness({
        quality: "good",
        lastSeenAt: "2026-12-23T07:59:30.000Z",
        simulated: false,
        now: NOW,
        maxAgeSeconds: 60,
      }),
    ).toBe("live");

    expect(
      evaluateFreshness({
        quality: "uncertain",
        lastSeenAt: "2026-12-23T07:59:00.000Z", // exact boundary 60s
        simulated: false,
        now: NOW,
        maxAgeSeconds: 60,
      }),
    ).toBe("live");
  });

  it("returns stale on silent stop even if quality is good", () => {
    expect(
      evaluateFreshness({
        quality: "good",
        lastSeenAt: "2026-12-23T07:58:59.000Z", // 61s old
        simulated: false,
        now: NOW,
        maxAgeSeconds: 60,
      }),
    ).toBe("stale");
  });

  it("returns stale when quality is bad or stale even if just seen", () => {
    for (const q of ["bad", "BAD", "stale", "Stale"]) {
      expect(
        evaluateFreshness({
          quality: q,
          lastSeenAt: NOW,
          simulated: false,
          now: NOW,
          maxAgeSeconds: 60,
        }),
      ).toBe("stale");
    }
  });

  it("fails closed to stale when lastSeenAt is missing or invalid", () => {
    expect(
      evaluateFreshness({
        quality: "good",
        lastSeenAt: null,
        simulated: false,
        now: NOW,
      }),
    ).toBe("stale");
    expect(
      evaluateFreshness({
        quality: "good",
        lastSeenAt: "not-a-timestamp",
        simulated: false,
        now: NOW,
      }),
    ).toBe("stale");
  });

  it("always returns simulated when simulated=true regardless of quality or age", () => {
    expect(
      evaluateFreshness({
        quality: "bad",
        lastSeenAt: "2020-01-01T00:00:00.000Z",
        simulated: true,
        now: NOW,
      }),
    ).toBe("simulated");
    expect(
      evaluateFreshness({
        quality: "good",
        lastSeenAt: null,
        simulated: true,
        now: NOW,
      }),
    ).toBe("simulated");
  });
});

describe("clampWindowMinutes", () => {
  it("clamps to 1..1440 and falls back on invalid input", () => {
    expect(clampWindowMinutes(null, 5)).toBe(5);
    expect(clampWindowMinutes("abc", 15)).toBe(15);
    expect(clampWindowMinutes("0", 15)).toBe(1);
    expect(clampWindowMinutes("-10", 15)).toBe(1);
    expect(clampWindowMinutes("9999", 15)).toBe(1440);
    expect(clampWindowMinutes("45", 15)).toBe(45);
  });
});

describe("normalizeSignalEventRow", () => {
  const NOW = new Date("2026-12-23T08:00:00.000Z");

  it("normalizes bool events with poll_interval_ms, clock_offset_s, provenance, and freshness", () => {
    const ev = normalizeSignalEventRow(
      {
        event_id: "ev-1",
        tag_path: "[default]CV101/Safety/EStop_OK",
        uns_path: "enterprise.plant.line1.cv101",
        value: "true",
        value_type: "bool",
        quality: "good",
        source_system: "ignition",
        simulated: false,
        event_timestamp: "2026-12-23T07:59:48.000Z",
        ingested_at: "2026-12-23T07:59:50.000Z",
        metadata: { poll_interval_ms: 500 },
      },
      { now: NOW },
    );

    expect(ev.value_type).toBe("bool");
    expect(ev.bool_value).toBe(true);
    expect(ev.numeric_value).toBeNull();
    expect(ev.display).toBe("true");
    expect(ev.poll_interval_ms).toBe(500);
    expect(ev.clock_offset_s).toBe(2);
    expect(ev.source_system).toBe("ignition");
    expect(ev.simulated).toBe(false);
    expect(ev.freshness_status).toBe("live");
  });

  it("normalizes int and float events with gs10 engineering-unit scaling", () => {
    const ev = normalizeSignalEventRow(
      {
        tag_path: "[default]MIRA_IOCheck/VFD/vfd_dc_bus",
        value: "3286",
        value_type: "int",
        quality: "good",
        source_system: "plc_bridge",
        simulated: false,
        event_timestamp: "2026-12-23T07:59:55.000Z",
        ingested_at: "2026-12-23T07:59:55.500Z",
        poll_interval_ms: 250,
      },
      { now: NOW },
    );

    expect(ev.value_type).toBe("int");
    expect(ev.numeric_value).toBe(328.6);
    expect(ev.unit).toBe("V");
    expect(ev.display).toBe("328.6 V");
    expect(ev.poll_interval_ms).toBe(250);
    expect(ev.clock_offset_s).toBe(0.5);
    expect(ev.freshness_status).toBe("live");
  });

  it("supports string and enum events and flags silent-stop staleness", () => {
    const strEv = normalizeSignalEventRow(
      {
        tag_path: "[default]CV101/Mode",
        value: "AUTO",
        value_type: "enum",
        quality: "good",
        source_system: "ignition",
        simulated: false,
        ingested_at: "2026-12-23T07:55:00.000Z", // 5 min old -> stale
        metadata: { clock_offset_s: -1.25 },
      },
      { now: NOW, maxAgeSeconds: 60 },
    );

    expect(strEv.value_type).toBe("enum");
    expect(strEv.raw_value).toBe("AUTO");
    expect(strEv.display).toBe("AUTO");
    expect(strEv.clock_offset_s).toBe(-1.25);
    expect(strEv.freshness_status).toBe("stale");

    const simEv = normalizeSignalEventRow(
      {
        tag_path: "[default]CV101/Note",
        value: "bench",
        value_type: "string",
        quality: "bad",
        source_system: "simulator",
        simulated: true,
        ingested_at: "2026-12-23T07:00:00.000Z",
      },
      { now: NOW },
    );
    expect(simEv.value_type).toBe("string");
    expect(simEv.freshness_status).toBe("simulated");
  });
});

describe("extractSignalTransitions", () => {
  const NOW = new Date("2026-12-23T08:00:00.000Z");

  it("extracts boolean rising/falling edges and numeric value changes while ignoring duplicates", () => {
    const rawRows = [
      {
        tag_path: "CV101/Run",
        value: "false",
        value_type: "bool",
        ingested_at: "2026-12-23T07:59:10.000Z",
        source_system: "ignition",
        metadata: { poll_interval_ms: 200 },
      },
      {
        tag_path: "CV101/Run",
        value: "false", // duplicate, ignored
        value_type: "bool",
        ingested_at: "2026-12-23T07:59:12.000Z",
        source_system: "ignition",
        metadata: { poll_interval_ms: 200 },
      },
      {
        tag_path: "CV101/Run",
        value: "true", // rising edge
        value_type: "bool",
        ingested_at: "2026-12-23T07:59:20.000Z",
        source_system: "ignition",
        metadata: { poll_interval_ms: 200 },
      },
      {
        tag_path: "CV101/Run",
        value: "false", // falling edge
        value_type: "bool",
        ingested_at: "2026-12-23T07:59:30.000Z",
        source_system: "ignition",
        metadata: { poll_interval_ms: 200 },
      },
      {
        tag_path: "CV101/vfd_frequency",
        value: "3000",
        value_type: "float",
        ingested_at: "2026-12-23T07:59:15.000Z",
        source_system: "ignition",
      },
      {
        tag_path: "CV101/vfd_frequency",
        value: "4500",
        value_type: "float",
        ingested_at: "2026-12-23T07:59:25.000Z",
        source_system: "ignition",
      },
    ];

    const normalized = rawRows.map((r) => normalizeSignalEventRow(r, { now: NOW }));
    const transitions = extractSignalTransitions(normalized);

    expect(transitions).toHaveLength(3);
    expect(transitions[0]).toMatchObject({
      tag_path: "CV101/Run",
      transition: "rising_edge",
      from_value: false,
      to_value: true,
      poll_interval_ms: 200,
    });
    expect(transitions[1]).toMatchObject({
      tag_path: "CV101/Run",
      transition: "falling_edge",
      from_value: true,
      to_value: false,
    });
    expect(transitions[2]).toMatchObject({
      tag_path: "CV101/vfd_frequency",
      transition: "value_changed",
      from_value: 30,
      to_value: 45,
    });
  });
});
