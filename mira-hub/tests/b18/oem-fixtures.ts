import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

export const manuals = [
  {
    file: "SCHNEIDER_ALTIVAR_ATV320_PROGRAMMING.pdf",
    source: "https://download.schneider-electric.com/files?p_Doc_Ref=NVE41295",
    revision: "NVE41295.06",
    sha256: "f5e9bb48167a2787e3186b37a3878e57777debd814ff280b781ecc9271d6d7d5",
    page: 100,
    question: "How do I check or adjust acceleration ramp time on this Schneider ATV320 drive, and what is its documented factory setting?",
    parameter: /\bACC\b/i,
    value: /(?<![\d.])3(?:\.0+)?\s*(?:\[s\]|s\b|sec(?:ond)?s?\b)/i,
    pageLabel: /Acceleration/i,
  },
  {
    file: "SIEMENS_SINAMICS_G120C_LIST.pdf",
    source: "https://cache.industry.siemens.com/dl/files/922/109817922/att_1133717/v1/G120C_list_man_0223_en-US.pdf",
    revision: "A5E33840768, 02/2023",
    sha256: "4ac05f4b55471a32bc000010ab71ad9be6cf35ed0bfdfde07c761bebe796b4e4",
    page: 150,
    question: "How do I check or adjust ramp-up time on this Siemens SINAMICS G120C drive, and what is its documented factory setting?",
    parameter: /\bp1120\b/i,
    value: /(?<![\d.])10(?:\.0+)?\s*(?:\[s\]|s\b|sec(?:ond)?s?\b)/i,
    pageLabel: /Ramp.function generator ramp.up time/i,
  },
] as const;

export const photo = {
  path: path.resolve(__dirname, "../../../docs/proofs/2026-09-22-pixel9a-staging-session/turn2-photo-siemens-tp700-nameplate.jpg"),
  manufacturer: /\bSiemens\b/i,
  model: /\bTP\s*700\s+Comfort\b/i,
};

export type Manual = (typeof manuals)[number];

export async function loadManual(directory: string, manual: { file: string; sha256: string }) {
  const buffer = await readFile(path.join(directory, manual.file));
  const hash = createHash("sha256").update(buffer).digest("hex");
  if (hash !== manual.sha256) throw new Error(`OEM revision mismatch for ${manual.file}: SHA-256 ${hash}`);
  return { name: manual.file, mimeType: "application/pdf", buffer };
}
