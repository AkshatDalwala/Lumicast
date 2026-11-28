import fs from "node:fs";
import path from "node:path";
import { Router, type Request, type Response } from "express";
import multer from "multer";
import { config } from "./config.ts";
import { sniffImage, startConversion, storedInputs, usedToday } from "./conversions.ts";
import { getConversion, pool, settings } from "./db.ts";
import {
  addSources, createBatch, createProject, geminiStatus, getProjectRow, imagesToday, listProjects, MAX_SOURCES, projectPublic, VIDEO_FRAMES,
  createEditBatch, estimatePerImage, regenerate, studioDir, StudioError, type ImageRow,
} from "./studio.ts";
import { toJpeg, zip } from "./studio-files.ts";
import { CATEGORIES, cleanFacts, cleanLabel, imageFileName, METAL_LABEL, GEM_LABEL, parseRequest, VIEW_LABEL, type Category, type StudioSettings } from "./studio-prompts.ts";

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 40 * 1024 * 1024, files: MAX_SOURCES } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cleanName = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
const category = (v: unknown): Category => (CATEGORIES.includes(v as Category) ? (v as Category) : "other");

export const studio = Router();

const fail = (res: Response, e: unknown) => {
  if (e instanceof StudioError) return res.status(e.status).json({ error: e.message });
  if (e instanceof RangeError) return res.status(400).json({ error: e.message });
  throw e;
};

function checkUploads(req: Request, res: Response) {
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  if (!files.length) { res.status(400).json({ error: "Add at least one photo." }); return null; }
  for (const f of files) {
    const type = sniffImage(f.buffer);
    if (!type) { res.status(400).json({ error: `“${f.originalname}” is not a JPG, PNG or WebP image.` }); return null; }
    f.mimetype = type;
    // Frames the browser took from a video arrive as video-frame-NN.jpg.
  }
  // "meta" (JSON array, one entry per file): { time, label } for frames captured from a video, { label } for photos.
  let meta: { time?: unknown; label?: unknown }[] = [];
  try { const m = JSON.parse(String(req.body?.meta ?? "[]")); if (Array.isArray(m)) meta = m; } catch { /* no meta */ }
  for (const [i, f] of files.entries()) {
    const m = meta[i] ?? {};
    const s = f as Express.Multer.File & { fromVideo?: boolean; videoTime?: number | null; label?: string | null };
    s.fromVideo = typeof m.time === "number" || /^video-frame-\d+\.(jpg|png)$/.test(f.originalname);
    s.videoTime = typeof m.time === "number" && m.time >= 0 ? m.time : null;
    s.label = typeof m.label === "string" ? m.label : null;
  }
  return files;
}

studio.get("/config", async (_req, res) => {
  const st = geminiStatus();
  const g = config.gemini;
  res.json({ ready: st.ready, reason: st.reason, provider: "Gemini", model: g.model, imageSize: g.imageSize, aspectRatio: g.aspectRatio,
    maxOutputs: g.maxOutputs, maxImages: g.maxImages, maxSources: MAX_SOURCES, videoFrames: VIDEO_FRAMES,
    pricePerImageUsd: estimatePerImage(), priceIsListPrice: g.pricePerImageUsd === null,
    remainingToday: Math.max(0, g.dailyLimit - (await imagesToday())), dailyLimit: g.dailyLimit });
});


studio.get("/projects", async (_req, res) => res.json(await listProjects()));

/** Image-only project from uploaded photos (multipart "images", plus name and category). */
studio.post("/projects", upload.array("images", MAX_SOURCES), async (req, res) => {
  const files = checkUploads(req, res);
  if (!files) return;
  try {
    const id = await createProject({ name: cleanName(req.body?.name) || "Untitled piece", category: category(req.body?.category), images: files, origin: "upload" });
    res.status(201).json(await projectPublic(id));
  } catch (e) { if ((e as Error).message.includes("could not be read")) return res.status(400).json({ error: (e as Error).message }); throw e; }
});

/** Project from a 3D model's stored photos. Reuses the project already linked to that model. */
studio.post("/projects/from-conversion/:id", async (req, res) => {
  const id = String(req.params.id);
  const conv = UUID.test(id) ? await getConversion(id) : undefined;
  if (!conv) return res.status(404).json({ error: "This model was not found." });
  const { rows: [existing] } = await pool.query<{ id: string }>("SELECT id FROM studio_projects WHERE conversion_id = $1 ORDER BY created_at LIMIT 1", [id]);
  if (existing) return res.json(await projectPublic(existing.id));
  const images = storedInputs(conv);
  if (!images) return res.status(410).json({ error: "The original photos of this model are no longer stored." });
  const pid = await createProject({ name: conv.name, category: "other", images, conversionId: conv.id, origin: "conversion" });
  res.status(201).json(await projectPublic(pid));
});

async function project(req: Request, res: Response) {
  const id = String(req.params.id);
  const p = UUID.test(id) ? await getProjectRow(id) : undefined;
  if (!p) res.status(404).json({ error: "This studio project was not found." });
  return p;
}

studio.get("/projects/:id", async (req, res) => {
  if (!(await project(req, res))) return;
  res.json(await projectPublic(String(req.params.id)));
});

/** { name?, category?, primarySourceId? } */
studio.patch("/projects/:id", async (req, res) => {
  const p = await project(req, res);
  if (!p) return;
  const name = req.body?.name !== undefined ? cleanName(req.body.name) : p.name;
  if (!name) return res.status(400).json({ error: "Use a name of 1 to 80 characters." });
  let primary = p.primary_source;
  if (req.body?.primarySourceId !== undefined) {
    const ok = await pool.query("SELECT 1 FROM studio_sources WHERE id = $1 AND project_id = $2", [String(req.body.primarySourceId), p.id]);
    if (!ok.rowCount) return res.status(400).json({ error: "That photo is not part of this project." });
    primary = String(req.body.primarySourceId);
  }
  const cat = req.body?.category !== undefined ? category(req.body.category) : p.category;
  const facts = req.body?.facts !== undefined ? cleanFacts(req.body.facts) || null : p.facts;
  await pool.query("UPDATE studio_projects SET name = $2, category = $3, primary_source = $4, facts = $5, updated_at = now() WHERE id = $1", [p.id, name, cat, primary, facts]);
  res.json(await projectPublic(p.id));
});

/** Generate selected views: { requestKey, sourceIds }. One paid request per chosen original, nothing else. */
studio.post("/projects/:id/edits", async (req, res) => {
  const p = await project(req, res);
  if (!p) return;
  const st = geminiStatus();
  if (!st.ready) return res.status(503).json({ error: st.reason });
  const key = String(req.body?.requestKey ?? "");
  if (!/^[\w-]{8,64}$/.test(key)) return res.status(400).json({ error: "Missing request key." });
  const ids = Array.isArray(req.body?.sourceIds) ? (req.body.sourceIds as unknown[]).map(String).filter((x) => UUID.test(x)) : [];
  try {
    const r = await createEditBatch(p.id, key, ids);
    res.status(r.created ? 201 : 200).json(await projectPublic(p.id));
  } catch (e) { fail(res, e); }
});

/** Rename a view or change an original's label: { label }. */
studio.patch("/sources/:id", async (req, res) => {
  const id = String(req.params.id);
  const { rows: [src] } = UUID.test(id) ? await pool.query<{ project_id: string }>("SELECT project_id FROM studio_sources WHERE id = $1", [id]) : { rows: [] };
  if (!src) return res.status(404).json({ error: "Image not found." });
  await pool.query("UPDATE studio_sources SET label = $2 WHERE id = $1", [id, cleanLabel(req.body?.label) || null]);
  res.json(await projectPublic(src.project_id));
});

/** Start a 3D model from images the user picked: { imageIds, sourceIds, detail }. Edited images must be approved.
 *  This spends 3D credits, so it only ever runs from this explicit request. */
studio.post("/projects/:id/to-3d", async (req, res) => {
  const p = await project(req, res);
  if (!p) return;
  const pick = (v: unknown) => (Array.isArray(v) ? (v as unknown[]).map(String).filter((x) => UUID.test(x)) : []);
  const imageIds = pick(req.body?.imageIds), sourceIds = pick(req.body?.sourceIds);
  const total = imageIds.length + sourceIds.length;
  if (total < 1 || total > 4) return res.status(400).json({ error: "Choose 1 to 4 images for the 3D model." });
  const dir = studioDir(p.id);
  const files: { file: string }[] = [];
  if (imageIds.length) {
    const { rows } = await pool.query<{ id: string; file: string | null; review: string; status: string }>(
      "SELECT i.id, i.file, i.review, i.status FROM studio_images i JOIN studio_batches b ON b.id = i.batch_id WHERE b.project_id = $1 AND i.id = ANY($2)", [p.id, imageIds]);
    if (rows.length !== imageIds.length) return res.status(400).json({ error: "One of the chosen images is not part of this project." });
    if (rows.some((r) => r.status !== "ready" || r.review !== "approved" || !r.file)) return res.status(409).json({ error: "Only approved images can be used for the 3D model. Approve them first, or use the originals." });
    for (const id of imageIds) files.push({ file: rows.find((r) => r.id === id)!.file! });
  }
  if (sourceIds.length) {
    const { rows } = await pool.query<{ id: string; file: string }>("SELECT id, file FROM studio_sources WHERE project_id = $1 AND id = ANY($2)", [p.id, sourceIds]);
    if (rows.length !== sourceIds.length) return res.status(400).json({ error: "One of the chosen originals is not part of this project." });
    for (const id of sourceIds) files.push({ file: rows.find((r) => r.id === id)!.file });
  }
  if (!settings.meshyKey()) return res.status(503).json({ error: "The 3D converter is not set up yet: the API key is missing on the server." });
  if ((await usedToday()) >= settings.dailyLimit()) return res.status(429).json({ error: `Today's limit of ${settings.dailyLimit()} 3D models is reached.` });
  const images = [];
  for (const [i, f] of files.entries()) {
    const full = path.join(dir, f.file);
    if (!fs.existsSync(full)) return res.status(410).json({ error: "One of the chosen images is no longer stored." });
    // The 3D service takes JPG or PNG up to 20 MB: large or WebP images are converted to PNG/JPG first.
    let buffer: Buffer = fs.readFileSync(full);
    let mimetype = sniffImage(buffer);
    if (mimetype === "image/webp" || buffer.length > 18 * 1024 * 1024) { buffer = await toJpeg(full); mimetype = "image/jpeg"; }
    if (!mimetype) return res.status(400).json({ error: "One of the chosen images could not be read." });
    images.push({ buffer, mimetype, originalname: `view-${i + 1}` });
  }
  const detail = req.body?.detail === "standard" ? "standard" : "high";
  const conversion = await startConversion(images, { detail, aiModel: settings.aiModel() }, p.name);
  if (conversion.status !== "failed" && conversion.status !== "unknown") await pool.query("UPDATE studio_projects SET conversion_id = $2 WHERE id = $1 AND conversion_id IS NULL", [p.id, conversion.id]);
  res.status(conversion.status === "failed" || conversion.status === "unknown" ? 502 : 201).json(conversion);
});

studio.post("/projects/:id/sources", upload.array("images", MAX_SOURCES), async (req, res) => {
  const p = await project(req, res);
  if (!p) return;
  const files = checkUploads(req, res);
  if (!files) return;
  try { await addSources(p.id, files); } catch (e) { return fail(res, e); }
  res.json(await projectPublic(p.id));
});

/** Generate: { requestKey, category, metal, gem, count, views, pair }. */
studio.post("/projects/:id/batches", async (req, res) => {
  const p = await project(req, res);
  if (!p) return;
  const s = geminiStatus();
  if (!s.ready) return res.status(503).json({ error: s.reason });
  const key = String(req.body?.requestKey ?? "");
  if (!/^[\w-]{8,64}$/.test(key)) return res.status(400).json({ error: "Missing request key." });
  const parsed = parseRequest(req.body, config.gemini.maxImages);
  if ("error" in parsed) return res.status(400).json({ error: parsed.error });
  try {
    const r = await createBatch(p.id, key, parsed.settings, parsed.views);
    res.status(r.created ? 201 : 200).json(await projectPublic(p.id));
  } catch (e) { fail(res, e); }
});

async function image(req: Request, res: Response) {
  const id = String(req.params.id);
  const { rows: [r] } = UUID.test(id)
    ? await pool.query<ImageRow & { project_id: string; settings: StudioSettings; name: string }>(
      `SELECT i.*, b.project_id, b.settings, p.name FROM studio_images i JOIN studio_batches b ON b.id = i.batch_id
       JOIN studio_projects p ON p.id = b.project_id WHERE i.id = $1`, [id])
    : { rows: [] };
  if (!r) res.status(404).json({ error: "Image not found." });
  return r;
}

/** Regenerate one view; the browser must send { confirm: true } after asking the user. */
studio.post("/images/:id/regenerate", async (req, res) => {
  if (req.body?.confirm !== true) return res.status(400).json({ error: "Confirm the regeneration first." });
  const s = geminiStatus();
  if (!s.ready) return res.status(503).json({ error: s.reason });
  try {
    const { projectId } = await regenerate(String(req.params.id));
    res.status(201).json(await projectPublic(projectId));
  } catch (e) { fail(res, e); }
});

/** Review of one edited image: { review: "approved" | "rejected" | "needs_review" } (or the older { accepted }). */
studio.patch("/images/:id", async (req, res) => {
  const r = await image(req, res);
  if (!r) return;
  if (r.status !== "ready") return res.status(409).json({ error: "Only finished images can be reviewed." });
  const asked = req.body?.review;
  const review = asked === "approved" || asked === "rejected" || asked === "needs_review" ? asked : req.body?.accepted === true ? "approved" : "needs_review";
  await pool.query("UPDATE studio_images SET review = $2, accepted = $3 WHERE id = $1", [r.id, review, review === "approved"]);
  res.json(await projectPublic(r.project_id));
});


const fmt = (req: Request) => (req.query.format === "jpg" ? "jpg" : "png");

async function exportBytes(file: string, mime: string, want: "png" | "jpg"): Promise<{ data: Buffer; ext: string }> {
  if (want === "jpg") return mime === "image/jpeg" ? { data: fs.readFileSync(file), ext: "jpg" } : { data: await toJpeg(file), ext: "jpg" };
  // PNG requested: send PNG as is; convert anything else to a real PNG.
  if (mime === "image/png") return { data: fs.readFileSync(file), ext: "png" };
  const sharp = (await import("sharp")).default;
  return { data: await sharp(file).png().toBuffer(), ext: "png" };
}

studio.get("/images/:id/download", async (req, res) => {
  const r = await image(req, res);
  if (!r) return;
  const file = r.file ? path.join(studioDir(r.project_id), r.file) : "";
  if (r.status !== "ready" || !fs.existsSync(file)) return res.status(404).json({ error: "This image has no file." });
  const { data, ext } = await exportBytes(file, r.mime!, fmt(req));
  res.attachment(imageFileName(r.name, r.settings, r.view, ext, r.attempt));
  res.type(ext === "jpg" ? "image/jpeg" : "image/png").send(data);
});

/** Current finished image of every view in a batch, plus manifest.json. */
studio.get("/batches/:id/zip", async (req, res) => {
  const id = String(req.params.id);
  const { rows: [b] } = UUID.test(id)
    ? await pool.query<{ id: string; project_id: string; settings: StudioSettings; model: string; provider: string; prompt_version: string; created_at: Date; name: string; views: string[] }>(
      "SELECT b.*, p.name FROM studio_batches b JOIN studio_projects p ON p.id = b.project_id WHERE b.id = $1", [id])
    : { rows: [] };
  if (!b) return res.status(404).json({ error: "Image set not found." });
  const { rows } = await pool.query<ImageRow>(
    `SELECT DISTINCT ON (view) * FROM studio_images WHERE batch_id = $1 AND status = 'ready' ${req.query.approved !== undefined ? "AND review = 'approved'" : ""} ORDER BY view, accepted DESC, attempt DESC`, [id]);
  if (!rows.length) return res.status(404).json({ error: req.query.approved !== undefined ? "No approved images yet. Approve the ones you want, then download." : "No finished images in this set yet." });
  const want = fmt(req);
  const entries: { name: string; data: Buffer }[] = [];
  const manifest = {
    product: b.name, generator: "AI studio images (not rendered from the 3D model)", provider: b.provider, model: b.model, promptVersion: b.prompt_version,
    appearance: { metal: METAL_LABEL[b.settings.metal as keyof typeof METAL_LABEL], gemstones: GEM_LABEL[b.settings.gem as keyof typeof GEM_LABEL], background: b.settings.background, category: b.settings.category, pair: b.settings.pair },
    setCreatedAt: b.created_at.toISOString(),
    note: "Views not shown in the source photos are AI estimates. Check details before publishing.",
    images: [] as unknown[],
  };
  const ordered = b.views.map((v) => rows.find((r) => r.view === v)).filter((r): r is ImageRow => !!r);
  for (const r of ordered) {
    const { data, ext } = await exportBytes(path.join(studioDir(b.project_id), r.file!), r.mime!, want);
    const name = imageFileName(b.name, b.settings, r.view, ext, r.attempt);
    entries.push({ name, data });
    manifest.images.push({ file: name, view: VIEW_LABEL[r.view], attempt: r.attempt, accepted: r.accepted, width: r.width, height: r.height, generatedAt: r.finished_at?.toISOString() ?? null });
  }
  entries.push({ name: "manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2)) });
  const base = imageFileName(b.name, b.settings, "main", "zip").replace(/_main\.zip$/, "_studio-images.zip");
  res.attachment(base).type("application/zip").send(zip(entries));
});

/** Every original (video frames as captured, photos as uploaded), untouched, as a ZIP. */
studio.get("/projects/:id/originals/zip", async (req, res) => {
  const p = await project(req, res);
  if (!p) return;
  const { rows } = await pool.query<{ file: string; label: string | null; video_time: number | null }>("SELECT file, label, video_time FROM studio_sources WHERE project_id = $1 ORDER BY position", [p.id]);
  const slug = (t: string) => t.normalize("NFKD").replace(/[^\w\s-]+/g, "").trim().replace(/[\s_]+/g, "-").toLowerCase();
  const base = slug(p.name) || "product";
  const entries = rows.filter((r) => fs.existsSync(path.join(studioDir(p.id), r.file)))
    .map((r, i) => ({ name: `${base}_original-${i + 1}${r.label ? `_${slug(r.label)}` : ""}${path.extname(r.file)}`, data: fs.readFileSync(path.join(studioDir(p.id), r.file)) }));
  if (!entries.length) return res.status(404).json({ error: "This project has no original images." });
  res.attachment(`${base}_originals.zip`).type("application/zip").send(zip(entries));
});

// ---- files: /files/studio/<project>/<file> ------------------------------------------------------------

export const studioFiles = Router();
const FILE = /^(source-[0-9a-f-]{36}\.(jpg|png|webp)|[0-9a-f-]{36}\.(png|jpg|webp))$/;

studioFiles.get("/:project/:name", (req, res) => {
  const pid = String(req.params.project);
  const name = String(req.params.name);
  const file = UUID.test(pid) && FILE.test(name) ? path.join(studioDir(pid), name) : "";
  if (!file || !fs.existsSync(file)) return res.status(404).json({ error: "File not found." });
  res.sendFile(file, { maxAge: "7d", immutable: true });
});
