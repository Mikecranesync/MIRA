// Opt-in only. See README for the additional local database fixture.
import { test, expect, vi } from "vitest";
import { build } from "esbuild";
import { chromium } from "playwright";
import { NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";

const state = vi.hoisted(() => ({ tenant: "", user: "" }));
vi.mock("@/lib/session", () => ({
  sessionOr401: async () => ({
    tenantId: state.tenant,
    userId: state.user,
    status: "trial",
    email: "offline@example.invalid",
  }),
}));
vi.mock("@/lib/db", async () => {
  const { Pool } = await import("pg");
  const url = new URL(process.env.TEST_DATABASE_URL!);
  if (
    process.env.MIRA_TEST_DB_CONFIRM !== "DISPOSABLE" ||
    url.hostname !== "127.0.0.1" ||
    url.pathname !== "/mira_test" ||
    url.search
  )
    throw Error("Disposable loopback database required");
  return { default: new Pool({ connectionString: url.href }) };
});

test.skipIf(!process.env.CRA308_PROOF)(
  "interrupted manual → same index → cited answer → reload",
  async () => {
    const dir = process.env.CRA308_PROOF!;
    mkdirSync(dir, { recursive: true });
    const tenant = (state.tenant = randomUUID());
    state.user = randomUUID();
    const { default: pool } = await import("@/lib/db");
    vi.stubEnv("NEON_DATABASE_URL", process.env.TEST_DATABASE_URL!);
    const ledger = await pool.query(
      "select file_name from integration_schema_migrations where file_name='077_ingest_claim.sql'",
    );
    expect(ledger.rowCount).toBe(1);
    const code = "Orchid-" + randomUUID().slice(0, 8);
    let calls = 0,
      judges = 0;
    vi.stubEnv("GROQ_API_KEY", "fixture");
    vi.stubEnv("MIRA_ENFORCE_APPROVED_RETRIEVAL", "1");
    vi.stubGlobal("fetch", async (target: string, init?: RequestInit) => {
      const body = String(init?.body);
      if (!body.includes(code)) throw Error("Offline only: " + new URL(target).hostname);
      if (JSON.parse(body).stream === false) {
        judges++;
        console.log("Simulated semantic judge for archive metadata");
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({ verdict: "safe", hazard_class: "none", reason: "Archive label" }),
              },
            },
          ],
        });
      }
      calls++;
      console.log("Offline model received unique PDF text", code);
      const content = "The calibration folder is labelled " + code + " [1].";
      return new Response(
        "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\ndata: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      );
    });
    const { POST: create } = await import("@/app/api/equipment-notebooks/route");
    const { GET: read } = await import("@/app/api/equipment-notebooks/[id]/route");
    const { POST: upload } = await import("@/app/api/namespace/node/[id]/files/route");
    const { POST: attach } = await import("@/app/api/equipment-notebooks/[id]/sources/route");
    const { POST: chat } = await import("@/app/api/equipment-notebooks/[id]/chat/route");
    const { GET: passage } = await import("@/app/api/equipment-notebooks/[id]/sources/[docId]/passage/route");
    const { GET: download } = await import("@/app/api/namespace/files/[id]/route");
    const bundle = await build({
      entryPoints: ["tests/integration/cra308/fixture.tsx"],
      jsx: "automatic",
      bundle: true,
      write: false,
      define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
    });
    const { default: PDF } = await import("pdfkit");
    const doc = new PDF();
    const parts: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => parts.push(chunk));
    const done = new Promise((resolve) => doc.on("end", resolve));
    doc.text(
      "Training archive. This reference describes the synthetic archive and filing system. No operational instructions.",
    );
    doc
      .addPage()
      .text(
        "The calibration folder is labelled " +
          code +
          ". The archive clerk uses the calibration folder label to locate the filing records.",
      );
    doc.end();
    await done;
    const file = { name: "archive.pdf", mimeType: "application/pdf", buffer: Buffer.concat(parts) };
    const browser = await chromium.launch({ args: ["--disable-background-networking"] });
    const page = await browser.newPage({ viewport: { width: 880, height: 820 }, serviceWorkers: "block" });
    page.setDefaultTimeout(4000);
    page.on("pageerror", (e) => errors.push(e.message));
    let notebook = "",
      node = "",
      fileId = "",
      docId = "";
    const errors: string[] = [];
    const params = (id: string) => ({ params: Promise.resolve({ id }) });
    const origin = "http://127.0.0.1:57913";
    await page.route("**/*", async (route) => {
      const req = route.request(),
        url = new URL(req.url()),
        path = url.pathname;
      if (url.origin !== origin) {
        errors.push(url.origin);
        return route.abort();
      }
      if (path === "/")
        return route.fulfill({
          contentType: "text/html",
          body: `<meta charset="utf-8"><style>body{font:17px system-ui;margin:36px auto;max-width:720px;--fl-accent:#1644a8;--fl-surface:white;--fl-ink:#112244;--fl-muted:#526078;--fl-line:#ddd;--fl-line-strong:#bbb;--fl-radius:9px;--fl-fs-sm:16px;--border:#ccc}button,textarea,input{font:inherit;padding:9px;border-radius:9px;background:white}svg{vertical-align:middle}button,textarea{color:#203344!important}button{border:1px solid #aaa}button[style*="accent"]{color:white!important}aside{margin-top:24px;color:#183b81}dialog{max-width:640px}textarea{width:80%}</style><small>CRA-308 · Offline component test · Simulated inference</small><div id="app"></div><script src="/fixture.js"></script>`,
        });
      if (path === "/fixture.js")
        return route.fulfill({ contentType: "application/javascript", body: bundle.outputFiles[0].text });
      if (path.endsWith("/tree/")) return route.fulfill({ json: { nodes: [], tree: [] } });
      if (path === "/hub/api/files/") return route.fulfill({ json: { files: [] } });
      try {
        const request = new NextRequest(req.url(), {
          method: req.method(),
          headers: req.headers(),
          body: req.postDataBuffer() as BodyInit | null,
        });
        const res = path.endsWith("/equipment-notebooks/")
          ? await create(request)
          : path.endsWith("/files/")
            ? await upload(request, params(node))
            : path.endsWith("/sources/")
              ? await attach(request, params(notebook))
              : path.endsWith("/chat/")
                ? await chat(request, params(notebook))
                : path.endsWith("/passage/")
                  ? await passage(request, { params: Promise.resolve({ id: notebook, docId }) })
                  : await read(request, params(notebook));
        const body = await res.text();
        console.log(req.method(), path, res.status, body.slice(0, 550));
        if (path.endsWith("/equipment-notebooks/")) {
          const nb = JSON.parse(body).notebook;
          notebook = nb.id;
          node = nb.nodeId;
        }
        if (path.endsWith("/files/")) {
          const result = JSON.parse(body);
          if (!fileId) {
            expect(res.status).toBe(201);
            expect(result.indexed).toBe(false);
            fileId = result.fileId;
          } else expect(result).toMatchObject({ fileId, uploadId: docId, indexed: true });
        }
        if (path.endsWith("/chat/")) {
          const frames = body
            .split("\n")
            .filter((line) => line.startsWith("data: {"))
            .map((line) => JSON.parse(line.slice(6)));
          expect(frames.find((frame) => frame.kind === "sources")?.citations).toMatchObject([
            { docId, fileId, page: 2 },
          ]);
        }
        if (!res.ok) errors.push(body);
        await route.fulfill({ status: res.status, contentType: res.headers.get("content-type")!, body });
      } catch (e) {
        console.error(e);
        errors.push(String(e));
        await route.abort();
      }
    });
    const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
    const shot = (name: string) => page.screenshot({ path: dir + "/" + name + ".png", fullPage: true });
    try {
      await page.goto(origin);
      await page.getByText("General (no machine)", { exact: true }).first().click();
      await page.getByRole("textbox").fill("Archive recovery");
      await click("Next");
      await page.locator("input[type=file]").setInputFiles(file);
      await click("Review");
      await shot("01-setup");
      // Interrupt only the final link after the real PDF parser and index commit.
      const files = await import("@/lib/workspace-files");
      const fail = vi
        .spyOn(files, "linkFileToUpload")
        .mockRejectedValueOnce(Error("Injected finalization interruption"));
      await click("Create project");
      await page.getByText("Continue", { exact: true }).waitFor();
      expect(fail).toHaveBeenCalledTimes(1);
      fail.mockRestore();
      await shot("02-interrupted");
      const snapshot = async () =>
        (
          await pool.query(
            `SELECT f.id, f.upload_id, u.id AS doc, u.status, u.kb_chunk_count
      FROM namespace_direct_uploads f JOIN hub_uploads u ON u.tenant_id=f.tenant_id::text AND u.kg_entity_id=f.node_id
      WHERE f.tenant_id=$1::uuid AND f.node_id=$2`,
            [tenant, node],
          )
        ).rows;
      const before = await snapshot();
      console.log("interrupted", before);
      expect(before).toHaveLength(1);
      expect(before[0]).toMatchObject({ id: fileId, upload_id: null, status: "parsed", kb_chunk_count: 2 });
      docId = before[0].doc;
      await click("Continue");
      await click("Open project");
      await page.getByLabel("Upload again").setInputFiles(file);
      await page.getByText("1 searchable manual").waitFor();
      console.log("recovered", await snapshot());
      expect(await snapshot()).toEqual([{ ...before[0], upload_id: docId }]);
      await shot("03-indexed");
      await page.getByLabel("Ask this machine anything").fill("What is the calibration folder label?");
      await click("Send");
      await page
        .getByText(/supporting passage/)
        .first()
        .waitFor();
      await page
        .getByText(new RegExp("The calibration folder is labelled " + code))
        .first()
        .waitFor();
      await shot("04-answer");
      await page.reload();
      await page
        .getByText(new RegExp("The calibration folder is labelled " + code))
        .first()
        .waitFor();
      await page
        .getByText(/supporting passage/)
        .first()
        .click();
      await page
        .getByRole("button", { name: /archive.pdf.*p\.2/i })
        .first()
        .click();
      await page.locator("aside").getByText(code, { exact: false }).waitFor();
      expect(await page.locator("#app").innerText()).toContain(code);
      await shot("05-reloaded");
      const req = new NextRequest(origin + "/");
      expect(Buffer.from(await (await download(req, params(fileId))).arrayBuffer()).equals(file.buffer)).toBe(
        true,
      );
      state.tenant = randomUUID();
      expect((await read(req, params(notebook))).status).toBe(404);
      expect((await download(req, params(fileId))).status).toBe(404);
      expect((await passage(req, { params: Promise.resolve({ id: notebook, docId }) })).status).toBe(404);
      expect(calls).toBe(1);
      expect(judges).toBe(1);
      expect(errors).toEqual([]);
      console.log("Foreign notebook, original PDF and passage denied. Original bytes retained.");
    } catch (e) {
      console.error(await page.locator("body").innerText());
      throw e;
    } finally {
      await browser.close();
      await pool.end();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  },
  30000,
);
