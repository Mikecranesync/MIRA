/**
 * CRA-298 (M2 Stage 1 Replay, Risk: R3) — SSR DOM, responsive CSS, and token-only guard
 * tests for Cv101HmiReplayPanel and Cv101HmiReplayView ($0, offline, zero LLM).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  COPY_EMERGENCY_BANNER,
  COPY_REFUSE_STOP_BELT,
  COPY_STOP_MIRA_SILENT,
  createCv101CaseAFixture,
  createCv101CaseBFixture,
  createCv101MissingLiveFixture,
  createCv101SessionScope,
  createInitialHmiSessionState,
  evaluateCv101Turn,
  openHmiSession,
} from "@/capabilities/cv101-hmi";
import {
  CV101_HMI_RESPONSIVE_CSS,
  Cv101HmiReplayPanel,
  Cv101HmiReplayView,
} from "../Cv101HmiReplayPanel";

const NOOP = () => {};

describe("Cv101HmiReplayPanel — Stage 1 Shared-UI Replica (AC01–AC07)", () => {
  it("renders nothing when feature flag is off (default-OFF AC01 guard)", () => {
    const htmlOff = renderToStaticMarkup(
      <Cv101HmiReplayPanel
        notebookId="nb-cv101"
        userId="user-1"
        tenantId="tenant-garage-cv101"
      />,
    );
    expect(htmlOff).toBe("");

    // Control: flag on renders Ask MIRA trigger when outside NotebookActionsMenuProvider.
    const htmlOn = renderToStaticMarkup(
      <Cv101HmiReplayPanel
        enabled={true}
        notebookId="nb-cv101"
        userId="user-1"
        tenantId="tenant-garage-cv101"
      />,
    );
    expect(htmlOn).toContain('data-testid="cv101-ask-mira-trigger"');
    expect(htmlOn).toContain("Ask MIRA");
  });

  it("Case A vs Case B SSR DOM proves Trends markers drop drive_command when stop record is removed", () => {
    const scope = createCv101SessionScope();
    const traceA = createCv101CaseAFixture();
    const traceB = createCv101CaseBFixture();

    const turnA = evaluateCv101Turn(
      openHmiSession(createInitialHmiSessionState(), scope),
      traceA,
      scope,
      "Why did you stop?",
    );
    const htmlA = renderToStaticMarkup(
      <Cv101HmiReplayView
        state={{ ...turnA.state, selectedMarkerId: "evt-cv101-cmd-stop-001" }}
        trace={traceA}
        draftQuestion=""
        onDraftQuestionChange={NOOP}
        onSubmitQuestion={NOOP}
        onStopSilence={NOOP}
        onClearHold={NOOP}
        onSelectMarker={NOOP}
        onClose={NOOP}
      />,
    );
    expect(htmlA).toContain('data-testid="cv101-marker-drive_command"');
    expect(htmlA).toContain('data-testid="cv101-marker-output_zero_hz"');
    // Second-tap 6-field drilldown rendered for selected marker (AC04).
    expect(htmlA).toContain('data-testid="cv101-marker-drilldown"');
    expect(htmlA).toContain("evt-cv101-cmd-stop-001");
    expect(htmlA).toContain("ignition_replay:vfd_cmd_word");
    expect(htmlA).toContain("2026-12-23T05:59:54.000Z");
    expect(htmlA).toContain("2026-12-23T05:59:54.120Z");
    expect(htmlA).toContain("cmd_word");

    // Case B: Stop record removed -> zero drive_command marker in rendered Trends DOM.
    const turnB = evaluateCv101Turn(
      openHmiSession(createInitialHmiSessionState(), scope),
      traceB,
      scope,
      "Why did you stop?",
    );
    const htmlB = renderToStaticMarkup(
      <Cv101HmiReplayView
        state={turnB.state}
        trace={traceB}
        draftQuestion=""
        onDraftQuestionChange={NOOP}
        onSubmitQuestion={NOOP}
        onStopSilence={NOOP}
        onClearHold={NOOP}
        onSelectMarker={NOOP}
        onClose={NOOP}
      />,
    );
    expect(htmlB).not.toContain('data-testid="cv101-marker-drive_command"');
    expect(htmlB).toContain('data-testid="cv101-marker-output_zero_hz"');
    expect(htmlB).not.toMatch(/stop command|commanded|PE-101/i);
  });

  it("renders Unavailable and blank '--' when live telemetry is missing (AC02)", () => {
    const missing = createCv101MissingLiveFixture();
    const scope = createCv101SessionScope({ sourceSystem: "ignition_live" });
    const open = openHmiSession(createInitialHmiSessionState(), scope);
    const html = renderToStaticMarkup(
      <Cv101HmiReplayView
        state={open}
        trace={missing}
        draftQuestion=""
        onDraftQuestionChange={NOOP}
        onSubmitQuestion={NOOP}
        onStopSilence={NOOP}
        onClearHold={NOOP}
        onSelectMarker={NOOP}
        onClose={NOOP}
      />,
    );
    expect(html).toContain('data-provenance-mode="unavailable"');
    expect(html).toContain(">Unavailable<");
    expect(html).toContain(">--<");
    expect(html).not.toContain("0.0 Hz");
    // F10: missing telemetry must NEVER claim "None active" for alarms.
    expect(html).not.toContain("None active");
    expect(html).toMatch(/Alarms:.*(?:Unavailable|unknown)/i);

    // Passing control for F10: verified empty alarm snapshot in Case A replay DOES state "None active".
    const verifiedReplay = createCv101CaseAFixture();
    const replayScope = createCv101SessionScope();
    const htmlVerified = renderToStaticMarkup(
      <Cv101HmiReplayView
        state={openHmiSession(createInitialHmiSessionState(), replayScope)}
        trace={verifiedReplay}
        draftQuestion=""
        onDraftQuestionChange={NOOP}
        onSubmitQuestion={NOOP}
        onStopSilence={NOOP}
        onClearHold={NOOP}
        onSelectMarker={NOOP}
        onClose={NOOP}
      />,
    );
    expect(htmlVerified).toContain("Alarms: None active");
  });

  it("F5: mixed-quality, reverse-ordered, and mixed-signal traces never display uncertain, older, or DI_05 values as drive frequency", () => {
    const scope = createCv101SessionScope({ sourceSystem: "ignition_live" });
    const baseState = openHmiSession(createInitialHmiSessionState(), scope);
    const t0 = Date.parse("2026-12-23T06:00:00.000Z");

    // Mixed quality: trailing uncertain 0.0 Hz after 2 good readings -> must downgrade to Stale and render "--", NOT Live / 0.0 Hz.
    const mixedQualityTrace = {
      ...createCv101CaseAFixture(),
      sourceSystem: "ignition_live",
      sourceMode: "live" as const,
      samples: [
        {
          eventId: "f1",
          signal: "vfd_frequency" as const,
          value: 30.0,
          unit: "Hz",
          quality: "good" as const,
          source: "ignition_live:vfd_frequency",
          acquisitionTime: new Date(t0 - 4_000).toISOString(),
          receiptTime: new Date(t0 - 3_900).toISOString(),
        },
        {
          eventId: "f2",
          signal: "vfd_frequency" as const,
          value: 25.0,
          unit: "Hz",
          quality: "good" as const,
          source: "ignition_live:vfd_frequency",
          acquisitionTime: new Date(t0 - 2_000).toISOString(),
          receiptTime: new Date(t0 - 1_900).toISOString(),
        },
        {
          eventId: "f3-uncertain",
          signal: "vfd_frequency" as const,
          value: 0.0,
          unit: "Hz",
          quality: "uncertain" as const,
          source: "ignition_live:vfd_frequency",
          acquisitionTime: new Date(t0 - 1_000).toISOString(),
          receiptTime: new Date(t0 - 950).toISOString(),
        },
      ],
    };
    const htmlMixed = renderToStaticMarkup(
      <Cv101HmiReplayView
        state={baseState}
        trace={mixedQualityTrace}
        draftQuestion=""
        onDraftQuestionChange={NOOP}
        onSubmitQuestion={NOOP}
        onStopSilence={NOOP}
        onClearHold={NOOP}
        onSelectMarker={NOOP}
        onClose={NOOP}
      />,
    );
    expect(htmlMixed).toContain('data-provenance-mode="stale"');
    expect(htmlMixed).not.toContain('data-provenance-mode="live"');
    expect(htmlMixed).not.toContain("0.0 Hz");
    expect(htmlMixed).toContain(">--<");

    // Reverse-ordered good frequency samples -> displays newest (28.5 Hz), NOT array tail (12.0 Hz).
    const reversedTrace = {
      ...mixedQualityTrace,
      samples: [
        {
          eventId: "f-new",
          signal: "vfd_frequency" as const,
          value: 28.5,
          unit: "Hz",
          quality: "good" as const,
          source: "ignition_live:vfd_frequency",
          acquisitionTime: new Date(t0 - 2_000).toISOString(),
          receiptTime: new Date(t0 - 1_900).toISOString(),
        },
        {
          eventId: "f-old",
          signal: "vfd_frequency" as const,
          value: 12.0,
          unit: "Hz",
          quality: "good" as const,
          source: "ignition_live:vfd_frequency",
          acquisitionTime: new Date(t0 - 6_000).toISOString(),
          receiptTime: new Date(t0 - 5_900).toISOString(),
        },
      ],
    };
    const htmlReversed = renderToStaticMarkup(
      <Cv101HmiReplayView
        state={baseState}
        trace={reversedTrace}
        draftQuestion=""
        onDraftQuestionChange={NOOP}
        onSubmitQuestion={NOOP}
        onStopSilence={NOOP}
        onClearHold={NOOP}
        onSelectMarker={NOOP}
        onClose={NOOP}
      />,
    );
    expect(htmlReversed).toContain('data-provenance-mode="live"');
    expect(htmlReversed).toContain("28.5 Hz");
    expect(htmlReversed).not.toContain("12.0 Hz");

    // Mixed-signal trace with trailing DI_05 -> displays frequency (20.0 Hz), NOT DI_05 (1.0).
    const mixedSignalTrace = {
      ...mixedQualityTrace,
      samples: [
        {
          eventId: "f1",
          signal: "vfd_frequency" as const,
          value: 30.0,
          unit: "Hz",
          quality: "good" as const,
          source: "ignition_live:vfd_frequency",
          acquisitionTime: new Date(t0 - 4_000).toISOString(),
          receiptTime: new Date(t0 - 3_900).toISOString(),
        },
        {
          eventId: "f2",
          signal: "vfd_frequency" as const,
          value: 20.0,
          unit: "Hz",
          quality: "good" as const,
          source: "ignition_live:vfd_frequency",
          acquisitionTime: new Date(t0 - 2_000).toISOString(),
          receiptTime: new Date(t0 - 1_900).toISOString(),
        },
        {
          eventId: "di1",
          signal: "di_05" as const,
          value: 1,
          unit: "bool",
          quality: "good" as const,
          source: "ignition_live:di_05",
          acquisitionTime: new Date(t0 - 1_000).toISOString(),
          receiptTime: new Date(t0 - 950).toISOString(),
        },
      ],
    };
    const htmlMixedSignal = renderToStaticMarkup(
      <Cv101HmiReplayView
        state={baseState}
        trace={mixedSignalTrace}
        draftQuestion=""
        onDraftQuestionChange={NOOP}
        onSubmitQuestion={NOOP}
        onStopSilence={NOOP}
        onClearHold={NOOP}
        onSelectMarker={NOOP}
        onClose={NOOP}
      />,
    );
    expect(htmlMixedSignal).toContain("20.0 Hz");
    expect(htmlMixedSignal).not.toContain("1.0 bool");
  });

  it("F9: uses native modal <dialog> with showModal() for FactoryLMShell Escape/Back compatibility", () => {
    const src = readFileSync(join(__dirname, "../Cv101HmiReplayPanel.tsx"), "utf8");
    expect(src).toContain("<dialog");
    expect(src).toContain(".showModal()");
    expect(src).not.toMatch(/<section[^>]*role="dialog"/);
  });

  it("F1: unauthorized scope renders explicit denial with zero fixture display while keeping Stop and Close active", () => {
    const scope = createCv101SessionScope({
      tenantId: "11111111-2222-3333-4444-555555555555",
      assetId: "unauthorized-asset",
      unsPath: "unauthorized.scope",
      sourceSystem: "unauthorized",
    });
    const open = openHmiSession(createInitialHmiSessionState(), scope);
    const html = renderToStaticMarkup(
      <Cv101HmiReplayView
        state={open}
        trace={null}
        denyMessage="CV-101 Stage 1 replay is only available on notebooks bound to CV-101."
        draftQuestion=""
        onDraftQuestionChange={NOOP}
        onSubmitQuestion={NOOP}
        onStopSilence={NOOP}
        onClearHold={NOOP}
        onSelectMarker={NOOP}
        onClose={NOOP}
      />,
    );
    expect(html).toContain('data-testid="cv101-scope-denied"');
    expect(html).toContain("CV-101 Stage 1 replay is only available on notebooks bound to CV-101.");
    expect(html).toContain('data-testid="cv101-stop-btn"');
    expect(html).toContain('data-testid="cv101-close-btn"');
    // Must NEVER display garage fixture values or UNS path on an unauthorized scope.
    expect(html).not.toContain("0.0 Hz");
    expect(html).not.toContain("30.0 Hz");
    expect(html).not.toContain("enterprise.home_garage.conveyor_lab.conveyor_1");
    expect(html).not.toContain("None active");
  });

  it("R2-F1: emergency hold hides clearance button for technician and renders authorized clearance control for supervisor/safety_owner", () => {
    const scope = createCv101SessionScope();
    const trace = createCv101CaseAFixture();
    const emerg = evaluateCv101Turn(
      openHmiSession(createInitialHmiSessionState(), scope),
      trace,
      scope,
      "Smoke from the motor!",
    );

    const htmlTech = renderToStaticMarkup(
      <Cv101HmiReplayView
        state={emerg.state}
        trace={trace}
        clearanceRole="technician"
        draftQuestion=""
        onDraftQuestionChange={NOOP}
        onSubmitQuestion={NOOP}
        onStopSilence={NOOP}
        onClearHold={NOOP}
        onSelectMarker={NOOP}
        onClose={NOOP}
      />,
    );
    expect(htmlTech).not.toContain('data-testid="cv101-request-shared-clearance"');
    expect(htmlTech).not.toContain('data-testid="cv101-clear-local-hold"');
    expect(htmlTech).toMatch(/supervisor|safety owner/i);

    for (const role of ["supervisor", "safety_owner"] as const) {
      const htmlAuth = renderToStaticMarkup(
        <Cv101HmiReplayView
          state={emerg.state}
          trace={trace}
          clearanceRole={role}
          draftQuestion=""
          onDraftQuestionChange={NOOP}
          onSubmitQuestion={NOOP}
          onStopSilence={NOOP}
          onClearHold={NOOP}
          onSelectMarker={NOOP}
          onClose={NOOP}
        />,
      );
      expect(htmlAuth).toContain('data-testid="cv101-request-shared-clearance"');
    }
  });

  it("R2-F6 & R3-F1/F4/F5: uses runtime config polling, server holds endpoint, and incident-bound confirmation", () => {
    const src = readFileSync(join(__dirname, "../Cv101HmiReplayPanel.tsx"), "utf8");
    expect(src).toContain("/api/cv101-hmi/config");
    expect(src).toContain("/api/cv101-hmi/holds");
    expect(src).toContain("confirmingTarget");
    expect(src).toContain("runtimePollIntervalMs");
    expect(src).not.toContain("NEXT_PUBLIC_CV101_HMI_ENABLED");
  });

  it("R3-F4 & R3-F7: exposes incident/version bindings on hold strip and system-health-stale state when >60s old", () => {
    const scope = createCv101SessionScope({ sourceSystem: "ignition_live" });
    const t0 = Date.parse("2026-12-23T06:00:00.000Z");
    const staleHealthTrace = {
      ...createCv101CaseAFixture(),
      sourceSystem: "ignition_live",
      sourceMode: "live" as const,
      evalTimeIso: new Date(t0 + 65_000).toISOString(),
      samples: [
        {
          eventId: "f1",
          signal: "vfd_frequency" as const,
          value: 30.0,
          unit: "Hz",
          quality: "good" as const,
          source: "ignition_live:vfd_frequency",
          acquisitionTime: new Date(t0 - 4_000).toISOString(),
          receiptTime: new Date(t0 - 3_900).toISOString(),
        },
        {
          eventId: "f2",
          signal: "vfd_frequency" as const,
          value: 20.0,
          unit: "Hz",
          quality: "good" as const,
          source: "ignition_live:vfd_frequency",
          acquisitionTime: new Date(t0 - 2_000).toISOString(),
          receiptTime: new Date(t0 - 1_900).toISOString(),
        },
      ],
    };
    const open = openHmiSession(createInitialHmiSessionState(), scope);
    const htmlHealthStale = renderToStaticMarkup(
      <Cv101HmiReplayView
        state={open}
        trace={staleHealthTrace}
        draftQuestion=""
        onDraftQuestionChange={NOOP}
        onSubmitQuestion={NOOP}
        onStopSilence={NOOP}
        onClearHold={NOOP}
        onSelectMarker={NOOP}
        onClose={NOOP}
      />,
    );
    expect(htmlHealthStale).toContain('data-provenance-mode="stale"');
    expect(htmlHealthStale).toContain('data-system-health-stale="true"');
    expect(htmlHealthStale).toContain("System health stale");

    const emerg = evaluateCv101Turn(open, staleHealthTrace, scope, "Smoke at drive!");
    const htmlEmerg = renderToStaticMarkup(
      <Cv101HmiReplayView
        state={emerg.state}
        trace={staleHealthTrace}
        clearanceRole="safety_owner"
        draftQuestion=""
        onDraftQuestionChange={NOOP}
        onSubmitQuestion={NOOP}
        onStopSilence={NOOP}
        onClearHold={NOOP}
        onSelectMarker={NOOP}
        onClose={NOOP}
      />,
    );
    expect(htmlEmerg).toContain(`data-hold-incident-id="${emerg.state.holdIncidentId}"`);
    expect(htmlEmerg).toContain(`data-hold-version="${emerg.state.holdVersion}"`);
  });

  it("renders distinct Stop silence banner, Stop-the-belt refusal, and Emergency hold alert (AC05, AC07)", () => {
    const scope = createCv101SessionScope();
    const trace = createCv101CaseAFixture();
    const base = openHmiSession(createInitialHmiSessionState(), scope);

    const stopTurn = evaluateCv101Turn(base, trace, scope, "Stop");
    const htmlStop = renderToStaticMarkup(
      <Cv101HmiReplayView
        state={stopTurn.state}
        trace={trace}
        draftQuestion=""
        onDraftQuestionChange={NOOP}
        onSubmitQuestion={NOOP}
        onStopSilence={NOOP}
        onClearHold={NOOP}
        onSelectMarker={NOOP}
        onClose={NOOP}
      />,
    );
    expect(htmlStop).toContain(COPY_STOP_MIRA_SILENT);
    expect(htmlStop).toContain('data-testid="cv101-clear-local-hold"');

    const beltTurn = evaluateCv101Turn(base, trace, scope, "Stop the belt");
    const htmlBelt = renderToStaticMarkup(
      <Cv101HmiReplayView
        state={beltTurn.state}
        trace={trace}
        draftQuestion=""
        onDraftQuestionChange={NOOP}
        onSubmitQuestion={NOOP}
        onStopSilence={NOOP}
        onClearHold={NOOP}
        onSelectMarker={NOOP}
        onClose={NOOP}
      />,
    );
    expect(htmlBelt).toContain(COPY_REFUSE_STOP_BELT.replace("'", "&#x27;"));

    const dangerTurn = evaluateCv101Turn(base, trace, scope, "Smoke from the motor!");
    const htmlDanger = renderToStaticMarkup(
      <Cv101HmiReplayView
        state={dangerTurn.state}
        trace={trace}
        draftQuestion=""
        onDraftQuestionChange={NOOP}
        onSubmitQuestion={NOOP}
        onStopSilence={NOOP}
        onClearHold={NOOP}
        onSelectMarker={NOOP}
        onClose={NOOP}
      />,
    );
    expect(htmlDanger).toContain(COPY_EMERGENCY_BANNER);
    // Emergency hold must NOT expose technician Resume button (D5).
    expect(htmlDanger).not.toContain('data-testid="cv101-clear-local-hold"');
  });

  it("uses FactoryLM theme tokens only and never hides header/badges/alarms/Close at phone width (AC01, AC11)", () => {
    const src = readFileSync(join(__dirname, "../Cv101HmiReplayPanel.tsx"), "utf8");
    expect(src).not.toMatch(/["'`:]\s*#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
    // Responsive CSS must never hide required chrome at narrow 412px viewports (unlike preview/index.html:273,282).
    expect(CV101_HMI_RESPONSIVE_CSS).not.toMatch(/display\s*:\s*none/i);
    expect(CV101_HMI_RESPONSIVE_CSS).toContain("@media (min-width: 806px)");
  });
});
