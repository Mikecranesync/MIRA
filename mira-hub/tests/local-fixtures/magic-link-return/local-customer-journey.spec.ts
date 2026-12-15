import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDocumentProxy } from "unpdf";
import type { EvidenceCitation } from "../../../src/lib/notebook-chat-types";
import { offOrigin, withIsolatedContext } from "./browser-isolation";

const hub = process.env.MLR_HUB_URL ?? "";
const socket = process.env.MLR_HUB_SOCKET ?? "";
const capture = process.env.MLR_MAIL_CAPTURE ?? "";
const evidenceDir = process.env.MLR_EVIDENCE_DIR;
const citationPdf = process.env.MLR_CITATION_PDF;
const citationCapture = process.env.MLR_CITATION_CAPTURE;
const pdf = citationPdf || path.resolve(__dirname, "../../e2e/fixtures/zephyr-zx9000-service-manual.pdf");
if (Boolean(citationPdf) !== Boolean(citationCapture)) {
  throw new Error("The citation fixture requires both a generated PDF and a provider receipt");
}
if (!hub || new URL(hub).hostname !== "127.0.0.1" || !socket || !capture) {
  throw new Error("Run this test through the local magic-link fixture launcher");
}

async function emailLink(recipient: string, subject: string, pathname: string): Promise<string> {
  let link = "";
  await expect.poll(() => {
    const matches = fs.readFileSync(capture, "utf8").trim().split("\n").filter(Boolean)
      .map((entry) => JSON.parse(entry).email as { to: string[]; subject: string; html: string })
      .filter((email) => email.to.length === 1 && email.to[0] === recipient && email.subject === subject);
    if (matches.length === 1) link = /href="([^"]+)"/.exec(matches[0].html)?.[1]?.replace(/&amp;/g, "&") ?? "";
    return matches.length;
  }, { message: `one captured ${subject} message for the synthetic recipient` }).toBe(1);
  const target = new URL(link);
  expect(target.origin).toBe(hub);
  expect(target.pathname).toBe(pathname);
  expect(target.searchParams.has("token")).toBe(false);
  expect(/^#token=[0-9a-f-]{36}$/.test(target.hash)).toBe(true);
  return target.href;
}

async function browserRead(page: Page, url: string) {
  return page.evaluate(async (target) => {
    const response = await fetch(target, { cache: "no-store", redirect: "error" });
    return { status: response.status, data: await response.json().catch(() => null) };
  }, url);
}

async function browserDownload(page: Page, fileId: string) {
  return page.evaluate(async (url) => {
    const response = await fetch(url, { cache: "no-store", redirect: "error" });
    return { status: response.status, mimeType: response.headers.get("content-type"), bytes: [...new Uint8Array(await response.arrayBuffer())] };
  }, `/api/namespace/files/${fileId}/`);
}

test("fresh account creates and later recovers its project and original PDF", async ({ browser }, testInfo) => {
  const { viewport, userAgent, isMobile, hasTouch, deviceScaleFactor } = testInfo.project.use;
  const device = { viewport, userAgent, isMobile, hasTouch, deviceScaleFactor };
  const run = randomUUID().slice(0, 8);
  const email = `local-journey-${run}@example.test`;
  const machine = `Local ${run} test drive`;
  const project = `Local ${run} saved project`;
  const observation = `Synthetic run ${run}: abnormal noise during test observation.`;
  let notebookId = "";
  let fileId = "";
  let docId = "";
  let photoFileId = "";
  let photoBytes = Buffer.alloc(0);
  let observationId = "";
  let userId = "";
  const citationTurns: Array<{ id: string; answerStatus: string; answerText: string; evidence: EvidenceCitation[] }> = [];

  async function screenshot(page: Page, name: string) {
    if (!evidenceDir) return;
    fs.mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    expect(new URL(page.url()).hash, "capture after the link fragment has been cleared").toBe("");
    await page.screenshot({
      path: path.join(evidenceDir, `${testInfo.project.name}-${name}.png`),
      mask: [page.getByText(email), page.locator('input[type="email"]')],
      maskColor: "#64748b",
    });
  }

  const checkIsolation: NonNullable<Parameters<typeof withIsolatedContext>[4]> = (iso) => {
    expect(iso.blocked).toEqual([]);
    expect(offOrigin(iso.attempted, hub)).toEqual([]);
  };

  await withIsolatedContext(browser, hub, socket, async ({ page }) => {
    await test.step("register a fresh free technician through both agreement gates", async () => {
      await page.goto(`${hub}/signup/`, { waitUntil: "domcontentloaded" });
      await page.getByRole("textbox", { name: "Work email" }).fill(email);
      const request = page.getByRole("button", { name: "Email me a setup link" });
      await expect(request).toBeDisabled();
      await page.getByRole("checkbox").check();
      await expect(request).toBeEnabled();
      await request.click();
      await expect(page.getByRole("status")).toContainText("look for a setup link");
      await screenshot(page, "setup-requested");

      await page.goto(await emailLink(email, "Verify your FactoryLM account", "/signup/"));
      await expect(page.getByRole("heading", { name: "Verify your email and finish setup" })).toBeVisible();
      const confirm = page.getByRole("button", { name: "Agree and finish setup" });
      await expect(confirm).toBeDisabled();
      await page.getByRole("checkbox").check();
      await expect(confirm).toBeEnabled();
      await confirm.click();
      await expect(page).toHaveURL((url) => ["/v3/", "/feed/"].includes(url.pathname));
      expect(new URL(page.url()).hash).toBe("");
      const me = await browserRead(page, "/api/me/");
      expect(me.status).toBe(200);
      expect(me.data).toMatchObject({ email, entitlements: { tier: "technician_free" } });
      userId = me.data.id;
      expect(userId).toBeTruthy();
      await screenshot(page, "workspace");
    });

    await test.step("create the machine and confirm the project through the wizard", async () => {
      await page.goto(`${hub}/assets/?create=1`, { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("heading", { name: "Create Asset", exact: true })).toBeVisible();
      const create = page.getByRole("button", { name: "Create Asset", exact: true });
      const form = page.locator("form").filter({ has: create });
      await form.getByPlaceholder("e.g. GS10 VFD - Line 3", { exact: true }).fill(machine);
      await form.locator("select").filter({ has: page.locator("option", { hasText: "Select OEM…" }) })
        .selectOption({ label: "AutomationDirect" });
      await form.getByPlaceholder("e.g. GS10", { exact: true }).fill("GS10");
      const [asset] = await Promise.all([
        page.waitForResponse((r) => r.url() === `${hub}/api/assets/` && r.request().method() === "POST"),
        create.click(),
      ]);
      expect(asset.status(), "asset POST").toBe(201);
      const registered = await asset.json();
      expect(registered).toMatchObject({ name: machine, model: "GS10" });
      expect(registered.id).toBeTruthy();
      await screenshot(page, "asset-created");
      const namespace = await browserRead(page, "/api/namespace/tree/");
      expect(namespace.status, "namespace tree read").toBe(200);
      expect(JSON.stringify(namespace.data), "newly created asset appears in the namespace").toContain(machine);

      await page.goto(`${hub}/v3/`, { waitUntil: "domcontentloaded" });
      if (isMobile) await page.getByRole("button", { name: "Open navigation", exact: true }).click();
      await page.getByRole("button", { name: "New project", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "New project", exact: true });
      await expect(dialog).toBeVisible();
      await screenshot(page, "project-wizard");
      const selectedMachine = dialog.getByRole("button").filter({ has: page.getByText(machine, { exact: true }) });
      await selectedMachine.click();
      const name = dialog.getByRole("textbox", { name: /project name/i });
      await expect(name).toHaveValue(machine);
      await dialog.getByRole("button", { name: "General (no machine)", exact: true }).click();
      await expect(name).toHaveValue("");
      await selectedMachine.click();
      await name.fill(project);
      await dialog.getByRole("button", { name: "Next", exact: true }).click();
      await dialog.getByLabel("Upload PDF", { exact: true }).setInputFiles(pdf);
      await dialog.getByRole("button", { name: "Review", exact: true }).click();
      const [createNotebook, upload] = await Promise.all([
        page.waitForResponse((r) => r.request().method() === "POST" && /^\/api\/assets\/[^/]+\/notebook\/$/.test(new URL(r.url()).pathname), { timeout: 30_000 }),
        page.waitForResponse((r) => r.request().method() === "POST" && /^\/api\/namespace\/node\/[^/]+\/files\/$/.test(new URL(r.url()).pathname), { timeout: 30_000 }),
        dialog.getByRole("button", { name: "Create project", exact: true }).click(),
      ]);
      expect(createNotebook.status(), "asset notebook POST").toBe(201);
      const created = await createNotebook.json();
      expect(created).toMatchObject({ created: true });
      notebookId = created.notebook.id;
      expect(upload.ok(), "wizard PDF upload").toBe(true);
      const uploaded = await upload.json();
      expect(uploaded.indexed, "the provider-free PDF produced an indexed document").toBe(true);
      docId = uploaded.uploadId;
      expect(docId).toBeTruthy();
      fileId = uploaded.fileId;
      expect(fileId).toBeTruthy();
      await dialog.getByRole("button", { name: "Continue", exact: true }).click();
      await dialog.getByRole("button", { name: "Open project", exact: true }).click();
      await expect(page).toHaveURL((url) => url.searchParams.get("notebook") === notebookId);
      const notebook = await browserRead(page, `/api/equipment-notebooks/${notebookId}/`);
      expect(notebook.status).toBe(200);
      expect(notebook.data.notebook).toMatchObject({ id: notebookId, displayName: project });
      expect(notebook.data.notebook.asset.entityId).toBe(registered.id);
      expect(Date.parse(notebook.data.notebook.asset.confirmedAt)).not.toBeNaN();
      expect(notebook.data.sources).toEqual(expect.arrayContaining([
        expect.objectContaining({ docId, fileId, readiness: expect.objectContaining({ canChat: true }) }),
      ]));
      await screenshot(page, "project-open");
    });

    if (citationPdf && citationCapture) {
      await test.step("actual notebook chat keeps the exact supported page and refuses wrong drafts", async () => {
        const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "citation-fixture.json"), "utf8")) as {
          cases: Array<{ name: string; question: string; draft: string; page: number; expected: string }>;
        };
        const readReceipts = () => fs.readFileSync(citationCapture, "utf8").trim().split("\n").filter(Boolean)
          .map((line) => JSON.parse(line) as { name: string; marker: string; page: number });
        const initialReceipts = readReceipts().length;
        const notebookUrl = `${hub}/api/equipment-notebooks/${notebookId}/`;
        const fileUrl = `${hub}/api/namespace/files/${fileId}/`;
        const bytes = fs.readFileSync(pdf);
        const manual = await getDocumentProxy(new Uint8Array(bytes));
        const textOnPage = async (number: number) => (await (await manual.getPage(number)).getTextContent())
          .items.map((item) => "str" in item ? item.str : "").join(" ").replace(/\s+/g, " ");
        try {
          expect(manual.numPages).toBe(2);
          for (const row of fixture.cases) {
            const input = page.locator(".fl-composer textarea");
            const send = page.getByRole("button", { name: "Send", exact: true });
            await input.fill(row.question);
            const [response] = await Promise.all([
              page.waitForResponse((res) => res.url() === `${notebookUrl}chat/` && res.request().method() === "POST"),
              send.click(),
            ]);
            expect(response.status(), row.name).toBe(200);
            const { clientRequestId, sourceDocIds } = response.request().postDataJSON() as {
              clientRequestId: string; sourceDocIds: string[];
            };
            expect(clientRequestId).toBeTruthy();
            expect(sourceDocIds).toEqual([docId]);
            const payload = await response.text();
            const frames = payload.split("\n\n")
              .filter((frame) => frame.startsWith("data: {")).map((frame) => JSON.parse(frame.slice(6)));
            const receipt = readReceipts().slice(initialReceipts).find((entry) => entry.name === row.name);
            const completion = frames.find((frame) => frame.kind === "status");
            expect(receipt, `deterministic stream for ${row.name}: ${JSON.stringify(completion)}`).toMatchObject({ page: row.page });
            const answerText = frames.filter((frame) => frame.kind === "content")
              .map((frame) => frame.content).join("").trim();
            const citations = frames.find((frame) => frame.kind === "sources")?.citations as EvidenceCitation[];
            const status = completion?.status;
            expect(status, `live status for ${row.name}`).toBe(row.expected);

            async function persistedTurn() {
              const notebook = await browserRead(page, notebookUrl);
              expect(notebook.status).toBe(200);
              return notebook.data.turns.find((turn: { clientRequestId: string }) => turn.clientRequestId === clientRequestId);
            }
            await expect.poll(async () => (await persistedTurn())?.answerStatus).toBe(row.expected);
            const saved = await persistedTurn();
            expect(saved).toMatchObject({ question: row.question, answerText, answerStatus: row.expected });
            citationTurns.push({ id: saved.id, answerStatus: row.expected, answerText, evidence: citations });
            const rendered = page.locator(`[data-turn-id="${saved.id}-a"]`);

            if (row.expected === "answered") {
              expect(saved.basis).toBe("oem_documentation");
              expect(answerText).toBe(row.draft.replace(/\.$/, "") + ` [${receipt?.marker}].`);
              expect(citations).toEqual([expect.objectContaining({ citationId: receipt?.marker, docId, fileId, page: row.page })]);
              expect(saved.evidence).toEqual(citations);
              const quote = citations[0].quote;
              expect(quote, "persisted quote gives the complete synthetic condition").toBe(row.draft);
              expect(await textOnPage(row.page)).toContain(quote);
              expect(await textOnPage(1)).not.toContain(quote);
              const cite = rendered.getByRole("button", { name: `Open citation ${receipt?.marker}:` });
              const [download] = await Promise.all([
                page.waitForResponse((res) => {
                  if (res.url() !== fileUrl || res.request().resourceType() !== "fetch") return false;
                  const open = new URL(res.frame().url());
                  return open.origin === hub && open.pathname === "/v3/source/" &&
                    open.searchParams.get("file") === fileId && open.searchParams.get("page") === String(row.page);
                }),
                cite.click(),
              ]);
              expect(download.status()).toBe(200);
              expect((await download.body()).equals(bytes), "citation viewer uses the exact uploaded bytes").toBe(true);
              const viewer = page.getByRole("dialog", { name: "Source viewer", exact: true });
              await expect(viewer.frameLocator("iframe").locator(`canvas[data-rendered-page="${row.page}"]`)).toBeVisible();
              await screenshot(page, "supported-citation");
              await viewer.getByRole("button", { name: "Close source viewer" }).click();
            } else {
              expect(answerText).toContain("couldn't verify the proposed answer");
              expect(answerText).not.toContain(row.draft.replace(/\.$/, ""));
              expect(citations).toEqual([]);
              expect(saved.evidence).toEqual([]);
              await expect(rendered).toContainText("couldn't verify the proposed answer");
              await expect(rendered.getByRole("button", { name: /open citation/i })).toHaveCount(0);
              await screenshot(page, row.name);
            }
          }
          expect(readReceipts().slice(initialReceipts).map(({ name }) => name)).toEqual(fixture.cases.map(({ name }) => name));
        } finally {
          await manual.destroy();
        }
      });
    }

    await test.step("retain a synthetic attachment when photo analysis is unavailable", async () => {
      const encoded = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 320;
        canvas.height = 150;
        const context = canvas.getContext("2d")!;
        context.fillStyle = "#d5dbe5";
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.fillStyle = "#142032";
        context.font = "24px sans-serif";
        context.fillText("Synthetic test label", 24, 60);
        context.font = "16px sans-serif";
        context.fillText("No real equipment or serial number", 24, 102);
        return canvas.toDataURL("image/png").split(",")[1];
      });
      photoBytes = Buffer.from(encoded, "base64");
      const fileName = "synthetic-test-label.png";
      await page.getByRole("button", { name: "Add attachment", exact: true }).click();
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        page.getByRole("dialog", { name: "Attachment menu" }).getByRole("button", { name: "Photo", exact: true }).click(),
      ]);
      await chooser.setFiles({ name: fileName, mimeType: "image/png", buffer: photoBytes });
      await expect(page.getByRole("list", { name: "Pending attachments" })).toContainText(fileName);
      const chatPath = `/api/equipment-notebooks/${notebookId}/chat/`;
      const lookUrl = `${hub}/api/equipment-notebooks/${notebookId}/look/`;
      const sentChat: string[] = [];
      page.on("request", (request) => {
        const pathname = new URL(request.url()).pathname;
        if (pathname === chatPath && request.method() === "POST") sentChat.push(pathname);
      });
      await page.locator(".fl-composer textarea").fill("Retain the synthetic attachment for this local test.");
      const [look] = await Promise.all([
        page.waitForResponse((response) => response.url() === lookUrl && response.request().method() === "POST"),
        page.getByRole("button", { name: "Send", exact: true }).click(),
      ]);
      expect(look.status()).toBe(503);
      const retained = await look.json();
      expect(retained).toMatchObject({ reason: "recognizer_not_configured", observation: null, attachment: { notebookId } });
      expect(retained.attachment.linkId).toBeTruthy();
      photoFileId = retained.fileId;
      expect(photoFileId).toBeTruthy();
      await expect(page.getByText("The photo was saved, but MIRA couldn't analyze it.")).toBeVisible();
      expect(sentChat, "unavailable photo analysis must not submit a chat turn").toEqual([]);
      await screenshot(page, "photo-retained-analysis-unavailable");
    });

    await test.step("save a technician-confirmed observation", async () => {
      await page.getByTestId("notebook-more").click();
      await page.getByRole("dialog", { name: "Notebook tools" }).getByTestId("notebook-more-item-machine-state").click();
      const panel = page.getByRole("dialog", { name: "Machine state", exact: true });
      await panel.getByLabel("Observation", { exact: true }).fill(observation);
      const [preview] = await Promise.all([
        page.waitForResponse((r) => r.url() === `${hub}/api/equipment-notebooks/${notebookId}/observations/preview/` && r.request().method() === "POST"),
        panel.getByRole("button", { name: "Preview", exact: true }).click(),
      ]);
      expect(preview.status()).toBe(200);
      await panel.getByTestId("observation-fact").selectOption("abnormal_noise");
      await panel.getByTestId("observation-value").selectOption("present");
      const now = new Date();
      const localMinute = new Date(now.valueOf() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
      await panel.getByTestId("observation-time").fill(localMinute);
      const [saved] = await Promise.all([
        page.waitForResponse((r) => r.url() === `${hub}/api/equipment-notebooks/${notebookId}/observations/` && r.request().method() === "POST"),
        panel.getByRole("button", { name: "Confirm", exact: true }).click(),
      ]);
      expect(saved.status()).toBe(201);
      observationId = (await saved.json()).observation.id;
      expect(observationId).toBeTruthy();
      await expect(panel.getByTestId("observation-status")).toHaveAttribute("data-phase", "confirmed");
      await screenshot(page, "observation-saved");
      await panel.getByRole("button", { name: "Close", exact: true }).click();
    });

    await test.step("logout clears access to the saved project and original file", async () => {
      if (isMobile) await page.getByRole("button", { name: "Open navigation", exact: true }).click();
      await page.getByRole("button", { name: "Sign out", exact: true }).click();
      await expect(page).toHaveURL((url) => url.pathname === "/login/");
      expect((await browserRead(page, "/api/me/")).status).toBe(401);
      expect((await browserRead(page, `/api/equipment-notebooks/${notebookId}/`)).status).toBe(401);
      expect((await browserRead(page, `/api/namespace/files/${fileId}/`)).status).toBe(401);
    });
  }, checkIsolation, device);

  await withIsolatedContext(browser, hub, socket, async ({ context, page }) => {
    await test.step("a fresh browser session restores the same project and PDF bytes", async () => {
      expect(await context.cookies()).toEqual([]);
      await page.goto(`${hub}/login/`);
      await page.locator("#magic-email").fill(email);
      await page.getByRole("button", { name: "Send link", exact: true }).click();
      await expect(page.getByText("Check your inbox", { exact: true })).toBeVisible();
      await page.goto(await emailLink(email, "Your FactoryLM sign-in link", "/magic/"));
      await expect(page).toHaveURL((url) => ["/v3/", "/feed/"].includes(url.pathname));
      const me = await browserRead(page, "/api/me/");
      expect(me.status).toBe(200);
      expect(me.data).toMatchObject({ id: userId, email });
      if (isMobile) await page.getByRole("button", { name: "Open navigation", exact: true }).click();
      const savedProject = page.getByRole("button", { name: project, exact: true }).and(page.locator('[data-kind="project"]'));
      await expect(savedProject).toHaveAttribute("data-project-id", `project-${notebookId}`);
      await savedProject.click();
      await expect(page).toHaveURL((url) => url.searchParams.get("notebook") === notebookId);
      await screenshot(page, "project-recovered");
      const restored = await browserRead(page, `/api/equipment-notebooks/${notebookId}/observations/?observation=${observationId}`);
      expect(restored.status).toBe(200);
      expect(restored.data.observation).toMatchObject({ id: observationId, rawReport: observation, factKey: "abnormal_noise" });

      const reloaded = await browserRead(page, `/api/equipment-notebooks/${notebookId}/`);
      expect(reloaded.status).toBe(200);
      for (const turn of citationTurns) {
        expect(reloaded.data.turns.find(({ id }: { id: string }) => id === turn.id)).toMatchObject(turn);
      }
      expect(reloaded.data.photos).toEqual(expect.arrayContaining([
        expect.objectContaining({ fileId: photoFileId, filename: "synthetic-test-label.png", mimeType: "image/png", sizeBytes: photoBytes.byteLength }),
      ]));
      const photo = await browserDownload(page, photoFileId);
      expect(photo.status).toBe(200);
      expect(photo.mimeType).toContain("image/png");
      expect(Buffer.from(photo.bytes).equals(photoBytes), "recovered photo must contain the exact original bytes").toBe(true);
      await page.goto(`${hub}/api/namespace/files/${photoFileId}/`);
      await expect(page.locator("img")).toBeVisible();
      await screenshot(page, "photo-recovered");

      const file = await browserDownload(page, fileId);
      expect(file.status).toBe(200);
      expect(file.mimeType).toContain("application/pdf");
      expect(Buffer.from(file.bytes).equals(fs.readFileSync(pdf)), "download uses the exact uploaded PDF bytes").toBe(true);
      const [viewerDownload] = await Promise.all([
        page.waitForResponse((response) => response.url() === `${hub}/api/namespace/files/${fileId}/` && response.request().resourceType() === "fetch"),
        page.goto(`${hub}/v3/source/?file=${fileId}&page=1`),
      ]);
      expect(viewerDownload.status()).toBe(200);
      expect((await viewerDownload.body()).equals(fs.readFileSync(pdf)), "the viewer must fetch the same bytes as the original upload").toBe(true);
      await expect(page.getByTestId("viewer-caption")).toContainText(`${path.basename(pdf)} · page 1 of ${citationPdf ? 2 : 1}`);
      await expect(page.locator('canvas[data-rendered-page="1"]')).toBeVisible();
      await screenshot(page, "pdf-recovered");
    });
  }, checkIsolation, device);
});
