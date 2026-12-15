/**
 * Deterministic Industrial Engineering Calculator Engine.
 *
 * Pure textbook engineering equations only — zero invented OEM ratings.
 * Every result carries its exact formula and explicit safety/code boundaries
 * (verify motor nameplates, NEC Table 430.250, and OEM manuals before acting).
 */

export interface OhmsLawInput {
  readonly voltage?: number | null;
  readonly current?: number | null;
  readonly resistance?: number | null;
  readonly power?: number | null;
}

export interface OhmsLawResult {
  readonly ok: true;
  readonly voltage: number;
  readonly current: number;
  readonly resistance: number;
  readonly power: number;
  readonly formula: string;
}

export interface CalcError {
  readonly ok: false;
  readonly error: string;
}

function pos(v: number | null | undefined): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

function round(n: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

export function calcOhmsLaw(input: OhmsLawInput): OhmsLawResult | CalcError {
  const hasV = pos(input.voltage);
  const hasI = pos(input.current);
  const hasR = pos(input.resistance);
  const hasP = pos(input.power);
  const count = [hasV, hasI, hasR, hasP].filter(Boolean).length;
  if (count !== 2) {
    return { ok: false, error: "Enter exactly two positive values (leave the other two blank)." };
  }

  let V: number;
  let I: number;
  let R: number;
  let P: number;
  let formula: string;

  if (hasV && hasI) {
    V = input.voltage!;
    I = input.current!;
    R = V / I;
    P = V * I;
    formula = "R = V / I,  P = V × I";
  } else if (hasV && hasR) {
    V = input.voltage!;
    R = input.resistance!;
    I = V / R;
    P = (V * V) / R;
    formula = "I = V / R,  P = V² / R";
  } else if (hasV && hasP) {
    V = input.voltage!;
    P = input.power!;
    I = P / V;
    R = (V * V) / P;
    formula = "I = P / V,  R = V² / P";
  } else if (hasI && hasR) {
    I = input.current!;
    R = input.resistance!;
    V = I * R;
    P = I * I * R;
    formula = "V = I × R,  P = I² × R";
  } else if (hasI && hasP) {
    I = input.current!;
    P = input.power!;
    V = P / I;
    R = P / (I * I);
    formula = "V = P / I,  R = P / I²";
  } else {
    R = input.resistance!;
    P = input.power!;
    I = Math.sqrt(P / R);
    V = Math.sqrt(P * R);
    formula = "I = √(P / R),  V = √(P × R)";
  }

  return {
    ok: true,
    voltage: round(V, 3),
    current: round(I, 3),
    resistance: round(R, 3),
    power: round(P, 3),
    formula,
  };
}

export interface ThreePhaseMotorInput {
  readonly horsepower: number;
  readonly lineVoltage: number;
  readonly efficiencyPct: number;
  readonly powerFactor: number;
}

export interface ThreePhaseMotorResult {
  readonly ok: true;
  readonly estimatedFla: number;
  readonly shaftKw: number;
  readonly electricalInputKw: number;
  readonly apparentKva: number;
  readonly formula: string;
}

export function calcThreePhaseMotor(input: ThreePhaseMotorInput): ThreePhaseMotorResult | CalcError {
  if (!pos(input.horsepower) || !pos(input.lineVoltage)) {
    return { ok: false, error: "Horsepower and line-to-line voltage must be positive numbers." };
  }
  if (!Number.isFinite(input.efficiencyPct) || input.efficiencyPct < 1 || input.efficiencyPct > 100) {
    return { ok: false, error: "Efficiency must be between 1% and 100%." };
  }
  if (!Number.isFinite(input.powerFactor) || input.powerFactor < 0.01 || input.powerFactor > 1) {
    return { ok: false, error: "Power factor must be between 0.01 and 1.00." };
  }

  const eff = input.efficiencyPct / 100;
  const shaftWatts = input.horsepower * 746;
  const inputWatts = shaftWatts / eff;
  const fla = inputWatts / (Math.sqrt(3) * input.lineVoltage * input.powerFactor);
  const kva = (Math.sqrt(3) * input.lineVoltage * fla) / 1000;

  return {
    ok: true,
    estimatedFla: round(fla, 2),
    shaftKw: round(shaftWatts / 1000, 2),
    electricalInputKw: round(inputWatts / 1000, 2),
    apparentKva: round(kva, 2),
    formula: "I = (HP × 746) / (√3 × V_LL × η × PF)",
  };
}

export interface SyncSpeedInput {
  readonly frequencyHz: number;
  readonly poles: number;
  readonly actualRpm?: number | null;
}

export interface SyncSpeedResult {
  readonly ok: true;
  readonly syncRpm: number;
  readonly slipRpm: number | null;
  readonly slipPct: number | null;
  readonly formula: string;
}

export function calcSyncSpeedAndSlip(input: SyncSpeedInput): SyncSpeedResult | CalcError {
  if (!pos(input.frequencyHz)) {
    return { ok: false, error: "Frequency (Hz) must be positive." };
  }
  if (!Number.isInteger(input.poles) || input.poles < 2 || input.poles % 2 !== 0) {
    return { ok: false, error: "Motor poles must be an even integer (2, 4, 6, 8, ...)." };
  }
  const syncRpm = (120 * input.frequencyHz) / input.poles;
  let slipRpm: number | null = null;
  let slipPct: number | null = null;
  if (input.actualRpm !== undefined && input.actualRpm !== null && Number.isFinite(input.actualRpm)) {
    if (input.actualRpm < 0 || input.actualRpm > syncRpm) {
      return { ok: false, error: `Actual rotor RPM must be between 0 and synchronous speed (${round(syncRpm, 1)} RPM).` };
    }
    slipRpm = round(syncRpm - input.actualRpm, 2);
    slipPct = round(((syncRpm - input.actualRpm) / syncRpm) * 100, 2);
  }
  return {
    ok: true,
    syncRpm: round(syncRpm, 2),
    slipRpm,
    slipPct,
    formula: "Ns = (120 × f) / P,  Slip % = ((Ns − Nr) / Ns) × 100",
  };
}

export interface Loop4to20Input {
  readonly mode: "ma_to_eng" | "eng_to_ma";
  readonly value: number;
  readonly lrv: number;
  readonly urv: number;
}

export type LoopHealthStatus =
  | "WIRE_BREAK"
  | "UNDER_RANGE"
  | "NORMAL"
  | "OVER_RANGE"
  | "SATURATED_FAULT";

export interface Loop4to20Result {
  readonly ok: true;
  readonly milliamps: number;
  readonly percentSpan: number;
  readonly engineeringValue: number;
  readonly status: LoopHealthStatus;
  readonly statusMessage: string;
  readonly formula: string;
}

export function calcLoop4to20mA(input: Loop4to20Input): Loop4to20Result | CalcError {
  if (!Number.isFinite(input.value) || !Number.isFinite(input.lrv) || !Number.isFinite(input.urv)) {
    return { ok: false, error: "Input value, LRV, and URV must be valid numbers." };
  }
  const span = input.urv - input.lrv;
  if (span === 0) {
    return { ok: false, error: "URV and LRV cannot be equal (span must be non-zero)." };
  }

  let milliamps: number;
  let percentSpan: number;
  let engineeringValue: number;

  if (input.mode === "ma_to_eng") {
    milliamps = input.value;
    percentSpan = ((milliamps - 4) / 16) * 100;
    engineeringValue = input.lrv + (percentSpan / 100) * span;
  } else {
    engineeringValue = input.value;
    percentSpan = ((engineeringValue - input.lrv) / span) * 100;
    milliamps = 4 + (percentSpan / 100) * 16;
  }

  let status: LoopHealthStatus;
  let statusMessage: string;
  if (milliamps <= 3.6) {
    status = "WIRE_BREAK";
    statusMessage = "≤ 3.6 mA — NAMUR NE43 low-side failure indication (not a single definitive cause; may indicate downscale transmitter fault, open loop, or lost loop supply — verify against applicable device documentation).";
  } else if (milliamps < 4.0) {
    status = "UNDER_RANGE";
    statusMessage = "3.6–4.0 mA — Below nominal live zero (3.8 mA is the NAMUR NE43 lower measuring limit; check process/transmitter zero against device documentation).";
  } else if (milliamps <= 20.0) {
    status = "NORMAL";
    statusMessage = "4.0–20.0 mA — Within normal live-zero operating span.";
  } else if (milliamps < 21.0) {
    status = "OVER_RANGE";
    statusMessage = "20.0–21.0 mA — Above full scale (20.5 mA is the NAMUR NE43 upper measuring limit; check process over-range against device documentation).";
  } else {
    status = "SATURATED_FAULT";
    statusMessage = "≥ 21.0 mA — NAMUR NE43 high-side failure indication (not a single definitive cause; may indicate upscale transmitter fault, shorted loop, or over-range fault — verify against applicable device documentation).";
  }

  return {
    ok: true,
    milliamps: round(milliamps, 3),
    percentSpan: round(percentSpan, 2),
    engineeringValue: round(engineeringValue, 3),
    status,
    statusMessage,
    formula: "% = ((mA − 4) / 16) × 100,  Eng = LRV + (% / 100) × (URV − LRV)",
  };
}

export interface HydraulicCylinderInput {
  readonly boreDiameterIn: number;
  readonly rodDiameterIn: number;
  readonly pressurePsi: number;
  readonly flowGpm: number;
}

export interface HydraulicCylinderResult {
  readonly ok: true;
  readonly blindAreaSqIn: number;
  readonly rodEndAreaSqIn: number;
  readonly extendForceLbf: number;
  readonly retractForceLbf: number;
  readonly extendSpeedInPerMin: number;
  readonly retractSpeedInPerMin: number;
  readonly formula: string;
}

export function calcHydraulicCylinder(input: HydraulicCylinderInput): HydraulicCylinderResult | CalcError {
  if (!pos(input.boreDiameterIn) || !pos(input.pressurePsi) || !pos(input.flowGpm)) {
    return { ok: false, error: "Bore diameter, pressure (PSI), and flow (GPM) must be positive." };
  }
  if (!Number.isFinite(input.rodDiameterIn) || input.rodDiameterIn < 0 || input.rodDiameterIn >= input.boreDiameterIn) {
    return { ok: false, error: "Rod diameter must be >= 0 and strictly smaller than bore diameter." };
  }

  const blindArea = Math.PI * (input.boreDiameterIn / 2) ** 2;
  const rodArea = Math.PI * (input.rodDiameterIn / 2) ** 2;
  const rodEndArea = blindArea - rodArea;
  const extendForce = input.pressurePsi * blindArea;
  const retractForce = input.pressurePsi * rodEndArea;
  // 1 US gallon = 231 cubic inches
  const cubicInPerMin = input.flowGpm * 231;
  const extendSpeed = cubicInPerMin / blindArea;
  const retractSpeed = cubicInPerMin / rodEndArea;

  return {
    ok: true,
    blindAreaSqIn: round(blindArea, 3),
    rodEndAreaSqIn: round(rodEndArea, 3),
    extendForceLbf: round(extendForce, 1),
    retractForceLbf: round(retractForce, 1),
    extendSpeedInPerMin: round(extendSpeed, 1),
    retractSpeedInPerMin: round(retractSpeed, 1),
    formula: "A = π(D/2)²,  F = P × A,  v (in/min) = (GPM × 231) / A",
  };
}

export interface PneumaticCylinderInput {
  readonly boreDiameterIn: number;
  readonly rodDiameterIn: number;
  readonly strokeIn: number;
  readonly pressurePsig: number;
  readonly cyclesPerMin: number;
}

export interface PneumaticCylinderResult {
  readonly ok: true;
  readonly extendForceLbf: number;
  readonly retractForceLbf: number;
  readonly compressionRatio: number;
  readonly scfmConsumption: number;
  readonly formula: string;
}

export function calcPneumaticCylinder(input: PneumaticCylinderInput): PneumaticCylinderResult | CalcError {
  if (!pos(input.boreDiameterIn) || !pos(input.strokeIn) || !pos(input.pressurePsig) || !pos(input.cyclesPerMin)) {
    return { ok: false, error: "Bore, stroke, pressure (PSIG), and cycles/min must be positive." };
  }
  if (!Number.isFinite(input.rodDiameterIn) || input.rodDiameterIn < 0 || input.rodDiameterIn >= input.boreDiameterIn) {
    return { ok: false, error: "Rod diameter must be >= 0 and strictly smaller than bore diameter." };
  }

  const blindArea = Math.PI * (input.boreDiameterIn / 2) ** 2;
  const rodArea = Math.PI * (input.rodDiameterIn / 2) ** 2;
  const rodEndArea = blindArea - rodArea;
  const extendForce = input.pressurePsig * blindArea;
  const retractForce = input.pressurePsig * rodEndArea;
  const compressionRatio = (input.pressurePsig + 14.7) / 14.7;
  // Double-acting full cycle = extend volume + retract volume (in³), converted to ft³ (/ 1728)
  const displacedCuFtPerMin = ((blindArea + rodEndArea) * input.strokeIn * input.cyclesPerMin) / 1728;
  const scfm = displacedCuFtPerMin * compressionRatio;

  return {
    ok: true,
    extendForceLbf: round(extendForce, 1),
    retractForceLbf: round(retractForce, 1),
    compressionRatio: round(compressionRatio, 2),
    scfmConsumption: round(scfm, 2),
    formula: "CR = (PSIG + 14.7) / 14.7,  SCFM = ((A_blind + A_rod_end) × Stroke × CPM / 1728) × CR",
  };
}

export interface NameplateDecodeInput {
  readonly voltage: number;
  readonly horsepower: number;
  readonly fla: number;
  readonly rpm: number;
  readonly frequencyHz: number;
  readonly serviceFactor: number;
  readonly insulationClass: "A" | "B" | "F" | "H";
  readonly enclosure: "TEFC" | "ODP" | "TENV" | "XP";
  readonly nemaDesign: "A" | "B" | "C" | "D";
}

export interface NameplateDecodeResult {
  readonly ok: true;
  readonly inferredPoles: number;
  readonly syncRpm: number;
  readonly slipPct: number;
  readonly serviceFactorAmps: number;
  readonly overloadTripGuidance: string;
  readonly maxWindingTempC: number;
  readonly enclosureMeaning: string;
  readonly nemaDesignMeaning: string;
  readonly vfdChecks: readonly string[];
}

const INSULATION_MAX_TEMP_C: Readonly<Record<"A" | "B" | "F" | "H", number>> = {
  A: 105,
  B: 130,
  F: 155,
  H: 180,
};

const ENCLOSURE_INFO: Readonly<Record<"TEFC" | "ODP" | "TENV" | "XP", string>> = {
  TEFC: "Totally Enclosed Fan Cooled — external shaft fan blows air over frame fins; standard for dusty/general industrial floors (high-pressure washdown requires an IP66/IP69K washdown-duty motor).",
  ODP: "Open Drip Proof — ventilated frame for clean, dry indoor environments; do not expose to conductive dust or sprays.",
  TENV: "Totally Enclosed Non-Ventilated — relies on natural convection with no shaft fan (does not lose shaft-fan airflow at low VFD speeds, though rated continuous torque/thermal limits still apply).",
  XP: "Explosion Proof — hazardous location enclosure; never modify housing, conduit seals, or run on a VFD without explicit hazardous-location inverter approval.",
};

const DESIGN_INFO: Readonly<Record<"A" | "B" | "C" | "D", string>> = {
  A: "NEMA Design A — normal starting torque, higher locked-rotor current than Design B.",
  B: "NEMA Design B — standard industrial motor (normal starting torque, low starting current, <5% slip) for fans, pumps, conveyors.",
  C: "NEMA Design C — high starting torque, low starting current (loaded conveyors, crushers, reciprocating compressors).",
  D: "NEMA Design D — very high starting torque, high slip (5–13%), heavy shock loads (hoists, punch presses).",
};

export function decodeMotorNameplate(input: NameplateDecodeInput): NameplateDecodeResult | CalcError {
  if (!pos(input.voltage) || !pos(input.horsepower) || !pos(input.fla) || !pos(input.rpm) || !pos(input.frequencyHz)) {
    return { ok: false, error: "Voltage, HP, FLA, RPM, and frequency must be positive numbers." };
  }
  if (!Number.isFinite(input.serviceFactor) || input.serviceFactor < 1 || input.serviceFactor > 1.5) {
    return { ok: false, error: "Service factor must be between 1.00 and 1.50." };
  }
  const maxSyncRpm = (120 * input.frequencyHz) / 2;
  if (input.rpm > maxSyncRpm) {
    return {
      ok: false,
      error: `Base RPM (${input.rpm}) exceeds 2-pole synchronous speed (${maxSyncRpm} RPM at ${input.frequencyHz} Hz). Check frequency or RPM.`,
    };
  }

  // Infer nearest valid synchronous speed >= actual RPM (poles 2..12)
  let inferredPoles = 4;
  let bestSync = (120 * input.frequencyHz) / 4;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const poles of [2, 4, 6, 8, 10, 12]) {
    const sync = (120 * input.frequencyHz) / poles;
    if (sync >= input.rpm) {
      const diff = sync - input.rpm;
      if (diff < bestDiff) {
        bestDiff = diff;
        inferredPoles = poles;
        bestSync = sync;
      }
    }
  }

  const slipPct = round(((bestSync - input.rpm) / bestSync) * 100, 2);
  const serviceFactorAmps = round(input.fla * input.serviceFactor, 2);
  const overloadMaxFactor = input.serviceFactor >= 1.15 ? "125%" : "115%";
  const overloadTripGuidance = `NEC 430.32(A)(1) max ultimate trip threshold: up to ${overloadMaxFactor} of nameplate FLA (${round(input.fla * (input.serviceFactor >= 1.15 ? 1.25 : 1.15), 2)} A; 125% applies to SF ≥ 1.15 or ≤ 40°C temp rise). Do NOT dial this multiplied number into a VFD or adjustable overload relay — set the relay/VFD motor FLA parameter to 100% nameplate FLA (${input.fla} A) per OEM manual.`;

  const vfdChecks: string[] = [
    `Enter exact nameplate Voltage (${input.voltage} V), FLA (${input.fla} A), Base Freq (${input.frequencyHz} Hz), and Base RPM (${input.rpm} RPM) into the VFD motor parameters before autotuning.`,
    input.insulationClass === "F" || input.insulationClass === "H"
      ? `Insulation Class ${input.insulationClass} (${INSULATION_MAX_TEMP_C[input.insulationClass]}°C hot-spot) is common on inverter-duty motors, but confirm explicit NEMA MG 1 Part 31 inverter rating on the nameplate.`
      : `Insulation Class ${input.insulationClass} (${INSULATION_MAX_TEMP_C[input.insulationClass]}°C) is generally NOT rated for VFD PWM dv/dt spikes without OEM verification or an output dV/dt filter.`,
    input.enclosure === "XP"
      ? "HAZARDOUS LOCATION STOP: Explosion-proof motors require explicit UL/CSA Division/Zone inverter-duty approval and thermostat interlocks before connecting to any VFD."
      : input.enclosure === "TENV"
        ? "TENV has no shaft fan, so cooling does not drop with shaft speed like TEFC/ODP—still verify OEM continuous-duty turndown torque rating."
        : "Verify minimum continuous cooling speed for TEFC/ODP motors if running below 30 Hz under constant-torque load (shaft fan airflow drops sharply with speed).",
  ];

  return {
    ok: true,
    inferredPoles,
    syncRpm: round(bestSync, 1),
    slipPct,
    serviceFactorAmps,
    overloadTripGuidance,
    maxWindingTempC: INSULATION_MAX_TEMP_C[input.insulationClass],
    enclosureMeaning: ENCLOSURE_INFO[input.enclosure],
    nemaDesignMeaning: DESIGN_INFO[input.nemaDesign],
    vfdChecks,
  };
}
