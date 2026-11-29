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
 * name ("serial connector"). This is not a general PII scrubber. The two
 * runtimes' Unicode tables also differ: beside a character only the newer one
 * knows, or a combining U+0345, a match can be missed here.
 *
 * No imports: any egress seam can use it.
 */

// Python and JavaScript disagree about \b, \d, \s and about which letters
// ignore-case matches, so Python's meaning of each is spelled out.
const WORD = "[\\p{L}\\p{N}_]";
const B = `(?:(?<=${WORD})(?!${WORD})|(?<!${WORD})(?=${WORD}))`;
const D = "\\p{Nd}";
// Python's \s: unlike JavaScript's it has U+001C-001F and U+0085, not U+FEFF.
const S = "\\t-\\r\\u001C-\\u001F \\u0085\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000";
// Python's ignore-case also reads U+0130 and U+0131 as "I".
const I = "[I\\u0130\\u0131]";
const OCTET = `(?:25[0-5]|2[0-4]${D}|[01]?${D}${D}?)`;
const TOKEN = "[A-Z\\u0130\\u01310-9\\-]";

const IPV4 = new RegExp(`${B}(?:${OCTET}\\.){3}${OCTET}${B}`, "gu");
const MAC = new RegExp(`${B}(?:[0-9A-Fa-f]{2}[:\\-]){5}[0-9A-Fa-f]{2}${B}`, "gu");
const SERIAL = new RegExp(
  `${B}(?:` +
    `(?:S/?N|SER(?:${I}AL)?)[${S}]*(?:NO|NUM|NUMBER)\\.?[:${S}#\\-]*(?=${TOKEN}*[0-9])${TOKEN}{4,20}` +
    `|(?:S/?N|SER(?:${I}AL)?)[${S}]*(?:NO|NUM|NUMBER)?[:${S}#\\-]+${TOKEN}{4,20}` +
    `|(?:S/?N|SER${I}AL)(?=${TOKEN}*[0-9])${TOKEN}{4,20}` +
    `)${B}`,
  "giu",
);

export function sanitizeEgressText(text: string): string {
  return text.replace(IPV4, "[IP]").replace(MAC, "[MAC]").replace(SERIAL, "[SN]");
}
