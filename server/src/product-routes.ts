import fs from "node:fs";
import path from "node:path";
import { Router, type Request, type Response } from "express";
import multer from "multer";
import { config } from "./config.ts";
import { sniffImage, storedInputs } from "./conversions.ts";
import { getConversion, pool, settings } from "./db.ts";
import {
  addPhotos, approve, createProduct, generateModel, geminiUsedToday, getProduct, getRef, listProducts, MAX_ORIGINALS, productDir, productPublic,
  regenerateRef, removeRef, reorder, requestCleanup, requestViews, updateRef, type RefView,
} from "./products.ts";
import { geminiStatus, StudioError } from "./studio.ts";
import { CATEGORIES, type Category } from "./studio-prompts.ts";

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: MAX_ORIGINALS } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (v: unknown, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

export const products = Router();

function fail(res: Response, e: unknown) {
  if (e instanceof StudioError) return res.status(e.status).json({ error: e.message });
  if (e instanceof RangeError) return res.status(400).json({ error: e.message });
  throw e;
}

function uploads(req: Request, res: Response) {
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  if (!files.length) { res.status(400).json({ error: "Add at least one photo." }); return null; }
  for (const f of files) {
    const type = sniffImage(f.buffer);
    if (!type) { res.status(400).json({ error: `“${f.originalname}” is not a JPG, PNG or WebP image.` }); return null; }
    f.mimetype = type;
  }
  return files;
}

async function product(req: Request, res: Response) {
  const id = String(req.params.id);
  const p = UUID.test(id) ? await getProduct(id) : undefined;
  if (!p) res.status(404).json({ error: "This product was not found." });
  return p;
}

async function ref(req: Request, res: Response) {
  const id = String(req.params.id);
  const r = UUID.test(id) ? await getRef(id) : undefined;
  if (!r) res.status(404).json({ error: "This image was not found." });
  return r;
}

/** Paid AI steps need Gemini set up and an explicit confirmation from the browser. */
function paid(req: Request, res: Response): boolean {
  const s = geminiStatus();
  if (!s.ready) { res.status(503).json({ error: "AI preparation is not set up (Gemini key or model missing in server/.env). You can still use your own photos." }); return false; }
  if (req.body?.confirm !== true) { res.status(400).json({ error: "Confirm this paid step first." }); return false; }
  return true;
}

products.get("/config", async (_req, res) => {
  const g = config.gemini;
  const s = geminiStatus();
  res.json({
    gemini: { ready: s.ready, pricePerImageUsd: g.pricePerImageUsd, remainingToday: Math.max(0, g.dailyLimit - (await geminiUsedToday())), dailyLimit: g.dailyLimit },
    engineReady: Boolean(settings.meshyKey()), maxOriginals: MAX_ORIGINALS,
  });
});

products.get("/", async (_req, res) => res.json(await listProducts()));

products.post("/", upload.array("images", MAX_ORIGINALS), async (req, res) => {
  const files = uploads(req, res);
  if (!files) return;
  try {
    const id = await createProduct(text(req.body?.name, 80) || "Jewelry piece", files);
    res.status(201).json(await productPublic(id));
  } catch (e) { fail(res, e); }
});

/** New product from the stored photos of an existing model (nothing is uploaded again). */
products.post("/from-conversion/:id", async (req, res) => {
  const id = String(req.params.id);
  const conv = UUID.test(id) ? await getConversion(id) : undefined;
  if (!conv) return res.status(404).json({ error: "This model was not found." });
  if (conv.product_id && (await getProduct(conv.product_id))) return res.json(await productPublic(conv.product_id));
  const images = storedInputs(conv);
  if (!images) return res.status(410).json({ error: "The original photos of this model are no longer stored." });
  try {
    const pid = await createProduct(conv.name, images);
    res.status(201).json(await productPublic(pid));
  } catch (e) { fail(res, e); }
});

products.get("/:id", async (req, res) => {
  if (await product(req, res)) res.json(await productPublic(String(req.params.id)));
});

/** { name?, sku?, category?, dimension?: { value, unit, what } | null, primaryRefId? } */
products.patch("/:id", async (req, res) => {
  const p = await product(req, res);
  if (!p) return;
  const b = req.body ?? {};
  const name = b.name !== undefined ? text(b.name, 80) : p.name;
  if (!name) return res.status(400).json({ error: "Use a name of 1 to 80 characters." });
  const sku = b.sku !== undefined ? text(b.sku, 60) || null : p.sku;
  const category = b.category !== undefined ? (CATEGORIES.includes(b.category) ? (b.category as Category) : "other") : p.category;
  let dimension = p.dimension;
  if (b.dimension !== undefined) {
    const v = Number(b.dimension?.value);
    dimension = b.dimension && Number.isFinite(v) && v > 0 && v < 100000
      ? { value: v, unit: ["mm", "cm", "in"].includes(b.dimension.unit) ? b.dimension.unit : "mm", what: text(b.dimension.what, 60) }
      : null;
  }
  let primary = p.primary_ref;
  let primaryChanged = false;
  if (b.primaryRefId !== undefined && b.primaryRefId !== p.primary_ref) {
    const ok = await pool.query("SELECT 1 FROM product_refs WHERE id = $1 AND product_id = $2 AND kind = 'original'", [String(b.primaryRefId), p.id]);
    if (!ok.rowCount) return res.status(400).json({ error: "Choose one of this product's own photos." });
    primary = String(b.primaryRefId);
    primaryChanged = true;
  }
  await pool.query(`UPDATE products SET name = $2, sku = $3, category = $4, dimension = $5, primary_ref = $6, updated_at = now()${primaryChanged ? ", approval = NULL" : ""} WHERE id = $1`,
    [p.id, name, sku, category, dimension ? JSON.stringify(dimension) : null, primary]);
  res.json(await productPublic(p.id));
});

products.post("/:id/photos", upload.array("images", MAX_ORIGINALS), async (req, res) => {
  const p = await product(req, res);
  if (!p) return;
  const files = uploads(req, res);
  if (!files) return;
  try { await addPhotos(p.id, files); res.json(await productPublic(p.id)); } catch (e) { fail(res, e); }
});

products.post("/:id/cleanup", async (req, res) => {
  const p = await product(req, res);
  if (!p || !paid(req, res)) return;
  const r = UUID.test(String(req.body?.refId)) ? await getRef(String(req.body.refId)) : undefined;
  if (!r || r.product_id !== p.id) return res.status(404).json({ error: "This photo was not found." });
  try { await requestCleanup(r); res.status(201).json(await productPublic(p.id)); } catch (e) { fail(res, e); }
});

products.post("/:id/views", async (req, res) => {
  const p = await product(req, res);
  if (!p || !paid(req, res)) return;
  try { await requestViews(p.id, Array.isArray(req.body?.views) ? (req.body.views as RefView[]) : []); res.status(201).json(await productPublic(p.id)); } catch (e) { fail(res, e); }
});

products.post("/:id/order", async (req, res) => {
  const p = await product(req, res);
  if (!p) return;
  const ids = Array.isArray(req.body?.refIds) ? (req.body.refIds as unknown[]).map(String).filter((x) => UUID.test(x)).slice(0, 40) : [];
  await reorder(p.id, ids);
  res.json(await productPublic(p.id));
});

/** { refIds: [...exact order shown to the user], checklist: true } */
products.post("/:id/approve", async (req, res) => {
  const p = await product(req, res);
  if (!p) return;
  if (req.body?.checklist !== true) return res.status(400).json({ error: "Go through the checklist first." });
  try { await approve(p.id, Array.isArray(req.body?.refIds) ? req.body.refIds.map(String) : []); res.json(await productPublic(p.id)); } catch (e) { fail(res, e); }
});

/** { requestKey, detail, confirm: true } → the new model (conversion). */
products.post("/:id/generate", async (req, res) => {
  const p = await product(req, res);
  if (!p) return;
  if (req.body?.confirm !== true) return res.status(400).json({ error: "Confirm the generation first." });
  const key = String(req.body?.requestKey ?? "");
  if (!/^[\w-]{8,64}$/.test(key)) return res.status(400).json({ error: "Missing request key." });
  try {
    const r = await generateModel(p.id, key, req.body?.detail === "high" ? "high" : "standard");
    res.status(r.created ? 201 : 200).json(r.conversion);
  } catch (e) { fail(res, e); }
});

products.patch("/refs/:id", async (req, res) => {
  const r = await ref(req, res);
  if (!r) return;
  try { await updateRef(r, req.body ?? {}); res.json(await productPublic(r.product_id)); } catch (e) { fail(res, e); }
});

products.delete("/refs/:id", async (req, res) => {
  const r = await ref(req, res);
  if (!r) return;
  try { await removeRef(r); res.json(await productPublic(r.product_id)); } catch (e) { fail(res, e); }
});

products.post("/refs/:id/regenerate", async (req, res) => {
  const r = await ref(req, res);
  if (!r || !paid(req, res)) return;
  try { await regenerateRef(r); res.status(201).json(await productPublic(r.product_id)); } catch (e) { fail(res, e); }
});

// ---- files: /files/products/<product>/<file> ------------------------------------------------------------

export const productFiles = Router();
productFiles.get("/:product/:name", (req, res) => {
  const pid = String(req.params.product);
  const name = String(req.params.name);
  const file = UUID.test(pid) && /^[0-9a-f-]{36}\.(png|jpg|webp)$/.test(name) ? path.join(productDir(pid), name) : "";
  if (!file || !fs.existsSync(file)) return res.status(404).json({ error: "File not found." });
  res.sendFile(file, { maxAge: "7d", immutable: true });
});
