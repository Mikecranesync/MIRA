/**
 * Regenerate with bun scripts/generate-fault-sheet.ts from mira-web.
 * No external fonts, customer content, telemetry, scripts or active forms.
 * Codes use the selected manual editions. The second page is for handwriting.
 */
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { fileURLToPath } from "node:url";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

export const asset = new URL("../src/factorylm-ui/marketing-next/site/factorylm-next-assets/assets/FactoryLM_Shop_Floor_Fault_Cheat_Sheet.pdf", import.meta.url);
export const groups = [
  {
    name: "Rockwell PowerFlex 525", ref: "520-UM001O-EN-E, p. 161",
    url: "https://literature.rockwellautomation.com/idc/groups/literature/documents/um/520-um001_-en-e.pdf#page=161",
    rows: [
      ["F004", "UnderVoltage", "Time of any supply interruption in the log"],
      ["F005", "OverVoltage", "Running, slowing or stopped when it tripped"],
      ["F007", "Motor Overload", "Load and run time before the trip"],
      ["F012", "HW OverCurrent", "First alarm and point in the machine cycle"],
    ],
  },
  {
    name: "Rockwell PowerFlex 40", ref: "22B-UM001J-EN-E, pp. 93–94",
    url: "https://literature.rockwellautomation.com/idc/groups/literature/documents/um/22b-um001_-en-e.pdf#page=93",
    rows: [
      ["F7", "Motor Overload", "Load and time under load (p. 93)"],
      ["F81", "Comm Loss", "Last logged communication and time (p. 94)"],
    ],
  },
  {
    name: "Siemens SINAMICS G120C", ref: "FSD–FSF, Compact Operating Instructions, 11/2016, p. 83",
    url: "https://cache.industry.siemens.com/dl/files/756/109744756/att_909335/v1/G120C_FSD_F_cmpct_op_instr_1116_en-US.pdf#page=83",
    rows: [
      ["F30003", "DC-link undervoltage", "Other supply alarms in the same time window"],
      ["F30001", "Overcurrent", "Operating state and first alarm in the history"],
      ["F30011", "Line phase failure", "Any line alarm recorded on another drive"],
    ],
  },
];

export async function buildFaultSheet() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setTitle("VFD fault reference and shift handoff");
  doc.setAuthor("FactoryLM");
  doc.setCreationDate(new Date("2026-12-14T00:00:00Z"));
  doc.setModificationDate(new Date("2026-12-14T00:00:00Z"));
  const [body, strong, mono] = await Promise.all(
    [StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.CourierBold].map(f => doc.embedFont(f)),
  );
  const ink = rgb(.06, .14, .22), muted = rgb(.23, .31, .38), teal = rgb(.02, .36, .35);
  const pale = rgb(.92, .96, .96), border = rgb(.72, .78, .8), white = rgb(1, 1, 1);
  const amber = rgb(.96, .62, .14);
  let page: PDFPage;
  function box(x: number, y: number, width: number, height: number, color = pale) {
    page.drawRectangle({ x, y: 792 - y - height, width, height, color });
  }
  function text(x: number, y: number, label: string, size = 11, font: PDFFont = body, color = ink, end = 572) {
    if (x + font.widthOfTextAtSize(label, size) > end) throw Error("Fault sheet overflow at " + label);
    page.drawText(label, { x, y: 792 - y, font, size, color });
  }
  function heading(n: number, name: string, detail: string) {
    page = doc.addPage([612, 792]);
    box(40, 34, 6, 15, amber);
    text(53, 47, "FactoryLM", 16, strong);
    text(380, 46, "FIELD REFERENCE     /     0" + n + " OF 02", 9, mono, teal);
    text(40, 92, name, 30, strong);
    text(40, 115, detail, 11.5, body, muted);
    box(40, 738, 532, 1, border);
    text(40, 755, "FactoryLM    /    Maintenance reference", 9, strong, muted);
    text(427, 755, "Revision   14 December 2026", 9, body, muted);
  }
  heading(1, "VFD fault codes", "Match the drive family and manual revision first. A code alone cannot establish the cause.");
  box(40, 136, 532, 67, rgb(1, .96, .89));
  box(40, 136, 4, 67, amber);
  text(54, 156, "Read the existing display or event history from a safe location.", 11, strong);
  text(54, 175, "Keep clear of moving parts and closed panels. Leave reset and service decisions to authorized", 10.8);
  text(54, 190, "personnel following site energy control, lockout/tagout and equipment procedures.", 10.8);
  box(40, 223, 532, 25, ink);
  for (const [x, title] of [[50, "CODE"], [127, "FAULT"], [286, "WHAT TO RECORD FROM EXISTING LOGS"]] as const) {
    text(x, 240, title, 9.5, strong, white);
  }
  let y = 255;
  for (const group of groups) {
    box(40, y, 532, 31);
    text(50, y + 20, group.name, 12, strong, teal, 260);
    text(267, y + 20, group.ref, 10, body, muted);
    y += 31;
    for (const [code, fault, note] of group.rows) {
      text(50, y + 20, code, 12, mono, ink, 123);
      text(127, y + 20, fault, 11, strong, ink, 282);
      text(286, y + 20, note, 10.8);
      box(40, y + 30, 532, .65, border);
      y += 31;
    }
    y += 8;
  }
  text(40, 688, "Keep the code exactly as displayed.", 12, strong, teal);
  text(40, 706, "PowerFlex 40 lists F7 and F81. A display may add leading zeros. Use the matching manual", 11);
  text(40, 721, "for your exact model and firmware. Record any mismatch on the next page.", 11);
  heading(2, "Shift handoff", "Use one sheet per event. Mark missing information as unknown and keep hypotheses separate.");
  function field(x: number, y: number, w: number, label: string, lines = 1) {
    text(x, y, label, 10.5, strong, muted, x + w);
    for (let i = 0; i < lines; i++) box(x, y + 26 + 26 * i, w, .85, border);
  }
  function section(y: number, label: string) {
    box(40, y, 532, 28);
    text(50, y + 19, label, 12, strong, teal);
  }
  section(143, "01    Identify the equipment");
  field(40, 193, 250, "Asset ID and location");
  field(308, 193, 264, "Date, local time and time zone");
  field(40, 241, 250, "Manufacturer and exact drive model");
  field(308, 241, 264, "Catalog number and firmware");
  section(289, "02    Preserve the evidence");
  field(40, 340, 250, "First code and displayed message");
  field(308, 340, 264, "Operating state at the time");
  field(40, 388, 532, "Event sequence and log reference", 2);
  field(40, 464, 532, "Manual title, publication number, revision and printed page");
  section(511, "03    Transfer responsibility");
  field(40, 561, 532, "Current equipment and isolation status, as confirmed by authorized personnel");
  field(40, 611, 532, "Open questions and unconfirmed causes");
  field(40, 661, 250, "Next review and responsible person");
  field(308, 661, 264, "Handoff accepted by and time");
  text(40, 718, "This record does not authorize service, reset or restart.", 11, strong, teal);
  return doc.save();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = new URL("../src/factorylm-ui/marketing-next/", import.meta.url);
  const manifestUrl = new URL("manifest.json", root);
  const manifest = JSON.parse(await readFile(manifestUrl, "utf8"));
  await writeFile(asset, await buildFaultSheet());
  for (const url of [asset, new URL("site/fault-sheet.html", root)]) {
    const path = url.href.slice(new URL("site/", root).href.length);
    if (!Object.hasOwn(manifest.files, path)) throw Error("Unlisted asset " + path);
    manifest.files[path] = createHash("sha256").update(await readFile(url)).digest("hex");
  }
  await writeFile(manifestUrl, JSON.stringify(manifest, null, 2) + "\n");
}
