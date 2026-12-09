import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { answerOffline } from "../src/offline/offline-router";
import { OFFLINE_PACK_SHA256, searchPack } from "../src/offline/pack-search";

const pack = fileURLToPath(new URL("../public/assets/databases/mira_offline_packs.db", import.meta.url));
const db = new DatabaseSync(pack, { readOnly: true });
const search = (question: string) => searchPack(question, async <Row>(sql: string, params: string[]) =>
  db.prepare(sql).all(...params) as Row[],
);

afterAll(() => db.close());

describe("bundled offline drive packs", () => {
  it("matches the authorized asset and opens with SQLite integrity intact", () => {
    expect(createHash("sha256").update(readFileSync(pack)).digest("hex")).toBe(OFFLINE_PACK_SHA256);
    expect(db.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" });
  });

  it("stops the energized clamp-meter case before reading the pack", async () => {
    const lookup = vi.fn(search);
    const result = await answerOffline("How do I measure current on a live 480V motor starter with a clamp meter?", lookup);
    expect(result.evidenceLabel).toBe("OFFLINE — Safety Interlock");
    expect(result.safetyTrigger).toContain("energized_diagnostics");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("finds PowerFlex 40 F2 and marks the missing OEM page as unavailable", async () => {
    const result = await answerOffline("PowerFlex 40 fault F2", search);
    expect(result.answer).toContain("Auxiliary Input");
    expect(result.answer).toContain("powerflex_40, shipped pack, manual page unavailable");
    expect(result.answer).not.toMatch(/PowerFlex 400/i);
    expect(result.evidenceLabel).toBe("OFFLINE — Pack Reference");
    expect(result.citations).toEqual([]);
  });

  it("labels a shipped manual match and preserves the recorded page labels", async () => {
    const result = await answerOffline("GS10 P01.22", search);
    expect(result.evidenceLabel).toBe("OFFLINE — Verified Pack");
    expect(result.answer).toMatch(/printed p\. 4-70, PDF p\. 4-70/);
  });

  it.each([
    ["Danfoss Overvoltage", /overvoltage/i],
    ["LOTO electrical", /LOTO procedure for electrical equipment/i],
  ])("finds the public reference for %s", async (question, title) => {
    const result = await answerOffline(question, search);
    expect(result.answer).toMatch(title);
    expect(result.evidenceLabel).toBe("OFFLINE — Pack Reference");
  });

  it.each([
    ["GS10", /GS10/i],
    ["Magnetek", /IMPULSE G\+ Mini/i],
  ])("maps PowerFlex 525 to %s using shared concepts and recorded pages", async (target, model) => {
    const result = await answerOffline(`Swap PowerFlex 525 to ${target}`, search);
    expect(result.answer).toContain("Acceleration Ramp Time 1");
    expect(result.answer).toMatch(model);
    expect(result.answer).toMatch(/p(?:df)?[. :]+\d/i);
    expect(result.answer).toContain("Confirm the destination model");
  });

  it("includes all bundled packs and excludes ABB DSP overloads from the crosswalk", () => {
    expect(db.prepare(
      "SELECT COUNT(DISTINCT doc_id) AS packs, COUNT(*) AS items FROM pack_items",
    ).get()).toMatchObject({ packs: 129, items: 3752 });
    expect(db.prepare("SELECT COUNT(*) AS mappings FROM concept_mappings").get())
      .toMatchObject({ mappings: 484 });
    expect(db.prepare(`
      SELECT DISTINCT doc_id FROM pack_items
      WHERE doc_id IN (
        'ABB-ACS355', 'SIEMENS-G120C', 'SIEMENS-S7-1200', 'SIEMENS-V20', 'YASKAWA-GA500',
        'ABB-ACS150', 'DANFOSS-FC51', 'DANFOSS-FC302', 'EATON-DG1', 'MITSUBISHI-FR-E800',
        'AUTOMATIONDIRECT-GS10-FULL', 'OMRON-MX2', 'ROCKWELL-COMPACTLOGIX-1769', 'ROCKWELL-MICRO820', 'ROCKWELL-SMC-50'
      )
      ORDER BY doc_id
    `).all().map((row) => row.doc_id)).toEqual([
      "ABB-ACS150",
      "ABB-ACS355",
      "AUTOMATIONDIRECT-GS10-FULL",
      "DANFOSS-FC302",
      "DANFOSS-FC51",
      "EATON-DG1",
      "MITSUBISHI-FR-E800",
      "OMRON-MX2",
      "ROCKWELL-COMPACTLOGIX-1769",
      "ROCKWELL-MICRO820",
      "ROCKWELL-SMC-50",
      "SIEMENS-G120C",
      "SIEMENS-S7-1200",
      "SIEMENS-V20",
      "YASKAWA-GA500",
    ]);
    expect(db.prepare(`
      SELECT COUNT(*) AS mappings
      FROM concept_mappings AS m
      JOIN pack_items AS i ON i.id = m.item_id
      WHERE i.doc_id = 'ABB-ACS355' AND i.code LIKE 'DSP%OVERLOAD'
    `).get()).toMatchObject({ mappings: 0 });
  });

  it.each([
    ["SINAMICS V20 F2", /Overvoltage/i, "SIEMENS-V20"],
    ["ABB ACS150 F0001", /OVERCURRENT/i, "ABB-ACS150"],
    ["Danfoss FC302 Alarm 29", /Heat Sink Temp/i, "DANFOSS-FC302"],
    ["Danfoss FC51 5-12", /Terminal 27 Digital Input/i, "DANFOSS-FC51"],
    ["Eaton DG1 WARNING", /PowerXL DG1 General Purpose Drive WARNING/i, "EATON-DG1"],
    ["FR-E800 E.SAF", /Safety circuit fault/i, "MITSUBISHI-FR-E800"],
    ["Micro820 0x0001", /Connection failure/i, "ROCKWELL-MICRO820"],
    ["SMC-50 Underload Fault", /Underload Fault/i, "ROCKWELL-SMC-50"],
    ["GS10 ocA", /Over-current during acceleration/i, "AUTOMATIONDIRECT-GS10-FULL"],
  ])("finds %s through the offline answer path", async (question, title, docId) => {
    const result = await answerOffline(question, search);
    expect(result.answer).toMatch(title);
    expect(result.answer).toContain(docId);
    expect(result.evidenceLabel).toBe("OFFLINE — Pack Reference");
  });

  it.each([
    ["GS2 oL1", "Internal electronic overload trip", "AUTOMATIONDIRECT_GS2, PDF p. 144"],
    ["GS20 ocA", "Over-current during acceleration", "AUTOMATIONDIRECT_GS20, PDF p. 115"],
    ["GS30 oH2", "Heatsink overheating", "AUTOMATIONDIRECT_HVAC_DRIVES, PDF p. 118"],
    ["Schneider ATV320 OCF", "Overcurrent", "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING, PDF p. 71"],
    ["Schneider ATV320 ObF", "DC bus overvoltage", "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING, PDF p. 71"],
    ["Schneider ATV320 ACC", "[Acceleration]", "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING, PDF p. 100"],
    ["Schneider ATV630 OCF", "[Overcurrent]", "SCHNEIDER_ALTIVAR_ATV630_PROGRAMMING, PDF p. 672"],
    ["Schneider ATV630 ACC", "[Acceleration]", "SCHNEIDER_ALTIVAR_ATV630_PROGRAMMING, PDF p. 365"],
    ["Schneider ATV630 DEC", "[Deceleration]", "SCHNEIDER_ALTIVAR_ATV630_PROGRAMMING, PDF p. 365"],
    ["SEW MOVITRAC LTE-B O-I", "Overcurrent at inverter output", "SEW_MOVITRAC_LTE_B_OPERATING_INSTRUCTIONS, PDF p. 40"],
    ["SEW MOVITRAC LTE-B P-01", "Max. speed", "SEW_MOVITRAC_LTE_B_OPERATING_INSTRUCTIONS, PDF p. 43"],
    ["SEW MOVITRAC LTE-B P-02", "Minimum speed", "SEW_MOVITRAC_LTE_B_OPERATING_INSTRUCTIONS, PDF p. 43"],
    ["SEW MOVITRAC LTE-B P-03", "Acceleration", "SEW_MOVITRAC_LTE_B_OPERATING_INSTRUCTIONS, PDF p. 43"],
    ["SEW MOVITRAC LTE-B P-04", "Deceleration", "SEW_MOVITRAC_LTE_B_OPERATING_INSTRUCTIONS, PDF p. 43"],
    ["SINAMICS G120 CU240 F30027", "Precharging DC link time monitoring", "SIEMENS_SINAMICS_G120_CU240, PDF p. 910"],
    ["SINAMICS G120C F30011", "Line phase failure in main circuit", "SIEMENS_SINAMICS_G120C_LIST, PDF p. 728"],
    ["SINAMICS G120 CU240 p1120", "Ramp-function generator ramp-up time", "SIEMENS_SINAMICS_G120_CU240, PDF p. 587"],
    ["SINAMICS G120C p1120", "Ramp-function generator ramp-up time", "SIEMENS_SINAMICS_G120C_LIST, PDF p. 449"],
    ["SINAMICS G120X F30002", "DC link voltage overvoltage", "SIEMENS_SINAMICS_G120X, PDF p. 845"],
    ["SINAMICS G120 CU240B-2 DP r2054", "PROFIBUS status", "SIEMENS_SINAMICS_G120_CU240B_2_DP, PDF p. 304"],
    ["SINAMICS G120 CU240E-2 PN r8854", "PROFINET state", "SIEMENS_SINAMICS_G120_CU240E_2_PN, PDF p. 411"],
    ["SINAMICS G120C CAN r8610", "CAN First Server SDO", "SIEMENS_SINAMICS_G120C_CAN, PDF p. 315"],
    ["SINAMICS S120 CU310-2 PN X23", "HTL/TTL/SSI encoder interface", "SIEMENS_SINAMICS_S120_CU310_2_PN, PDF p. 265"],
    ["SINAMICS S120 CU310-2 PN X100", "DRIVE-CLiQ interface", "SIEMENS_SINAMICS_S120_CU310_2_PN, PDF p. 268"],
    ["SINAMICS S120 CU310-2 PN X127", "LAN (Ethernet)", "SIEMENS_SINAMICS_S120_CU310_2_PN, PDF p. 274"],
    ["SINAMICS S120 CU310-2 DP X21", "PROFIBUS interface", "SIEMENS_SINAMICS_S120_CU310_2_DP, PDF p. 290"],
    ["Danfoss FC 202 5.1.1", "When to Consider Derating", "DANFOSS_FC202_DESIGN_GUIDE, PDF p. 117"],
    ["Danfoss FC 301 programmable digital inputs", "Programmable digital inputs", "DANFOSS_FC301_CONTROL_REFERENCE, PDF p. 72"],
    ["Interroll MultiControl fault 21", "Network communication error", "INTERROLL_MULTICONTROL_AI_BI, PDF p. 62"],
    ["Kinetix 300 E04", "Motor overtemperature.", "ROCKWELL_KINETIX_300, PDF p. 155"],
    ["PowerFlex 4 d003", "Output Current", "ROCKWELL_POWERFLEX_4, PDF p. 41"],
    ["PowerFlex 400 b003", "Output Current", "ROCKWELL_POWERFLEX_400, PDF p. 47"],
    ["PowerFlex 523 series B t088", "Analog Out Sel", "ROCKWELL_POWERFLEX_523_SERIES_B_QUICK_START, PDF p. 13"],
    ["PowerFlex 700 vector parameter 003", "Output Current", "ROCKWELL_POWERFLEX_700_VECTOR, PDF p. 21"],
    ["PowerFlex 753 TB1", "I/O terminal block", "ROCKWELL_POWERFLEX_753_MAIN_BOARD, PDF p. 233"],
    ["SMC Flex F44", "V24 Recovery", "ROCKWELL_SMC_FLEX_CONTROLLER, PDF p. 105"],
    ["Lexium 32A CANopen 0602 0000 hex", "Object does not exist in object dictionary", "SCHNEIDER_LEXIUM_32A_CANOPEN, PDF p. 62"],
    ["ABB ACS310 parameter 2202", "acceleration time 1", "ABB_ACS310, PDF p. 32"],
    ["FR-D700 parameter 7", "Acceleration time", "MITSUBISHI_FR_D700, PDF p. 33"],
    ["FR-E700 parameter 7", "Acceleration time", "MITSUBISHI_FR_E700, PDF p. 38"],
    ["ABB ACS580 parameter 23.12", "Acceleration time 1", "ABB_ACS580_FIRMWARE, PDF p. 83"],
    ["ABB ACS880-01 ZCU-12 X205", "Memory unit connection", "ABB_ACS880_01_ZCU_12, PDF p. 126"],
    ["Delta VFD-E parameter 01.09", "Acceleration Time 1", "DELTA_VFD_E, PDF p. 103"],
    ["Yaskawa GA500 parameter C1-01", "Acceleration Time 1", "YASKAWA_GA500_PROGRAMMING, PDF p. 206"],
    ["Yaskawa GA700 GA70C parameter U1-02", "Output frequency", "YASKAWA_GA700_GA70C_TECHNICAL, PDF p. 611"],
    ["Eaton PowerXL DA1 connection terminals", "connection terminals", "EATON_POWERXL_DA1_WIRING_MANUAL, PDF p. 387"],
    ["Eaton PowerXL DC1 IP66", "IP66/NEMA 4x", "EATON_POWERXL_DC1_IP66, PDF p. 383"],
    ["Eaton PowerXL DE1 configuration module", "Configuration module", "EATON_POWERXL_DE1, PDF p. 367"],
    ["Eaton PowerXL DE11 CANopen", "CANopen on-board", "EATON_POWERXL_DE11_CANOPEN, PDF p. 369"],
    ["Eaton PowerXL DM1 Pro integrated web server", "Integrated web server", "EATON_POWERXL_DM1, PDF p. 375"],
    ["Eaton Rapid Link 5 RASP5 AS-Interface", "Block diagram RASP5", "EATON_RAPID_LINK_RASP5, PDF p. 392"],
    ["ATV340 CN4", "PTO (Pulse Train Output)", "SCHNEIDER_ALTIVAR_ATV340_INSTALLATION, PDF p. 126"],
    ["WEG CFW-11W P0001", "Speed Reference", "WEG_CFW11W, PDF p. 55"],
  ])("cites the exact PDF page for %s", async (question, title, reference) => {
    const result = await answerOffline(question, search);
    expect(result.answer).toContain(title);
    expect(result.answer).toContain(reference);
    expect(result.evidenceLabel).toBe("OFFLINE — Pack Reference");
  });

  describe.each([
    {
      terse: "Schneider ATV630 OCF",
      docId: "SCHNEIDER_ALTIVAR_ATV630_PROGRAMMING",
      code: "OCF",
      page: "672",
      questions: [
        "Schneider ATV630 OCF keeps appearing",
        "I keep seeing OCF on a Schneider Electric Altivar ATV630.",
        "My ATV630 shows (OCF) every morning.",
      ],
    },
    {
      terse: "MOVITRAC LTE-B P-01",
      docId: "SEW_MOVITRAC_LTE_B_OPERATING_INSTRUCTIONS",
      code: "P-01",
      page: "43",
      questions: ["MOVITRAC LTE-B P-01 setting keeps changing"],
    },
    {
      terse: "MOVITRAC LTE-B O-I",
      docId: "SEW_MOVITRAC_LTE_B_OPERATING_INSTRUCTIONS",
      code: "O-I",
      page: "40",
      questions: ["MOVITRAC LTE-B O-I keeps appearing", "I see (O-I) on my SEW MOVITRAC LTE-B."],
    },
  ])("ordinary wording for $terse", ({ terse, docId, code, page, questions }) => {
    it.each(questions)("keeps the same cited pack entry for %s", async (question) => {
      const expected = await search(terse);
      expect(expected).toMatchObject({ kind: "lookup", items: [{ doc_id: docId, code, pdf_page: page }] });
      expect(await search(question)).toEqual(expected);

      const answer = await answerOffline(question, search);
      expect(answer.evidenceLabel).toBe("OFFLINE — Pack Reference");
      expect(answer.answer).toContain(`${docId}, PDF p. ${page}`);
    });
  });

  it.each([
    "Schneider ATV650 OCF keeps appearing",
    "Schneider ATV6300 OCF keeps appearing",
    "Schneider ATV650 OCF keeps appearing, unlike on an ATV630",
    "Schneider ATV630 OCF1 keeps appearing",
    "Schneider ATV630 OCF-1 keeps appearing",
    "Schneider ATV630 OCF_1 keeps appearing",
    "Schneider ATV630 OCF and ACC keep appearing",
    "MOVITRAC LTP-B P-01 setting keeps changing",
    "MOVITRAC LTE-B+ O-I keeps appearing",
    "MOVITRAC LTE-B or LTP-B O-I keeps appearing",
    "MOVITRAC LTE-B P-010 setting keeps changing",
    "MOVITRAC LTE-B O-Ib keeps appearing",
    "MOVITRAC LTE-B O-I and P-01 keep appearing",
    "MOVITRAC LTE-B O-I and ATV630 OCF keep appearing",
  ])("keeps an ambiguous or unsupported lookup empty for %s", async (question) => {
    expect(await search(question)).toEqual({ kind: "lookup", items: [] });
  });

  it("limits the ATV340 connector reference to the documented drive frames", async () => {
    const result = await answerOffline("ATV340 CN4", search);
    expect(result.answer).toContain("Frame Sizes 1–3");
  });

  it("does not apply a CFW-11W parameter reference to a CFW500 drive", async () => {
    const result = await answerOffline("WEG CFW500 P0001", search);
    expect(result.answer).not.toContain("WEG_CFW11W");
    expect(result.citations).toEqual([]);
  });

  it("does not cite the CU310-2 PN connector table for a CU310-2 DP", async () => {
    const result = await answerOffline("SINAMICS S120 CU310-2 DP X100", search);
    expect(result.answer).not.toContain("SIEMENS_SINAMICS_S120_CU310_2_PN");
  });

  it.each([
    ["Schneider ATV320 OCF", "SCHNEIDER_ALTIVAR_ATV630_PROGRAMMING"],
    ["Schneider ATV650 OCF", "SCHNEIDER_ALTIVAR_ATV630_PROGRAMMING"],
    ["SEW MOVITRAC LTP-B P-03", "SEW_MOVITRAC_LTE_B_OPERATING_INSTRUCTIONS"],
    ["SINAMICS G120 CU240B-2 DP r8854", "SIEMENS_SINAMICS_G120_CU240E_2_PN"],
    ["SINAMICS G120C PN r8610", "SIEMENS_SINAMICS_G120C_CAN"],
    ["Danfoss FC 302 programmable digital inputs", "DANFOSS_FC301_CONTROL_REFERENCE"],
    ["Eaton PowerXL DE1 CANopen", "EATON_POWERXL_DE11_CANOPEN"],
    ["Eaton PowerXL DM1 Basic integrated web server", "EATON_POWERXL_DM1"],
    ["Eaton Rapid Link 5 RAMO5 AS-Interface", "EATON_RAPID_LINK_RASP5"],
    ["PowerFlex 755 TB1", "ROCKWELL_POWERFLEX_753_MAIN_BOARD"],
    ["SMC-50 F44", "ROCKWELL_SMC_FLEX_CONTROLLER"],
    ["PowerFlex 525 t088", "ROCKWELL_POWERFLEX_523_SERIES_B_QUICK_START"],
    ["ABB ACS880-04 ZCU-12 X205", "ABB_ACS880_01_ZCU_12"],
    ["Yaskawa GA500 U1-02", "YASKAWA_GA700_GA70C_TECHNICAL"],
  ])("keeps the cited reference scoped when asked about %s", async (question, otherModelDoc) => {
    const result = await answerOffline(question, search);
    expect(result.answer).not.toContain(otherModelDoc);
  });

  it("records the checksum of the repository extract for the Eaton wiring references", () => {
    expect(db.prepare(`
      SELECT COUNT(*) AS packs, COUNT(DISTINCT source_sha256) AS sources,
        COUNT(pdf_sha256) AS pdf_hashes, MIN(source_sha256) AS source_hash
      FROM pack_manifests
      WHERE source_sha256 IS NOT NULL
    `).get()).toMatchObject({
      packs: 6,
      sources: 1,
      pdf_hashes: 0,
      source_hash: "4f500f549ec2b6af6cc903c11759179da2261d05ec6a2d0b6387de0875e5b0ac",
    });
  });

  it("cites the CFW500 parameter label without inheriting an example setting", async () => {
    const result = await answerOffline("WEG CFW500 parameter P0100", search);
    expect(result.answer).toContain("Acceleration time");
    expect(result.answer).toContain("WEG_CFW500_POCKET_GUIDE, PDF p. 1");
    expect(result.answer).not.toMatch(/\b10\s*s\b/i);
  });

  it("returns general guidance for an unknown model and code", async () => {
    const result = await answerOffline("PowerFlex 400 F200001", search);
    expect(result.evidenceLabel).toBe("OFFLINE — General Guidance");
    expect(result.citations).toEqual([]);
  });

  it("matches Magnetek overcurrent via Rosetta Stone concepts and manufacturer FTS5", async () => {
    const result = await answerOffline("Magnetek overcurrent", search);
    expect(result.answer).toContain("Over Current");
    expect(result.answer).toContain("MAGNETEK_IMPULSE_G_MINI");
    expect(result.evidenceLabel).toBe("OFFLINE — Pack Reference");
  });

  it("surfaces verbatim-cited technical specs including ambient temperature and RX3i interfaces", async () => {
    const temp = await answerOffline("Magnetek Ambient Operating Temperature", search);
    expect(temp.answer).toContain("Ambient Operating Temperature");
    expect(temp.answer).toContain("MAGNETEK_IMPULSE_G_MINI");
    const rx3i = await answerOffline("RX3i Network Interfaces", search);
    expect(rx3i.answer).toContain("Network Interfaces");
    expect(rx3i.answer).toContain("EMERSON_PACSYSTEMS_RX3I_IO_DATASHEET, printed p. 2, PDF p. 2");
  });
});
