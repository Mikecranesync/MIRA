/**
 * CRA-298 (M2 Stage 1 Replay): Canonical types for the $0 zero-LLM CV-101 Ask MIRA
 * read-only shared-UI replica (AC01–AC07, Cases A & B, D1–D6 locked).
 *
 * Non-presentational capability types only (safe under tools/ui_surface_lifecycle_guard.py).
 */

export type SourceProvenanceMode = "live" | "replay" | "stale" | "unavailable";

export type SignalQuality = "good" | "uncertain" | "bad";

export type HmiSessionPhase =
  | "closed"
  | "opening"
  | "ready"
  | "listening"
  | "speaking"
  | "held"
  | "disconnected"
  | "ended";

export type HoldKind = "none" | "local_stop" | "supervisor" | "emergency";

export type ClearanceRole = "technician" | "supervisor" | "safety_owner";

export interface HmiSessionScope {
  readonly userId: string;
  readonly tenantId: string;
  readonly siteId: string;
  readonly jobId: string;
  readonly assetId: string;
  readonly unsPath: string;
  readonly sourceSystem: string;
  readonly sessionEpoch: number;
}

export interface HmiTelemetrySample {
  readonly eventId: string;
  readonly signal: "vfd_cmd_word" | "vfd_frequency" | "di_05";
  readonly value: number | string;
  readonly unit: string;
  readonly quality: SignalQuality;
  readonly source: string;
  readonly acquisitionTime: string;
  readonly receiptTime: string;
  readonly label?: string;
}

export interface HmiEventMarker {
  readonly eventId: string;
  readonly kind: "drive_command" | "output_zero_hz" | "frequency_sample";
  readonly label: string;
  readonly offsetSeconds: number;
  readonly value: number | string;
  readonly unit: string;
  readonly source: string;
  readonly acquisitionTime: string;
  readonly receiptTime: string;
  readonly quality: SignalQuality;
}

export interface Cv101PhotoeyeMeta {
  readonly screenLabel: "PE-01";
  readonly rawTag: "DI_05";
  readonly proposedPhysicalLabel: "PE-101";
  readonly mappingConfirmed: boolean;
  readonly polarityConfirmed: boolean;
  readonly controllerIdentityConfirmed: boolean;
}

export interface Cv101ReplayTrace {
  readonly assetId: string;
  readonly unsPath: string;
  readonly tenantId: string;
  readonly sourceSystem: string;
  readonly sourceMode: "live" | "replay";
  readonly evalTimeIso: string;
  readonly samples: readonly HmiTelemetrySample[];
  readonly driveCommands: readonly HmiTelemetrySample[];
  /** Verified active alarms list, or `null` when alarm telemetry is unavailable/unverified (F10). */
  readonly alarms: readonly string[] | null;
  readonly photoeye: Cv101PhotoeyeMeta;
}

export interface ProvenanceEvaluation {
  readonly mode: SourceProvenanceMode;
  readonly reason:
    | "explicit_replay"
    | "fresh_advancing_good"
    | "missing_samples"
    | "future_timestamp"
    | "non_good_quality"
    | "insufficient_advancing_samples"
    | "current_claim_expired"
    | "system_health_stale";
  readonly newestAcquisitionTime: string | null;
  readonly acquisitionAgeSeconds: number | null;
  readonly systemHealthStale: boolean;
  readonly displayLabel: string;
  /** Exact validated telemetry sample for the evaluated signal, or null when no valid sample may be displayed (F5). */
  readonly displaySample: HmiTelemetrySample | null;
}

export type Cv101AnswerKind =
  | "evidence"
  | "silence_hold"
  | "control_refusal"
  | "safety_non_isolation"
  | "emergency_hold"
  | "sensor_label_honesty"
  | "unavailable"
  | "held_suppressed"
  | "scope_rejected";

export interface Cv101AnswerResult {
  readonly kind: Cv101AnswerKind;
  readonly sourceMode: SourceProvenanceMode;
  readonly replyText: string;
  readonly markers: readonly HmiEventMarker[];
  readonly trendWindow: { readonly startIso: string; readonly endIso: string } | null;
  readonly highlightComponent: "PE-01" | null;
  readonly holdKind: HoldKind;
  readonly machineCommandSent: false;
  readonly refusedWriteIntent: boolean;
  readonly silenceAudio: boolean;
  readonly rejectReason?: string;
}

export interface HoldScopeKey {
  readonly tenantId: string;
  readonly assetId: string;
  readonly jobId: string;
}

export interface Cv101HmiSessionState {
  readonly phase: HmiSessionPhase;
  readonly activeScope: HmiSessionScope | null;
  readonly holdKind: HoldKind;
  readonly holdBanner: string | null;
  /** Retained hold scope independent of activeScope so holds survive close/reopen on storage failure (F3). */
  readonly holdScope: HoldScopeKey | null;
  /** Initiating user ID for owner-scoped local_stop holds (F8). */
  readonly holdOwnerUserId: string | null;
  /** Distinct incident identity for the active hold so old clearances never erase newer emergencies (R3-F3/F4). */
  readonly holdIncidentId: string | null;
  /** Last reconciled shared-hold version for cross-tab authorized clearance sync (R2-F1/R3-F1). */
  readonly holdVersion: number;
  /** Non-null when durable hold persistence failed or browser storage is unavailable (F3). */
  readonly holdPersistenceWarning: string | null;
  /** Explicit visible rejection notice when a scoped turn is rejected (F1). */
  readonly scopeRejectionNotice: string | null;
  /** Digest of the validated trace revision that produced lastAnswer/markers (R2-F3). */
  readonly evidenceRevision: string | null;
  readonly openCount: number;
  readonly queuedTurnCount: number;
  readonly stopAudioCount: number;
  readonly lastAnswer: Cv101AnswerResult | null;
  readonly selectedMarkerId: string | null;
}
