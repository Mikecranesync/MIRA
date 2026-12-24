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
