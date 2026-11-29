/**
 * Egress redaction for text the Hub sends to a model provider: IPv4 addresses,
 * MAC addresses and serial numbers become [IP], [MAC] and [SN].
 *
 * A port of the three patterns behind `InferenceRouter.sanitize_context()`
 * (mira-bots/shared/inference/router.py), applied in the same order. Change them
 * only with the router; `question-judge-egress-5920.test.ts` compares the two.
 * Why each serial branch looks as it does is explained there (#3305).
 *
 * Limits carried from the router: IPv6 and serial labels in other languages are
 * not matched, and "serial <word>" is redacted even when the word is a part
 * name ("serial connector"). This is not a general PII scrubber.
 *
 * What counts as a word character, digit, space or case-insensitive letter is
 * Python's, written out from its Unicode 15 tables rather than asked of the
 * JavaScript engine, whose answers differ and move between releases. There is
 * no `i` flag: it would also widen the word boundaries. The only import is that
 * generated data, so any egress seam can use this.
 */

import {
  A_TO_Z,
  DIGIT,
  LETTER_A,
  LETTER_B,
  LETTER_E,
  LETTER_I,
  LETTER_L,
  LETTER_M,
  LETTER_N,
  LETTER_O,
  LETTER_R,
  LETTER_S,
  LETTER_U,
  SPACE,
  WORD,
} from "./egress-unicode15.generated";

// Python's \b: a word character on exactly one side.
const B = `(?:(?<=[${WORD}])(?![${WORD}])|(?<![${WORD}])(?=[${WORD}]))`;
const D = `[${DIGIT}]`;
const S = SPACE;
const OCTET = `(?:25[0-5]|2[0-4]${D}|[01]?${D}${D}?)`;

/** A literal word as re.IGNORECASE reads it, letter by letter. */
const LETTER: Record<string, string> = {
  A: LETTER_A, B: LETTER_B, E: LETTER_E, I: LETTER_I, L: LETTER_L, M: LETTER_M,
  N: LETTER_N, O: LETTER_O, R: LETTER_R, S: LETTER_S, U: LETTER_U,
};
const word = (text: string): string => [...text].map((c) => `[${LETTER[c]}]`).join("");
const SN = `${word("S")}/?${word("N")}`;
const SER = `${word("SER")}(?:${word("IAL")})?`;
const NUM = `(?:${word("NO")}|${word("NUM")}|${word("NUMBER")})`;
const TOKEN = `[${A_TO_Z}0-9\\-]`;
const DIGITS_AHEAD = `(?=${TOKEN}*[0-9])`;

const IPV4 = new RegExp(`${B}(?:${OCTET}\\.){3}${OCTET}${B}`, "gu");
const MAC = new RegExp(`${B}(?:[0-9A-Fa-f]{2}[:\\-]){5}[0-9A-Fa-f]{2}${B}`, "gu");
const SERIAL = new RegExp(
  `${B}(?:` +
    `(?:${SN}|${SER})[${S}]*${NUM}\\.?[:${S}#\\-]*${DIGITS_AHEAD}${TOKEN}{4,20}` +
    `|(?:${SN}|${SER})[${S}]*${NUM}?[:${S}#\\-]+${TOKEN}{4,20}` +
    `|(?:${SN}|${word("SERIAL")})${DIGITS_AHEAD}${TOKEN}{4,20}` +
    `)${B}`,
  "gu",
);

export function sanitizeEgressText(text: string): string {
  return text.replace(IPV4, "[IP]").replace(MAC, "[MAC]").replace(SERIAL, "[SN]");
}
