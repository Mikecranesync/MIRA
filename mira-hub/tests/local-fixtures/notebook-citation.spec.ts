import { expect, test, type Locator } from "@playwright/test";
import PDFDocument from "pdfkit";
import type { EvidenceCitation } from "../../src/lib/notebook-chat-types";
import { DOC, FILE, NB, NODE, oracle } from "../fidelity/harness";
import { assertFixtureOrigin, installSessionCookie } from "./harness/fixture-harness.cjs";

const PORT = 3944;
const THREAD = "inline-citation";
const TITLE = "Fixture Drive service manual.pdf";
const OEM_TITLE = "Fixture Drive reference guide.pdf";
const OEM_URL = "https://manual.example.invalid/fixture-drive-reference.pdf";
const OEM_DOC = "34343434-3434-4343-8343-343434343434";
const QUESTION = "Where is the drive status documented?";
const ANSWER = "The drive status indicator is documented on printed page 4-69 [1]. The reference guide also describes it [2].";
const WARNING = "Read the safety instructions before servicing this drive.";
const WEAK = "Documentation may not cover this";
const PDF_PAGE = 2;
const PRINTED_PAGE = "4-69";
const citation: EvidenceCitation = {
  citationId: "1", docId: DOC, fileId: FILE, sourceTitle: TITLE, page: PDF_PAGE, pageLabel: PRINTED_PAGE,
  quote: "The drive status indicator shows whether the drive is ready.",
  sourceUrl: "https://manual.example.invalid/fixture-drive.pdf",
};
const manufacturerCitation: EvidenceCitation = {
  citationId: "2", docId: OEM_DOC, fileId: null, sourceTitle: OEM_TITLE, page: null, pageLabel: PRINTED_PAGE,
  quote: "The status indicator is on the front panel.", sourceUrl: OEM_URL,
};
const citations = [citation, manufacturerCitation];
const warning = {
  kind: "manual_safety_statement", marker: "CAUTION", statement: WARNING,
  sourceDocId: DOC, sourceCitationId: "1", sourceTitle: TITLE, page: PDF_PAGE,
};
const source = { ...oracle.detailEmpty.sources[0], filename: TITLE, pages: 2 };
const oemSource = { ...source, docId: OEM_DOC, filename: OEM_TITLE, fileId: null, pages: null };
const sources = [source, oemSource];
const sourceDocIds = [DOC, OEM_DOC];
const weakEvidence = { kind: "weak_evidence", rule: "jev_sufficiency_v1", jev_sufficient: 0.2 };
const date = "2026-12-06T12:00:00.000Z";
const notebook = { ...oracle.detailEmpty.notebook, displayName: "Fixture drive notebook", sourceCount: sources.length };
const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", json: body });

function manualPdf(): Promise<Buffer> {
  const pdf = new PDFDocument({ size: [360, 480], margin: 32 });
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    pdf.on("data", (chunk: Buffer) => chunks.push(chunk));
    pdf.on("end", () => resolve(Buffer.concat(chunks)));
    pdf.on("error", reject);
    pdf.fontSize(21).text("Fixture Drive service manual");
    pdf.fontSize(14).text("Cover · physical PDF page 1");
    pdf.rect(60, 110, 240, 90).fill("#204ac2");
    pdf.addPage();
    pdf.fillColor("black").fontSize(21).text("Drive status indicator");
    pdf.fontSize(14).text("Printed page 4-69 · physical PDF page 2");
    pdf.rect(60, 110, 240, 90).fill("#be2626");
    pdf.fillColor("black").fontSize(14).text(citation.quote!, 32, 228);
    pdf.text(`CAUTION: ${WARNING}`, 32, 294);
    pdf.end();
  });
}

async function visibleCanvasWidth(canvas: Locator) {
  return canvas.evaluate((element: HTMLCanvasElement) => element.getBoundingClientRect().width);
}

test("notebook citations preserve their locators, viewer actions, and browser history across reloads", async ({ page, context, baseURL }, testInfo) => {
  const origin = assertFixtureOrigin(baseURL, PORT);
  const pdf = await manualPdf();
  const offsite: string[] = [];
  const unexpectedWrites: string[] = [];
  const popupUrls: string[] = [];
  const downloads: string[] = [];
  const asks: { message: string; threadId: string; sourceDocIds: string[]; clientRequestId: string }[] = [];
  let pdfReads = 0;
  let hasReloaded = false;
  let restoredReads = 0;
  let releaseHistory: () => void = () => undefined;
  const historyReady = new Promise<void>((resolve) => { releaseHistory = resolve; });

  page.on("download", (download) => downloads.push(download.suggestedFilename()));
  page.on("popup", (popup) => popupUrls.push(popup.url()));
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    offsite.push(url.href);
    return route.abort();
  });
  await installSessionCookie(context, baseURL, PORT, {
    uid: "e2e-inline-citation", tid: "11111111-1111-4111-8111-111111111111", status: "trial",
    trialExpiresAt: "2099-01-01T00:00:00.000Z", email: "inline-citation@example.invalid",
  });

  const nbPath = `/api/equipment-notebooks/${NB}`;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) {
      offsite.push(url.href);
      return route.abort();
    }
    const path = url.pathname.replace(/\/$/, "");
    const method = request.method();
    if (path === "/api/auth/_log") return route.fulfill(json({}));
    if (method === "GET" && path === "/api/auth/session") return route.fulfill(json({ user: { name: "Technician" }, expires: "2099-01-01T00:00:00Z" }));
    if (method === "GET" && path === "/api/equipment-notebooks") return route.fulfill(json({ notebooks: [notebook] }));
    if (method === "GET" && path === `${nbPath}/components`) return route.fulfill(json({ components: [], selection: null, selectionVersion: null, headings: [] }));
    if (method === "GET" && path === `${nbPath}/sources/${DOC}`) return route.fulfill(json(source));
    if (method === "GET" && path === `${nbPath}/sources/${OEM_DOC}`) return route.fulfill(json(oemSource));
    if (method === "GET" && path === `${nbPath}/fixes`) {
      return route.fulfill(json({
        fixes: [{
          id: "saved-fixture-passdown",
          symptom: "Technician needed the drive status reference.",
          fix: "Recorded the OEM page for the next shift.",
          createdAt: date,
          evidence: {
            citedPages: [{ fileId: FILE, docId: DOC, filename: TITLE, page: PDF_PAGE, printedLabel: PRINTED_PAGE, openedAt: date, provenance: "page_opened" }],
          },
        }],
        nextCursor: null,
        assetConfirmed: true,
      }));
    }
    if (method === "GET" && path === `/api/namespace/node/${NODE}/files`) return route.fulfill(json({ files: [] }));
    if (method === "GET" && path === nbPath) {
      expect(url.searchParams.get("threadId")).toBe(THREAD);
      const sent = asks[0];
      if (sent) await historyReady;
      if (sent && hasReloaded) restoredReads += 1;
      const turns = sent ? [{
        ...oracle.G.detailAfter.turns[0],
        id: "saved-inline-citation", threadId: sent.threadId,
        question: sent.message, clientRequestId: sent.clientRequestId,
        answerText: ANSWER, evidence: [...citations, warning, weakEvidence, { kind: "observed_state", stateVersion: "v1", observationIds: ["obs1"] }],
        createdAt: date,
      }] : [];
      return route.fulfill(json({ ...oracle.detailEmpty, notebook, sources, turns }));
    }
    if (method === "POST" && path === `${nbPath}/chat`) {
      asks.push(request.postDataJSON());
      const frames = [
        { kind: "content", content: ANSWER },
        { kind: "sources", citations, sourceSnapshot: sourceDocIds },
        { kind: "evidence", basis: "oem_documentation", manualSafetyStatement: warning },
        { kind: "status", status: "answered", evidence: "weak" },
      ];
      return route.fulfill({ contentType: "text/event-stream", body: frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n" });
    }
    if (method === "GET" && path === `/api/namespace/files/${FILE}`) {
      pdfReads += 1;
      return route.fulfill({ contentType: "application/pdf", body: pdf, headers: { "content-disposition": `inline; filename="${TITLE}"` } });
    }
    if (method !== "GET") unexpectedWrites.push(`${method} ${path}`);
    return route.fulfill(json({ error: "not_in_fixture" }, 404));
  });

  const notebookUrl = `/v3/?notebook=${NB}&thread=${THREAD}`;
  const previousUrl = `${origin}/citation-history-start`;
  await page.route(previousUrl, (route) => route.fulfill({
    contentType: "text/html",
    body: `<h1>Citation history start</h1><a href="${notebookUrl}">Open fixture notebook</a>`,
  }));
  const notebookLink = page.getByRole("link", { name: "Open fixture notebook", exact: true });
  await page.goto(previousUrl);
  await notebookLink.click();
  await expect(page).toHaveURL(`${origin}${notebookUrl}`);
  const chat = page.getByRole("region", { name: "Conversation" });
  const chip = chat.getByRole("button", { name: `Open citation 1: ${TITLE}, page ${PRINTED_PAGE}`, exact: true });
  const oemChip = chat.getByRole("button", { name: `Open citation 2: ${OEM_TITLE}, page ${PRINTED_PAGE}`, exact: true });
  const reader = page.getByRole("dialog", { name: "Source viewer", exact: true });
  const frame = reader.locator("iframe");
  const viewer = frame.contentFrame();
  const canvas = viewer.locator(`canvas[data-rendered-page="${PDF_PAGE}"]`);
  const checkManufacturerCitation = async () => {
    await oemChip.click();
    await expect(reader.getByRole("heading", { name: OEM_TITLE, exact: true })).toBeVisible();
    await expect(reader.getByText(`p. ${PRINTED_PAGE}`, { exact: true })).toBeVisible();
    await expect(reader.getByRole("link", { name: "Open document in a new tab" })).toHaveAttribute("href", OEM_URL);
    await expect(frame).toHaveCount(0);
    await page.goBack({ waitUntil: "commit" });
    await expect(reader).toHaveCount(0);
    await expect(page).toHaveURL(`${origin}${notebookUrl}`);
  };
  const checkExactPage = async () => {
    await expect(reader).toBeVisible();
    await expect(reader.getByText(`p. ${PRINTED_PAGE}`, { exact: true })).toBeVisible();
    await expect(frame).toHaveAttribute("src", `/v3/source/?file=${FILE}&page=${PDF_PAGE}`);
    await expect(viewer.getByTestId("viewer-caption")).toContainText(`${TITLE} · page ${PDF_PAGE} of 2`);
    await expect(canvas).toBeVisible();
    // The PDF's cover has a blue block at this coordinate. A red pixel here proves that
    // the actual second page was drawn, independent of the viewer's labels and attributes.
    await expect.poll(() => canvas.evaluate((element: HTMLCanvasElement) => {
      const rgba = element.getContext("2d")!.getImageData(Math.floor(element.width / 2), Math.floor(element.height * 0.32), 1, 1).data;
      return [rgba[0], rgba[1], rgba[2], rgba[3]];
    })).toEqual([190, 38, 38, 255]);
  };

  await page.getByRole("textbox", { name: "Ask MIRA", exact: true }).fill(QUESTION);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(chat.getByText(/documented on printed page 4-69/)).toBeVisible();
  await expect(chat.getByText(WARNING, { exact: false })).toBeVisible();
  await expect(chat.getByText(WEAK, { exact: false })).toBeVisible();
  await expect(chip).toBeVisible();
  expect(asks).toEqual([expect.objectContaining({ message: QUESTION, threadId: THREAD, sourceDocIds, clientRequestId: expect.any(String) })]);
  await checkManufacturerCitation();
  await chip.click();
  await checkExactPage();

  const viewport = page.viewportSize()!;
  const frameBox = await frame.boundingBox();
  expect(frameBox!.height).toBeGreaterThanOrEqual(viewport.height * 0.6);
  expect(frameBox!.x).toBeGreaterThanOrEqual(0);
  expect(frameBox!.x + frameBox!.width).toBeLessThanOrEqual(viewport.width + 1);
  const outer = await reader.evaluate((element) => ({ client: element.clientHeight, scroll: element.scrollHeight }));
  expect(outer.scroll).toBeLessThanOrEqual(outer.client + 1);
  const fitWidth = await visibleCanvasWidth(canvas);
  const fitBitmap = await canvas.evaluate((element: HTMLCanvasElement) => element.width);
  expect(fitWidth).toBeGreaterThanOrEqual(frameBox!.width * 0.85);
  expect(fitWidth).toBeLessThanOrEqual(frameBox!.width + 1);
  await page.screenshot({ path: testInfo.outputPath("inline-cited-pdf.png") });

  await viewer.getByRole("button", { name: "Zoom in", exact: true }).click();
  await expect.poll(() => visibleCanvasWidth(canvas)).toBeGreaterThan(fitWidth * 1.25);
  await expect.poll(() => canvas.evaluate((element: HTMLCanvasElement) => element.width)).toBeGreaterThan(fitBitmap * 1.25);
  await checkExactPage();
  await page.screenshot({ path: testInfo.outputPath("zoomed-cited-pdf.png") });
  await viewer.getByRole("button", { name: "Fit width", exact: true }).click();
  await expect.poll(() => visibleCanvasWidth(canvas)).toBeCloseTo(fitWidth, 0);
  await expect.poll(() => canvas.evaluate((element: HTMLCanvasElement) => element.width)).toBe(fitBitmap);
  await checkExactPage();

  releaseHistory();
  // Confirm the browser exchanged the live answer for the route's saved row before reloading.
  await expect(page.locator('[data-turn-id="saved-inline-citation-a"]')).toHaveCount(1);
  await checkExactPage();
  // Reload from the open reader. Its Back entry must not interrupt the fresh notebook mount.
  await expect(page).toHaveURL(`${origin}${notebookUrl}`);
  const readsBeforeReload = pdfReads;
  hasReloaded = true;
  const reloaded = await page.reload();
  expect(reloaded?.status(), `reload response for ${page.url()}`).toBe(200);
  await expect.poll(() => restoredReads).toBeGreaterThan(0);
  await expect(chat.getByText(QUESTION, { exact: true })).toHaveCount(1);
  await expect(chat.getByText(/documented on printed page 4-69/)).toBeVisible();
  await expect(chat.getByText(WARNING, { exact: false })).toBeVisible();
  await expect(chat.getByText(WEAK, { exact: false })).toBeVisible();
  await expect(chat.getByText(/Unrecognized part/)).toHaveCount(0);
  await expect(reader).toHaveCount(0);
  await expect(page).toHaveURL(`${origin}${notebookUrl}`);
  await checkManufacturerCitation();
  await chip.click();
  await checkExactPage();
  await expect.poll(() => pdfReads).toBeGreaterThan(readsBeforeReload);
  await page.screenshot({ path: testInfo.outputPath("reloaded-cited-pdf.png") });

  // Leave the reader open across three reloads. One Back from the closed reader must
  // reach the page the technician came from, even if the browser has stale reader entries.
  for (let reload = 2; reload <= 3; reload += 1) {
    await page.reload();
    await expect(chip).toBeVisible();
    await expect(reader).toHaveCount(0);
    await expect(page).toHaveURL(`${origin}${notebookUrl}`);
    if (reload === 2) {
      await chip.click();
      await checkExactPage();
    }
  }
  await page.goBack({ waitUntil: "commit" });
  await expect(page).toHaveURL(previousUrl);
  await expect(notebookLink).toBeVisible();

  // Back with a reader open should dismiss it in the reloaded notebook document.
  await notebookLink.click();
  await chip.click();
  await expect(reader).toBeVisible();
  await page.reload();
  await expect(chip).toBeVisible();
  const notebookTimeOrigin = await page.evaluate(() => performance.timeOrigin);
  await chip.click();
  await checkExactPage();
  await page.goBack({ waitUntil: "commit" });
  await expect(reader).toHaveCount(0);
  await expect(chip).toBeVisible();
  await expect(page).toHaveURL(`${origin}${notebookUrl}`);
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(notebookTimeOrigin);

  await page.getByTestId("notebook-more").click();
  await page.getByTestId("notebook-more-item-saved-fixes").click();
  await page.getByTestId("saved-fix-cited-page").click();
  const passdownReader = page.getByTestId("passdown-cited-viewer");
  const passdownFrame = passdownReader.locator("iframe");
  await expect(passdownFrame).toHaveAttribute("src", `/v3/source/?file=${FILE}&page=${PDF_PAGE}`);
  await expect(passdownFrame.contentFrame().getByTestId("viewer-caption")).toContainText(`${TITLE} · page ${PDF_PAGE} of 2`);
  const passdownOriginal = passdownReader.getByRole("link", { name: "Open document in a new tab", exact: true });
  await expect(passdownOriginal).toBeVisible();
  await expect(passdownOriginal).toHaveAttribute("href", `/api/namespace/files/${FILE}/#page=${PDF_PAGE}`);
  await expect(passdownOriginal).toHaveAttribute("target", "_blank");

  expect(asks).toHaveLength(1);
  expect(unexpectedWrites).toEqual([]);
  expect(downloads).toEqual([]);
  expect(popupUrls).toEqual([]);
  expect(context.pages()).toHaveLength(1);
  expect(offsite).toEqual([]);
});
