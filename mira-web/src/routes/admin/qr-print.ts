// mira-web/src/routes/admin/qr-print.ts
import { Hono } from "hono";
import { neon } from "@neondatabase/serverless";
import { requireAdmin, type MiraTokenPayload } from "../../lib/auth.js";
import { listTenantAssets, signinTenantAtlas } from "../../lib/atlas.js";
import { buildStickerSheetPdf, type LabelFormat } from "../../lib/qr-pdf.js";
import { scanUrlFor } from "../../lib/qr-generate.js";
import { ASSET_TAG_RE } from "../../lib/qr-tracker.js";
import {
  atlasEntitlementForWrite,
  lockAtlasEntitlement,
  readAtlasEntitlementBinding,
} from "../../capabilities/stripe-events.js";

type AdminContext = { Variables: { user: MiraTokenPayload } };
export const adminPages = new Hono<AdminContext>();
export const adminApi = new Hono<AdminContext>();

async function findPrintableAssets(tenantId: string, limit: number, ids?: readonly number[]) {
  const binding = await readAtlasEntitlementBinding(tenantId);
  if (!binding) return null;
  const assets = await listTenantAssets(await signinTenantAtlas(binding), limit, ids);
  return { binding, assets };
}

adminPages.get("/qr-print", requireAdmin, async (c) => {
  const user = c.get("user");
  let selection;
  try {
    selection = await findPrintableAssets(user.sub, 200);
  } catch {
    return c.json({ error: "Unable to load this workspace's Atlas assets" }, 503);
  }
  if (!selection) return c.json({ error: "Current Atlas entitlement required" }, 403);
  const { assets } = selection;

  // Fetch existing tags for this tenant so admin can see what's already tagged
  const db = neon(process.env.NEON_DATABASE_URL!);
  const existingTags = await db`
    SELECT atlas_asset_id, asset_tag FROM asset_qr_tags WHERE tenant_id = ${user.sub}::uuid
  ` as Array<{ atlas_asset_id: number; asset_tag: string }>;
  const tagged = new Map(existingTags.map((r) => [r.atlas_asset_id, r.asset_tag]));

  const rows = assets
    .map((a) => {
      const tag = tagged.get(a.id) ?? autoTag(a.name);
      return `<tr>
        <td><input type="checkbox" name="pick" value="${a.id}" ${tagged.has(a.id) ? "checked" : ""}></td>
        <td>${escapeHtml(a.name)}</td>
        <td><input name="tag_${a.id}" value="${escapeHtml(tag)}" pattern="[A-Za-z0-9._-]{1,64}"></td>
        <td>${tagged.has(a.id) ? "tagged" : "new"}</td>
      </tr>`;
    })
    .join("");

  return c.html(`<!doctype html>
<html><head>
  <meta charset="utf-8">
  <title>MIRA — QR Stickers</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 900px; margin: 2rem auto; padding: 1rem; }
    table { width: 100%; border-collapse: collapse; }
    th, td { padding: 0.5rem; border-bottom: 1px solid #eee; text-align: left; }
    input[name^="tag_"] { width: 160px; font-family: monospace; }
    button { padding: 0.75rem 1.5rem; font-size: 1rem; background: #f5a623; border: 0; color: white; cursor: pointer; }
  </style>
</head><body>
  <h1>QR Stickers</h1>
  <p>Check the assets you want stickers for. Edit the tag if needed (letters, numbers, dots, dashes, underscores; max 64 chars).</p>
  <form id="printform">
    <table>
      <tr><th></th><th>Asset</th><th>Tag</th><th>Status</th></tr>
      ${rows}
    </table>
    <p>
    Format:
    <label><input type="radio" name="fmt" value="5163" checked> Avery 5163 (2"×4", 10/sheet — recommended)</label>
    &nbsp;
    <label><input type="radio" name="fmt" value="5160"> Avery 5160 (1"×2.625", 30/sheet)</label>
  </p>
  <p><button type="submit">Generate sticker sheet (PDF)</button></p>
  </form>
  <script>
    document.getElementById('printform').addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const picks = [...form.querySelectorAll('input[name="pick"]:checked')];
      const tags = picks.map(p => ({
        atlas_asset_id: parseInt(p.value, 10),
        asset_tag: form.querySelector('input[name="tag_' + p.value + '"]').value.trim()
      }));
      if (!tags.length) { alert('Select at least one asset'); return; }
      const fmt = form.querySelector('input[name="fmt"]:checked').value;
      const res = await fetch('/api/admin/qr-print-batch', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tags, format: fmt })
      });
      if (!res.ok) { alert('Error: ' + res.status); return; }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'mira-stickers-' + new Date().toISOString().slice(0,10) + '.pdf';
      a.click();
    });
  </script>
</body></html>`);
});

adminApi.post("/api/admin/qr-print-batch", requireAdmin, async (c) => {
  const user = c.get("user");
  const body = await c.req.json<{ tags?: Array<{ asset_tag: string; atlas_asset_id: number }>; format?: string }>().catch(() => null);
  const tags = body?.tags;
  const format: LabelFormat = body?.format === "5160" ? "5160" : "5163";

  if (!Array.isArray(tags) || !tags.length) return c.json({ error: "tags must be non-empty" }, 400);
  for (const t of tags) {
    if (typeof t?.asset_tag !== "string" || !ASSET_TAG_RE.test(t.asset_tag)) {
      return c.json({ error: "Invalid asset_tag" }, 400);
    }
    if (!Number.isSafeInteger(t.atlas_asset_id) || t.atlas_asset_id <= 0) {
      return c.json({ error: "atlas_asset_id must be a positive integer" }, 400);
    }
  }

  const ids = [...new Set(tags.map((tag) => tag.atlas_asset_id))];
  let selection;
  try {
    selection = await findPrintableAssets(user.sub, ids.length, ids);
  } catch {
    return c.json({ error: "Unable to verify this workspace's Atlas assets" }, 503);
  }
  if (!selection) return c.json({ error: "Current Atlas entitlement required" }, 403);
  const { binding, assets } = selection;
  const ownedIds = new Set(assets.map((asset) => asset.id));
  if (!ids.every((id) => ownedIds.has(id))) {
    return c.json({ error: "One or more selected assets are unavailable in this workspace" }, 404);
  }

  const pdfInput = tags.map((t) => ({
    asset_tag: t.asset_tag,
    scan_url: scanUrlFor(t.asset_tag),
  }));
  const tenantName = process.env.MIRA_TENANT_NAME ?? "FactoryLM";
  const pdfBytes = await buildStickerSheetPdf(pdfInput, format, tenantName);

  // The Atlas search and rendering run outside the billing locks. Each
  // assignment still requires that same Atlas binding at the time of writing.
  const db = neon(process.env.NEON_DATABASE_URL!);
  const locks = lockAtlasEntitlement(db, binding);
  const results = await db.transaction([...locks, ...tags.map((tag) => db`
    WITH entitled AS MATERIALIZED (${atlasEntitlementForWrite(db, binding)})
    INSERT INTO asset_qr_tags (tenant_id, asset_tag, atlas_asset_id, printed_at, print_count)
    SELECT ${user.sub}::uuid, ${tag.asset_tag}::text, ${tag.atlas_asset_id}::integer, NOW(), 1
      FROM entitled
    ON CONFLICT (tenant_id, asset_tag) DO UPDATE SET
      printed_at = NOW(),
      print_count = asset_qr_tags.print_count + 1,
      atlas_asset_id = EXCLUDED.atlas_asset_id
    RETURNING asset_tag
  `)], { isolationLevel: "ReadCommitted" });
  if (results.slice(locks.length).some((rows) => rows.length === 0)) {
    return c.json({ error: "Current Atlas entitlement required" }, 403);
  }

  return new Response(new Uint8Array(pdfBytes), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="mira-stickers-${new Date().toISOString().slice(0, 10)}.pdf"`,
    },
  });
});

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function autoTag(name: string): string {
  return name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64) || "ASSET";
}
