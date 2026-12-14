/** Regenerate the printable asset and refresh its marketing manifest. */
import { buildFaultSheet } from "../src/factorylm-ui/fault-sheet-pdf.js";
import { fileURLToPath } from "node:url";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

export const asset = new URL("../src/factorylm-ui/marketing-next/site/factorylm-next-assets/assets/FactoryLM_Shop_Floor_Fault_Cheat_Sheet.pdf", import.meta.url);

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
