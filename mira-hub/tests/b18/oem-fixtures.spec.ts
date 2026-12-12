import { test, expect } from "@playwright/test";
import { getDocumentProxy } from "unpdf";
import { loadManual, manuals } from "./oem-fixtures";

for (const manual of manuals) {
  test(`OEM fixture: ${manual.file} contains the parameter and setting on PDF page ${manual.page}`, async ({}, info) => {
    const directory = process.env.B18_MANUAL_DIR;
    test.skip(!directory, "Set B18_MANUAL_DIR to the directory of the hash-pinned OEM PDFs");
    const { buffer } = await loadManual(directory!, manual);
    const pdf = await getDocumentProxy(new Uint8Array(buffer));
    try {
      const page = await pdf.getPage(manual.page);
      const content = await page.getTextContent();
      const text = content.items.flatMap((item) => "str" in item ? [item.str] : []).join(" ");
      expect(text).toMatch(manual.pageLabel);
      expect(text).toMatch(manual.parameter);
      expect(text).toMatch(manual.value);
      await info.attach("OEM reference", { body: JSON.stringify({
        filename: manual.file, source: manual.source, revision: manual.revision, sha256: manual.sha256, pdfPage: manual.page,
      }), contentType: "application/json" });
    } finally {
      await pdf.destroy();
    }
  });
}
