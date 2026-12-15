import type { EquipmentGuide, FaultEntry, GuideFaq, OemSourceCitation } from "./content-system.js";

export const FAULT_GUIDES_UPDATED = "2026-12-07";

interface FaultGuideFamily {
  readonly slug: string;
  readonly manufacturer: string;
  readonly model: string;
  readonly equipmentCategory?: string;
  readonly overviewPath?: string;
  readonly overviewSubtitle?: string;
  readonly manual: Omit<OemSourceCitation, "pages" | "verifiedDate" | "officialUrl"> & { readonly officialUrl: string };
}

interface FaultGuideTopic {
  readonly name: string;
  readonly faults: readonly (FaultEntry & { readonly pdfPage?: number })[];
  readonly pages: string;
  readonly section?: string;
  readonly pdfPage: number;
  readonly lede: string;
  readonly beforeReset: string;
  readonly faqs: readonly GuideFaq[];
}

const powerFlex525: FaultGuideFamily = {
  slug: "powerflex-525",
  manufacturer: "Rockwell Automation",
  model: "PowerFlex 525",
  overviewPath: "/powerflex-525-fault-codes",
  manual: {
    title: "PowerFlex 520-series Adjustable Frequency AC Drive User Manual",
    publicationNumber: "520-UM001O-EN-E",
    revision: "Revision O",
    publishedDate: "September 2025",
    section: "Chapter 4, Troubleshooting",
    officialUrl: "https://literature.rockwellautomation.com/idc/groups/literature/documents/um/520-um001_-en-e.pdf",
    scopeNote: "Use the PowerFlex 525 entries in this PowerFlex 520-series manual. Confirm the model from the drive label before applying the fault table.",
  },
};

const yaskawaGa500: FaultGuideFamily = {
  slug: "yaskawa-ga500",
  manufacturer: "Yaskawa",
  model: "GA500",
  manual: {
    title: "GA500 Drive Installation & Primary Operation",
    publicationNumber: "TOEP C7106173TA",
    revision: "Revision A",
    publishedDate: "March 2024",
    section: "Section 13, Troubleshooting",
    officialUrl: "https://www.yaskawa.com/delegate/getAttachment?cmd=documents&documentId=TOEPC7106173T&documentName=TOEPC7106173T.pdf",
    scopeNote: "This edition covers the U-spec GA500. Match the complete keypad code and confirm the applicable manual for your drive.",
  },
};

const abbAcs580: FaultGuideFamily = {
  slug: "abb-acs580",
  manufacturer: "ABB",
  model: "ACS580",
  overviewPath: "/abb-acs580-fault-codes",
  manual: {
    title: "ACS580 Standard Control Program Firmware Manual",
    publicationNumber: "3AXD50000016097",
    revision: "Revision J",
    publishedDate: "October 2025",
    section: "Fault tracing",
    officialUrl: "https://library.e.abb.com/public/d03c76db17d34239a838ed3baf814028/EN_ACS580_FW_J_A5.pdf",
    scopeNote: "Applies to the ACS580 standard control program. Use the hardware manual for your exact drive model for electrical safety instructions.",
  },
};

const durapulseGs10: FaultGuideFamily = {
  slug: "durapulse-gs10",
  manufacturer: "AutomationDirect",
  model: "DURApulse GS10",
  overviewPath: "/durapulse-gs10-fault-codes",
  manual: {
    title: "DURApulse GS10 AC Drive User Manual",
    publicationNumber: "GS10_UMW",
    revision: "1st Ed., Rev C",
    publishedDate: "October 20, 2026",
    section: "Chapter 6, Maintenance and Troubleshooting",
    officialUrl: "https://cdn.automationdirect.com/static/manuals/gs10m/gs10usermanual.pdf",
    scopeNote: "Applies to DURApulse GS10 AC drives. The keypad mnemonic and numeric fault-history ID identify the same manual entry.",
  },
};

const bulletin193E3Plus: FaultGuideFamily = {
  slug: "bulletin-193-e3-plus",
  manufacturer: "Rockwell Automation",
  model: "Bulletin 193 E3 / E3 Plus",
  equipmentCategory: "Solid-State Overload Relay",
  overviewPath: "/allen-bradley-e300-193-overload-fault-codes",
  overviewSubtitle: "Bulletin 193 overload fault-code index",
  manual: {
    title: "E3 & E3 Plus Solid-State Overload Relay User Manual",
    publicationNumber: "193-UM002I-EN-P",
    revision: "Revision I",
    publishedDate: "December 2011",
    section: "Chapter 9, Trip History and Snapshot (Table 8)",
    officialUrl: "https://literature.rockwellautomation.com/idc/groups/literature/documents/um/193-um002_-en-p.pdf",
    scopeNote: "Applies to Bulletin 193/592 E3 & E3 Plus solid-state overload relays (Cat. Nos. 193/592-EC1, -EC2, -EC3, -EC5), where Trip History Fault Code 4 is Ground Fault (p. 186). On the newer Bulletin 193 E300 (193-UM015F-EN-P, Table 35, printed p. 162 / PDF p. 164), Ground Fault is Code 3—confirm the exact catalog number on the relay nameplate.",
  },
};

const isolatedWork = "Leave covers closed. Before qualified personnel inspect wiring or internal components, follow site lockout/tagout, isolate all energy sources, allow stored energy to discharge, and verify zero energy using the applicable hardware manual.";

function faultGuides(family: FaultGuideFamily, topics: readonly FaultGuideTopic[]): EquipmentGuide[] {
  return topics.map((topic) => {
    const codes = topic.faults.map(({ code }) => code);
    const slug = `${family.slug}-${codes.join("-").toLowerCase()}`;
    const displayModel = family.overviewPath ? family.model : `${family.manufacturer} ${family.model}`;
    const heading = `${displayModel} ${codes.join(" and ")}`;
    const relatedLinks = [{ href: "/equipment", title: "Equipment guides", subtitle: "OEM manuals and fault-code references" }];
    if (family.overviewPath) {
      relatedLinks.unshift({ href: family.overviewPath, title: `${family.model} fault codes`, subtitle: family.overviewSubtitle ?? "Drive fault-code reference" });
    }
    return {
      kind: "fault",
      slug,
      path: `/${slug}`,
      aliases: [],
      manufacturer: family.manufacturer,
      exactModel: family.model,
      series: family.model,
      equipmentCategory: family.equipmentCategory ?? "Variable frequency drive",
      title: codes.length === 1
        ? `${heading} ${topic.name} | FactoryLM`
        : `${heading} Faults | FactoryLM`,
      metaDescription: `Troubleshoot ${heading} (${topic.name}). Find the OEM manual entry and what technicians can record safely before a reset.`,
      eyebrow: "OEM fault troubleshooting",
      h1: `${heading} · ${topic.name}`,
      lede: topic.lede,
      updated: FAULT_GUIDES_UPDATED,
      source: {
        ...family.manual,
        section: topic.section ?? family.manual.section,
        pages: topic.pages,
        officialUrl: `${family.manual.officialUrl}#page=${topic.pdfPage}`,
        verifiedDate: FAULT_GUIDES_UPDATED,
      },
      faults: topic.faults.map(({ pdfPage, ...fault }) => ({
        ...fault,
        manualUrl: `${family.manual.officialUrl}#page=${pdfPage ?? topic.pdfPage}`,
      })),
      clearing: {
        heading: "Before a reset",
        safetyNote: isolatedWork,
        steps: [
          "Use available records to capture the complete display code, model, event time, and preceding machine state.",
          topic.beforeReset,
          "Hand off the evidence and manual reference to the person responsible for diagnosing the trip and authorizing a restart.",
        ],
      },
      faqs: [...topic.faqs, {
        question: `What can I check safely after ${codes.join(" or ")} on a ${displayModel}?`,
        answer: "Review fault history, operator observations, and existing configuration records from a safe location. Follow site isolation procedures and the hardware manual before qualified staff open the drive or touch wiring.",
      }],
      relatedLinks,
    };
  });
}

export const FAULT_GUIDES: readonly EquipmentGuide[] = [
  ...faultGuides(powerFlex525, [
    {
      name: "UnderVoltage",
      faults: [
        {
          code: "F004",
          name: "UnderVoltage",
          faultType: "Type 1",
          pageRef: "p. 161",
          summary: "The drive detected DC bus voltage below its minimum operating level.",
          oemChecks: [
            "Review existing supply voltage trends for a dip around the fault time.",
            "Check facility event logs for a power interruption on the same feed.",
          ],
        },
      ],
      pages: "p. 161",
      pdfPage: 161,
      lede: "PowerFlex 525 F004 means the drive’s internal DC bus dropped below its minimum level, which can happen during a dip or interruption on the incoming AC supply.",
      beforeReset: "Record whether the code appeared at power-up or during normal operation and whether nearby equipment lost power at the same time.",
      faqs: [
        {
          question: "Can a brief power interruption cause PowerFlex 525 F004?",
          answer: "Yes. An interruption can pull the DC bus below its minimum, and a supply reading taken later can miss the event.",
        },
        {
          question: "Is PowerFlex 525 F004 an input voltage reading?",
          answer: "F004 reports that the drive’s internal DC bus went low. Incoming AC is one place to look for the cause.",
        },
      ],
    },
    {
      name: "OverVoltage",
      faults: [
        {
          code: "F005",
          name: "OverVoltage",
          faultType: "Type 1",
          pageRef: "p. 161",
          summary: "The drive detected DC bus voltage above its maximum operating level.",
          oemChecks: [
            "Review existing supply logs for high voltage or a brief spike near the fault.",
            "Check the machine’s event history for a stop or slowdown just before the trip.",
          ],
        },
      ],
      pages: "p. 161",
      pdfPage: 161,
      lede: "PowerFlex 525 F005 means the drive’s DC bus voltage rose above its limit, which can happen after an incoming voltage spike or when the motor feeds energy back to the drive.",
      beforeReset: "Record whether the trip followed a stop command and which load the machine was moving at the time.",
      faqs: [
        {
          question: "Why might PowerFlex 525 F005 appear during a stop?",
          answer: "As a moving load slows, the motor can feed energy back into the drive and raise DC bus voltage. The timing makes regeneration a possibility.",
        },
        {
          question: "Can the incoming AC supply cause PowerFlex 525 F005?",
          answer: "Yes. High incoming line voltage or a brief spike can raise the DC bus voltage enough to trip the drive.",
        },
      ],
    },
    {
      name: "Motor Overload",
      faults: [
        {
          code: "F007",
          name: "Motor Overload",
          faultType: "Type 1",
          pageRef: "p. 161",
          summary: "The drive’s internal electronic motor overload protection tripped.",
          oemChecks: [
            "Compare logged drive output current with the recorded P033 [Motor OL Current] setting.",
            "Review the recorded A530 [Boost Select] setting against the approved drive configuration.",
          ],
        },
      ],
      pages: "p. 161",
      pdfPage: 161,
      lede: "PowerFlex 525 F007 means the electronic motor overload protection tripped, so the machine load and the drive’s overload setting are the first clues to review.",
      beforeReset: "Record the product or load being run and any increase in load or cycle time leading up to the fault.",
      faqs: [
        {
          question: "Which PowerFlex 525 parameter is relevant to F007?",
          answer: "P033 [Motor OL Current] is the motor overload current setting. Rockwell also calls for checking A530 [Boost Select].",
        },
        {
          question: "Does PowerFlex 525 F007 identify which part is overloaded?",
          answer: "F007 identifies a trip of the drive’s motor overload protection. Load history and recorded drive settings help narrow down the cause.",
        },
      ],
    },
    {
      name: "HW OverCurrent",
      faults: [
        {
          code: "F012",
          name: "HW OverCurrent",
          faultType: "Type 2",
          pageRef: "p. 161",
          summary: "Drive output current exceeded the hardware current limit.",
          oemChecks: [
            "Review the load and current history around the fault for signs of excessive load.",
            "Compare recorded boost and DC braking settings with the approved drive configuration.",
          ],
        },
      ],
      pages: "p. 161",
      pdfPage: 161,
      lede: "PowerFlex 525 F012 means drive output current crossed the hardware limit, with load and programming among the possible causes.",
      beforeReset: "Record whether the trip happened during acceleration, steady running, or braking and note any recent programming changes.",
      faqs: [
        {
          question: "How does PowerFlex 525 F012 differ from F007?",
          answer: "F012 is a hardware output-current limit trip. F007 is an electronic motor overload trip.",
        },
        {
          question: "Which PowerFlex 525 settings are relevant to F012?",
          answer: "Rockwell lists A530 [Boost Select] and the DC braking settings as items to review alongside motor load.",
        },
      ],
    },
  ]),
  ...faultGuides(yaskawaGa500, [
    {
      name: "Overcurrent",
      faults: [
        {
          code: "oC",
          name: "Overcurrent",
          faultType: "Fault",
          pageRef: "pp. 118–120",
          summary: "Yaskawa lists excessive load, a short acceleration ramp, damaged motor insulation, and a ground fault on the drive output as possible causes.",
          oemChecks: [
            "Review the operator log for a heavier load or a change to the startup sequence.",
            "Compare the drive and motor ratings using available nameplate records.",
          ],
        },
      ],
      pages: "pp. 118–120",
      pdfPage: 118,
      lede: "A Yaskawa GA500 displaying oC has detected overcurrent on the drive output.",
      beforeReset: "Record whether the motor was starting, running under load, or still coasting when the code appeared.",
      faqs: [
        {
          question: "Why might a Yaskawa GA500 display oC during startup?",
          answer: "A heavy load or a short acceleration ramp can raise output current during startup. The motor and its output cable are also possible sources, so the timing alone does not establish the cause.",
        },
        {
          question: "Are oC and oC2 the same code on a GA500?",
          answer: "Yaskawa lists oC and oC2 separately. Capture the complete display code so maintenance can use the corresponding row.",
        },
      ],
    },
    {
      name: "Overvoltage",
      faults: [
        {
          code: "ov",
          name: "Overvoltage",
          faultType: "Fault or alarm",
          pageRef: "pp. 127–129 and 144",
          summary: "Yaskawa lists regenerative energy during a short deceleration ramp, high incoming voltage, supply surges, and braking-resistor wiring issues where fitted.",
          oemChecks: [
            "Check the event log for a slowdown or stop just before the code.",
            "Look for incoming power disturbances in existing plant logs near the event time.",
          ],
        },
      ],
      pages: "pp. 127–129 and 144",
      pdfPage: 127,
      lede: "A Yaskawa GA500 displaying ov has detected excessive DC bus voltage.",
      beforeReset: "Note whether the equipment has a braking resistor according to the asset records, and pass that detail along with the event time.",
      faqs: [
        {
          question: "Why can ov appear when a GA500-driven motor slows down?",
          answer: "During deceleration, the motor can return energy to the drive. If a short ramp returns energy too quickly, the DC bus voltage can rise enough to trigger ov.",
        },
        {
          question: "Can a GA500 display ov even when the machine is not stopping?",
          answer: "Yes. Yaskawa also lists high incoming voltage and supply surges. The operating phase and any concurrent power events help narrow the possibilities.",
        },
      ],
    },
    {
      name: "Heatsink Overheat",
      faults: [
        {
          code: "oH",
          name: "Heatsink Overheat",
          faultType: "Fault or alarm",
          pageRef: "pp. 121 and 142",
          summary: "Yaskawa lists high surrounding temperature, restricted airflow, heavy load, and a stopped internal fan where fitted.",
          oemChecks: [
            "Look for blocked exterior enclosure vents from a safe position with the enclosure closed.",
            "Check available ambient temperature readings or records from around the enclosure.",
          ],
        },
      ],
      section: "Keypad and Troubleshooting",
      pages: "pp. 22, 121 and 142",
      pdfPage: 121,
      lede: "A Yaskawa GA500 displaying oH has detected that its heatsink temperature crossed the drive's overheat alarm level.",
      beforeReset: "Record how long the machine had been running and whether nearby equipment or enclosure cooling changed during that shift.",
      faqs: [
        {
          question: "Does oH on a Yaskawa GA500 mean the motor overheated?",
          answer: "The oH code refers to the drive heatsink. Yaskawa lists motor overheat from the motor thermistor input separately as oH3.",
        },
        {
          question: "What does a flashing ALM/ERR light mean when oH appears?",
          answer: "The GA500 keypad uses a flashing ALM/ERR light for an alarm or certain errors, and a steady light for a fault. Record the light pattern alongside the code.",
        },
      ],
    },
  ]),
  ...faultGuides(abbAcs580, [
    {
      name: "Overcurrent",
      faults: [
        {
          code: "2310",
          name: "Overcurrent",
          faultType: "Overcurrent",
          pageRef: "p. 554",
          summary: "The drive detected output current above its internal trip limit. ABB also lists an earth fault or supply phase loss as possible triggers.",
          oemChecks: [
            "Review the load history and the configured acceleration ramp for the active control mode.",
            "Compare the motor nameplate data in the equipment record with the startup settings in parameter group 99.",
          ]
        },
      ],
      pages: "p. 554",
      pdfPage: 552,
      lede: "The ACS580 reports 2310 when it detects excessive output current, and the fault history can help narrow the cause.",
      beforeReset: "Save the complete auxiliary code alongside the main fault so the next technician can check which output phase was involved.",
      faqs: [
        {
          question: "Does ABB ACS580 fault 2310 always occur during acceleration?",
          answer: "2310 is a general overcurrent fault. Use the event history to identify whether it occurred at startup, during a speed change, or at steady speed."
        },
        {
          question: "What can the auxiliary code for ABB fault 2310 tell me?",
          answer: "ABB’s fault table explains how the auxiliary code identifies the output phase or phases involved and whether the drive detected the fault in software."
        },
      ]
    },
    {
      name: "DC link overvoltage",
      faults: [
        {
          code: "3210",
          name: "DC link overvoltage",
          faultType: "Overvoltage",
          pageRef: "p. 556",
          summary: "The voltage in the drive’s intermediate DC circuit rose above its trip limit. ABB lists supply overvoltage and the deceleration settings among the checks.",
          oemChecks: [
            "Compare the recorded supply voltage events with the drive’s nominal input voltage.",
            "Review the configured deceleration time and whether overvoltage control is enabled in parameter 30.30.",
          ]
        },
      ],
      section: "Program features and Fault tracing",
      pages: "pp. 192 and 556",
      pdfPage: 554,
      lede: "The ACS580 reports 3210 when its DC link voltage gets too high, which can happen during braking or when the supply voltage rises.",
      beforeReset: "Save the fault timestamp and the logged speed or stop command so maintenance can compare the trip with braking and supply events.",
      faqs: [
        {
          question: "Why can an ABB ACS580 trip on 3210 while slowing down?",
          answer: "As a load slows, the motor can generate energy back into the drive. A short deceleration ramp can return energy quickly enough to raise the DC link voltage."
        },
        {
          question: "Does ABB list the braking hardware as a check for fault 3210?",
          answer: "Yes. ABB includes the brake chopper and resistor if fitted. The installation records can show whether that check applies to your drive."
        },
      ]
    },
  ]),
  ...faultGuides(durapulseGs10, [
    {
      name: "Acceleration and deceleration trips",
      faults: [
        {
          code: "ocA",
          name: "Over-current during acceleration",
          faultType: "Overcurrent",
          pageRef: "6–17 to 6–18",
          summary: "The drive tripped on excessive output current while accelerating. The manual flags a short acceleration ramp, excessive load, and possible faults in the motor or its cable.",
          oemChecks: [
            "Review the active acceleration ramp in the saved settings.",
            "Compare the recorded motor nameplate current with the drive’s current rating.",
          ]
        },
        {
          code: "ovd",
          pdfPage: 343,
          name: "Over-voltage during deceleration",
          faultType: "Overvoltage",
          pageRef: "6–21",
          summary: "The drive tripped on high DC bus voltage while decelerating. A short deceleration ramp can return too much energy to the drive, and the manual also lists possible supply spikes.",
          oemChecks: [
            "Review the active deceleration ramp in the saved settings.",
            "Check existing power-quality logs for voltage spikes around the fault time.",
          ]
        },
      ],
      section: "Chapters 4 and 6, Drive Parameters and Troubleshooting",
      pages: "pp. 4–69, 6–17 to 6–18, and 6–21",
      pdfPage: 339,
      lede: "On the DURApulse GS10, ocA means the output current went too high while speeding up, and ovd means the DC bus voltage went too high while slowing down.",
      beforeReset: "Save a photo of the exact keypad code and note the load condition and the active ramp setting for the handoff.",
      faqs: [
        {
          question: "Which GS10 parameters are worth recording for ocA and ovd?",
          answer: "For ramp 1, record P01.12 for acceleration and P01.13 for deceleration. The drive supports other ramp pairs, so confirm which pair was active. The manual lists them on page 4–69."
        },
        {
          question: "What are the GS10 fault history IDs for ocA and ovd?",
          answer: "The fault table lists ID 1 for ocA and ID 8 for ovd. Use the ID to confirm the exact entry if the keypad lettering is hard to read."
        },
      ]
    },
  ]),
  ...faultGuides(bulletin193E3Plus, [
    {
      name: "Ground Fault",
      faults: [
        {
          code: "F004",
          pdfPage: 186,
          name: "Ground Fault",
          faultType: "Trip History Code 4",
          pageRef: "p. 186",
          summary: "Trip History Fault Code 4 indicates a ground fault trip: the relay detected ground-fault current from a power conductor or motor winding shorting to ground (Table 8, 193-UM002I-EN-P).",
          oemChecks: [
            "Record the exact relay catalog number (e.g., 193-EC2/-EC3/-EC5 vs. E300), active Trip/Warn LED flash count, and Trip History / Snapshot data before clearing.",
            "Under site OSHA 1910.147 LOTO and verified zero energy, inspect motor power cables and terminations for insulation damage or shorts to ground.",
            "Disconnect motor leads from the solid-state overload/starter before using a megohmmeter so test voltage cannot damage relay electronics; verify motor winding insulation resistance to ground.",
            "If using internal zero-sequence or an external core-balance CT (193-CBCT), verify all three phase conductors pass together through the sensor window and the equipment ground conductor does NOT pass through the window, then check ground-fault trip level/delay settings in 193-UM002.",
          ],
        },
      ],
      pages: "p. 186",
      pdfPage: 186,
      lede: "On Allen-Bradley Bulletin 193 E3 / E3 Plus solid-state overload relays, Fault Code 4 (F004) is a Ground Fault trip indicating a power conductor or motor winding shorting to ground (193-UM002I-EN-P, Table 8, p. 186).",
      beforeReset: "Confirm whether the relay is an E3 / E3 Plus (193-UM002, Code 4 = Ground Fault) or an E300 (193-UM015, where Ground Fault is Code 3), record whether the trip occurred at start-up or while running, and do not repeatedly reset onto an unverified ground fault.",
      faqs: [
        {
          question: "Which Rockwell manual documents Bulletin 193 F004 (Ground Fault) on page 186?",
          answer: "Rockwell Automation Publication 193-UM002I-EN-P (E3 & E3 Plus Solid-State Overload Relay User Manual, December 2011), Chapter 9, Table 8 (Trip & Warning History Fault Codes) on page 186 lists Fault Code 4 as Ground Fault. On the newer Bulletin 193 E300 (193-UM015F-EN-P), Ground Fault is Code 3 in Table 35.",
        },
        {
          question: "Does E3 Plus ground fault protection replace a personnel GFCI?",
          answer: "No. Per Rockwell 193-UM002, E3 Plus ground fault protection is UL 1053 Class I equipment protection only and is not a Ground Fault Circuit Interrupter (GFCI) for personnel protection under NEC Article 100.",
        },
      ],
    },
  ]),
];
