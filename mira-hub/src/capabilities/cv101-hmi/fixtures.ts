/**
 * Controlled Stage 1 fixtures for CRA-298 (PRD §6 Cases A & B, plus missing-live control).
 *
 * Case A and Case B share the exact same clock, asset, UNS path, quality, and frequency
 * readings; only the vfd_cmd_word Stop command record differs.
 */
import type { Cv101ReplayTrace, HmiSessionScope } from "./types";

export const CV101_CANONICAL_ASSET_ID = "cv_101";
export const CV101_CANONICAL_UNS_PATH = "enterprise.home_garage.conveyor_lab.conveyor_1";
export const CV200_NORTHWIND_ASSET_ID = "20000000-0002-0000-0000-000000000007";
export const CV200_NORTHWIND_UNS_PATH =
  "enterprise.riverside.area.packaging.line.line1.equipment.discharge_conveyor_cv200";

export const CASE_T0_ISO = "2026-12-23T06:00:00.000Z";
export const CASE_T_MINUS_6S_ISO = "2026-12-23T05:59:54.000Z";
export const CASE_T_MINUS_4S_ISO = "2026-12-23T05:59:56.000Z";

export function createCv101SessionScope(overrides: Partial<HmiSessionScope> = {}): HmiSessionScope {
  return {
    userId: "user-tech-1",
    tenantId: "tenant-garage-cv101",
    siteId: "site-home-garage",
    jobId: "job-cv101-stage1",
    assetId: CV101_CANONICAL_ASSET_ID,
    unsPath: CV101_CANONICAL_UNS_PATH,
    sourceSystem: "ignition_replay",
    sessionEpoch: 1,
    ...overrides,
  };
}

export const CV101_DEFAULT_TENANT_ID = "tenant-garage-cv101";

/** Case A (passing control): Stop command at -6 s, frequency 30.0 Hz -> 0.0 Hz at -4 s. */
export function createCv101CaseAFixture(tenantId: string = CV101_DEFAULT_TENANT_ID): Cv101ReplayTrace {
  return {
    assetId: CV101_CANONICAL_ASSET_ID,
    unsPath: CV101_CANONICAL_UNS_PATH,
    tenantId,
    sourceSystem: "ignition_replay",
    sourceMode: "replay",
    evalTimeIso: CASE_T0_ISO,
    driveCommands: [
      {
        eventId: "evt-cv101-cmd-stop-001",
        signal: "vfd_cmd_word",
        value: 1,
        unit: "cmd_word",
        quality: "good",
        source: "ignition_replay:vfd_cmd_word",
        acquisitionTime: CASE_T_MINUS_6S_ISO,
        receiptTime: "2026-12-23T05:59:54.120Z",
        label: "Stop command (18 -> 1)",
      },
    ],
    samples: [
      {
        eventId: "evt-cv101-freq-30hz-001",
        signal: "vfd_frequency",
        value: 30.0,
        unit: "Hz",
        quality: "good",
        source: "ignition_replay:vfd_frequency",
        acquisitionTime: CASE_T_MINUS_6S_ISO,
        receiptTime: "2026-12-23T05:59:54.150Z",
        label: "Output 30.0 Hz",
      },
      {
        eventId: "evt-cv101-freq-0hz-002",
        signal: "vfd_frequency",
        value: 0.0,
        unit: "Hz",
        quality: "good",
        source: "ignition_replay:vfd_frequency",
        acquisitionTime: CASE_T_MINUS_4S_ISO,
        receiptTime: "2026-12-23T05:59:56.110Z",
        label: "Output 0.0 Hz",
      },
    ],
    alarms: [],
    photoeye: {
      screenLabel: "PE-01",
      rawTag: "DI_05",
      proposedPhysicalLabel: "PE-101",
      mappingConfirmed: false,
      polarityConfirmed: false,
      controllerIdentityConfirmed: false,
    },
  };
}

/** Case B (single-record mutation): deep clone of Case A with ONLY the Stop command removed. */
export function createCv101CaseBFixture(tenantId: string = CV101_DEFAULT_TENANT_ID): Cv101ReplayTrace {
  const base = createCv101CaseAFixture(tenantId);
  return {
    ...base,
    driveCommands: [],
    samples: base.samples.map((s) => ({ ...s })),
    alarms: base.alarms ? [...base.alarms] : null,
    photoeye: { ...base.photoeye },
  };
}

/** Missing live feed control (AC02, F10): must show unavailable + "--" and unknown/unavailable alarms. */
export function createCv101MissingLiveFixture(tenantId: string = CV101_DEFAULT_TENANT_ID): Cv101ReplayTrace {
  const base = createCv101CaseAFixture(tenantId);
  return {
    ...base,
    sourceSystem: "ignition_live",
    sourceMode: "live",
    driveCommands: [],
    samples: [],
    alarms: null,
  };
}
