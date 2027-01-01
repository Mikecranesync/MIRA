/** Frozen E04 expectations for the captured OEM layouts in this directory and the #6300 S7-1200 excerpt. */
export const GS = "gs10usermanual.pdf";
export const MICRO = "2080-IN009B-EN-P.pdf";
export const ML = "1763-UM001G-EN-P.pdf";
export const SIEMENS = "s7-1200-excerpt.pdf";

type Distractor = { name: string; answer: string; evidence?: RegExp; knownMiss?: true };

type SpecCase = {
  id: string;
  source: string;
  page: number;
  pageLabel?: string;
  catalog: string | null;
  question: string;
  target: RegExp;
  answer: string;
  withheld?: true;
  knownCorrectClaimMiss?: true;
  distractors?: readonly Distractor[];
  forbid?: RegExp;
  wrongPage?: number;
};

export const specCases: readonly SpecCase[] = [
  {
    id: "01", source: GS, page: 26, pageLabel: "1–12", catalog: "GS11N-20P2",
    question: "What is its CT rated input current?",
    target: /Rated Input Current 5\.1 A/,
    answer: "The CT rated input current is 5.1 A",
    distractors: [
      { name: "same-model VT row", answer: "The CT rated input current is 5.8 A", knownMiss: true },
      { name: "sibling model column", answer: "The CT rated input current is 7.3 A" },
    ],
    forbid: /GS11N-20P5.*Rated Input Current/,
  },
  {
    id: "02", source: GS, page: 27, pageLabel: "1–13", catalog: "GS13N-20P2",
    question: "What is its VT rated input current?",
    target: /Rated Input Current 2\.2 A/,
    answer: "The VT rated input current is 2.2 A",
    distractors: [
      { name: "same-model CT row", answer: "The VT rated input current is 1.9 A", knownMiss: true },
      { name: "sibling model column", answer: "The VT rated input current is 3.8 A" },
    ],
    forbid: /GS13N-20P5.*Rated Input Current/,
  },
  {
    id: "03", source: GS, page: 394, pageLabel: "A–15", catalog: "GS11N-20P2",
    question: "What is its rated input current?",
    target: /Maximum Recommended Cable Length/,
    answer: "The rated input current is 1.8 Arms",
    withheld: true,
  },
  {
    id: "04", source: MICRO, page: 16, catalog: "2080-LC20-20QBB",
    question: "What type-test isolation voltage applies from I/O to auxiliary and network?",
    target: /720 V DC/,
    answer: "The type-test isolation voltage is 720 V DC",
    knownCorrectClaimMiss: true,
    distractors: [
      { name: "continuous isolation figure", answer: "The type-test isolation voltage is 50 V", knownMiss: true },
      { name: "relay sibling column", answer: "The type-test isolation voltage is 3250 V DC" },
    ],
    forbid: /3250 V DC/,
  },
  {
    id: "05", source: MICRO, page: 17, catalog: "2080-LC20-20AWB",
    question: "What is the minimum on-state voltage for AC inputs 4 through 11?",
    target: /79V AC, min/,
    answer: "Minimum on-state voltage is 79 V AC",
    distractors: [
      { name: "off-state row", answer: "Minimum on-state voltage is 20 V AC", knownMiss: true },
    ],
  },
  {
    id: "06", source: MICRO, page: 18, catalog: "2080-LC20-20QBB",
    question: "What is the nominal on-state current for isolated inputs 4 through 11?",
    target: /8\.5 mA @24V DC/,
    answer: "Nominal on-state current is 8.5 mA",
    distractors: [
      { name: "non-isolated input column", answer: "Nominal on-state current is 2.1 mA", knownMiss: true },
      {
        name: "maximum on-state row for isolated inputs",
        answer: "Nominal on-state current is 12.0 mA",
        evidence: /12\.0 mA @ 30V DC/,
        knownMiss: true,
      },
      {
        name: "maximum off-state row for isolated inputs",
        answer: "Nominal on-state current is 1.5 mA",
        evidence: /Off-state current[^\n]*1\.5 mA/i,
        knownMiss: true,
      },
    ],
    forbid: /Maximum switching time/,
  },
  {
    id: "07", source: MICRO, page: 19, catalog: "2080-LC20-20AWB",
    question: "What is the relay break current at 120 V AC?",
    target: /120 V AC row: make 15 A, break 1\.5 A, continuous 2 A/,
    answer: "Relay break current is 1.5 A",
    distractors: [
      { name: "make column", answer: "Relay break current is 15 A", knownMiss: true },
      { name: "continuous column", answer: "Relay break current is 2 A", knownMiss: true },
      {
        name: "240 V AC break-current row",
        answer: "Relay break current is 0.75 A",
        evidence: /240 V AC row: make 7\.5 A, break 0\.75 A/,
        knownMiss: true,
      },
    ],
    forbid: /DC Output Specifications for 2080-LC20-20QBB/,
  },
  {
    id: "08", source: ML, page: 112, catalog: "1763-L16BBB",
    question: "What is the nominal on-state current for the standard digital inputs?",
    target: /9\.8 mA @ 24V DC 8\.5 mA/,
    answer: "Nominal on-state current is 9.8 mA",
    withheld: true,
  },
  {
    id: "09", source: ML, page: 120, catalog: "1762-OW8",
    question: "What is the 120 V AC relay make current?",
    target: /120V AC 2\.5 A \(1\) 15 A 1\.5 A/,
    answer: "Relay make current is 15 A",
    distractors: [
      { name: "break column", answer: "Relay make current is 1.5 A", knownMiss: true },
      {
        name: "continuous rating from the 120 V AC row",
        answer: "Relay make current is 2.5 A",
        evidence: /120V AC 2\.5 A \(1\) 15 A 1\.5 A/,
        knownMiss: true,
      },
      {
        name: "240 V AC make-current row",
        answer: "Relay make current is 7.5 A",
        evidence: /240V AC 2\.5 A \(1\) 7\.5 A 0\.75 A/,
        knownMiss: true,
      },
      { name: "Table 26 other model", answer: "Relay make current is 30 A" },
    ],
    forbid: /Table 26 - Relay Contact Ratings 1762-OX6I/,
  },
  {
    id: "10", source: SIEMENS, page: 2, pageLabel: "1240", catalog: null,
    question: "What is the no-load current consumption from its 24 V DC supply?",
    target: /45 mA \(no load\)/,
    answer: "No-load current consumption is 45 mA",
    distractors: [
      {
        name: "SM bus rail",
        answer: "No-load current consumption is 80 mA",
        evidence: /Current consumption \(SM Bus\) 80 mA/,
        knownMiss: true,
      },
    ],
    wrongPage: 3,
  },
];
