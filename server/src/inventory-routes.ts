// /api/inventory: browse the local reference library, correct metadata, confirm associations, approve references.
// Everything here is local: no paid call, no network access.
import fs from "node:fs";
import { Router, type Response } from "express";
import { pool } from "./db.ts";
import { COMPONENT_TAGS } from "./inventory-glb.ts";
import { INVENTORY_CATEGORIES } from "./inventory-config.ts";
import { invPath, modelBytes } from "./inventory-import.ts";
import { addHumanTag, listProducts, productDetail, setLinkStatus, summary } from "./inventory.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (v: unknown, n: number) => String(v ?? "").replace(/[\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
export const inventoryRoutes = Router();

inventoryRoutes.get("/summary", async (_req, res) => res.json(await summary()));

inventoryRoutes.get("/products", async (req, res) => {
  res.json(await listProducts({ q: text(req.query.q, 60), category: INVENTORY_CATEGORIES.includes(req.query.category as never) ? String(req.query.category) : "", limit: Number(req.query.limit) || 200 }));
});

inventoryRoutes.get("/products/:id", async (req, res) => {
  const p = UUID.test(req.params.id) ? await productDetail(req.params.id) : null;
  if (!p) return res.status(404).json({ error: "Inventory product not found." });
  res.json(p);
});

/** Metadata correction without reimport: { category?, style?, notes? }. */
inventoryRoutes.patch("/products/:id", async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(404).json({ error: "Inventory product not found." });
  const b = req.body ?? {};
  if (b.category !== undefined && !INVENTORY_CATEGORIES.includes(b.category)) return res.status(400).json({ error: "Unknown category." });
  const { rowCount } = await pool.query(`UPDATE inventory_products SET
      category = coalesce($2, category), category_source = CASE WHEN $2 IS NULL THEN category_source ELSE 'human' END,
      style = CASE WHEN $3::boolean THEN $4 ELSE style END, notes = CASE WHEN $5::boolean THEN $6 ELSE notes END, updated_at = now()
    WHERE id = $1`, [req.params.id, b.category ?? null, b.style !== undefined, text(b.style, 60) || null, b.notes !== undefined, text(b.notes, 500) || null]);
  if (!rowCount) return res.status(404).json({ error: "Inventory product not found." });
  res.json(await productDetail(req.params.id));
});

/** A person confirms or rejects that files belong to this product: { status, assetIds? }. */
inventoryRoutes.post("/products/:id/links", async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(404).json({ error: "Inventory product not found." });
  const status = req.body?.status;
  if (!["verified", "suggested", "rejected"].includes(status)) return res.status(400).json({ error: "status must be verified, suggested or rejected." });
  const ids = Array.isArray(req.body?.assetIds) ? (req.body.assetIds as unknown[]).map(String).filter((x) => UUID.test(x)) : null;
  await setLinkStatus(req.params.id, status, ids, status === "verified" ? "Confirmed by a person in the inventory library" : `Marked ${status} by a person`);
  res.json(await productDetail(req.params.id));
});

/** { referenceStatus?, presentationExample?, viewLabel?, captureKind?, reflection?, notes? } */
inventoryRoutes.patch("/assets/:id", async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(404).json({ error: "Asset not found." });
  const b = req.body ?? {};
  const pick = <T extends string>(v: unknown, ok: readonly T[]) => (v === undefined ? null : ok.includes(v as T) ? (v as T) : undefined);
  const ref = pick(b.referenceStatus, ["unreviewed", "approved", "rejected"] as const);
  const cap = pick(b.captureKind, ["unknown", "photo", "render"] as const);
  const refl = pick(b.reflection, ["not-assessed", "none-visible", "present"] as const);
  if (ref === undefined || cap === undefined || refl === undefined) return res.status(400).json({ error: "Invalid value." });
  const { rows: [a] } = await pool.query(`UPDATE inventory_assets SET
      reference_status = coalesce($2, reference_status), capture_kind = coalesce($3, capture_kind), reflection = coalesce($4, reflection),
      presentation_example = coalesce($5, presentation_example),
      view_label = CASE WHEN $6::boolean THEN $7 ELSE view_label END, notes = CASE WHEN $8::boolean THEN $9 ELSE notes END, updated_at = now()
    WHERE id = $1 RETURNING id, kind, presentation_example, analysis`,
  [req.params.id, ref, cap, refl, typeof b.presentationExample === "boolean" ? b.presentationExample : null, b.viewLabel !== undefined, text(b.viewLabel, 40) || null, b.notes !== undefined, text(b.notes, 500) || null]);
  if (!a) return res.status(404).json({ error: "Asset not found." });
  const warning = a.presentation_example && a.analysis?.whiteBackground !== true ? "This image has no measured white background, so it will not be offered as a finish example." : null;
  res.json({ ok: true, warning });
});

/** { productId?, assetId?, tag } - a person's own component tag (source "human"). */
inventoryRoutes.post("/tags", async (req, res) => {
  const tag = String(req.body?.tag ?? "");
  if (!COMPONENT_TAGS.includes(tag as never)) return res.status(400).json({ error: `Use one of: ${COMPONENT_TAGS.join(", ")}.` });
  const productId = UUID.test(String(req.body?.productId)) ? String(req.body.productId) : null;
  const assetId = UUID.test(String(req.body?.assetId)) ? String(req.body.assetId) : null;
  if (!productId && !assetId) return res.status(400).json({ error: "Give productId or assetId." });
  await addHumanTag({ productId, assetId, tag, detail: text(req.body?.detail, 200) || "Confirmed by a person" });
  res.status(201).json({ ok: true });
});

inventoryRoutes.delete("/tags/:id", async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(404).json({ error: "Tag not found." });
  await pool.query("DELETE FROM inventory_tags WHERE id = $1", [req.params.id]);
  res.json({ ok: true });
});

function sendStored(res: Response, rel: string | null, type?: string) {
  const f = rel ? invPath(rel) : "";
  if (!f || !fs.existsSync(f)) return res.status(404).json({ error: "File not found." });
  if (type) res.type(type);
  res.sendFile(f, { maxAge: "7d", immutable: true });
}

inventoryRoutes.get("/cut-guides/:key", (req, res) => {
  if (!/^[a-f0-9]{64}$/.test(req.params.key)) return res.sendStatus(404);
  sendStored(res, `cut-guides/${req.params.key}.jpg`, "image/jpeg");
});

inventoryRoutes.get("/assets/:id/thumb", async (req, res) => {
  const { rows: [a] } = UUID.test(req.params.id) ? await pool.query("SELECT thumb FROM inventory_assets WHERE id = $1", [req.params.id]) : { rows: [] };
  sendStored(res, a?.thumb ?? null);
});
inventoryRoutes.get("/assets/:id/file", async (req, res) => {
  const { rows: [a] } = UUID.test(req.params.id) ? await pool.query("SELECT file, mime FROM inventory_assets WHERE id = $1 AND kind = 'image'", [req.params.id]) : { rows: [] };
  sendStored(res, a?.file ?? null, a?.mime);
});
inventoryRoutes.get("/renders/:id/:what", async (req, res) => {
  const { rows: [r] } = UUID.test(req.params.id) ? await pool.query("SELECT file, thumb FROM inventory_renders WHERE id = $1", [req.params.id]) : { rows: [] };
  sendStored(res, r ? (req.params.what === "thumb" ? r.thumb : r.file) : null);
});

/** The original inventory GLB (existing model, with its provenance), read from app storage or the archive and
 *  checked against its recorded sha256 before it is sent. */
inventoryRoutes.get("/assets/:id/download", async (req, res) => {
  const { rows: [a] } = UUID.test(req.params.id) ? await pool.query(`SELECT a.sha256, a.storage, a.file, a.original_name, s.archive_path, s.entry_path FROM inventory_assets a
    JOIN LATERAL (SELECT archive_path, entry_path FROM inventory_asset_sources WHERE asset_id = a.id LIMIT 1) s ON true WHERE a.id = $1 AND a.kind = 'model'`, [req.params.id]) : { rows: [] };
  if (!a) return res.status(404).json({ error: "Model not found." });
  try {
    const buf = await modelBytes(a);
    res.attachment(String(a.original_name ?? "model.glb").replace(/[^\w .-]+/g, "_")).type("model/gltf-binary").send(buf);
  } catch (e) { res.status(410).json({ error: `The original model is not available: ${(e as Error).message}` }); }
});
