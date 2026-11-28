import fs from "node:fs";
import path from "node:path";
import { Router, type Request, type Response } from "express";
import multer from "multer";
import { isAdmin, login, logout, requireAdmin } from "./auth.ts";
import { deleteConversion, filesDir, sniffImage, startConversion, storedInputs, toPublic, usedToday } from "./conversions.ts";
import { getConversion, pool, settings, type ConversionRow } from "./db.ts";
import { estimateCredits, getBalance, MeshyError, supportsHighDetail, type ConversionOptions } from "./meshy.ts";

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 4 } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const api = Router();

// ---- public: converter ---------------------------------------------------------------------------

api.get("/config", async (_req, res) => {
  const aiModel = settings.aiModel();
  const limit = settings.dailyLimit();
  res.json({
    ready: Boolean(settings.meshyKey()),
    highDetail: supportsHighDetail(aiModel),
    remainingToday: Math.max(0, limit - (await usedToday())),
    dailyLimit: limit,
    credits: { standard: estimateCredits({ detail: "standard", aiModel }), high: estimateCredits({ detail: "high", aiModel }) },
  });
});

/** Answers with an error and returns false when no new model may be started right now. */
async function canCreate(res: Response): Promise<boolean> {
  if (!settings.meshyKey()) {
    res.status(503).json({ error: "The converter is not set up yet: the API key is missing on the server." });
    return false;
  }
  if ((await usedToday()) >= settings.dailyLimit()) {
    res.status(429).json({ error: `Today's limit of ${settings.dailyLimit()} models is reached. Try again tomorrow, or ask the admin to raise it.` });
    return false;
  }
  return true;
}

api.post("/conversions", upload.array("images", 4), async (req: Request, res: Response) => {
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  if (files.length < 1) return res.status(400).json({ error: "Add at least one photo." });
  for (const f of files) {
    const type = sniffImage(f.buffer);
    if (!type) return res.status(400).json({ error: `“${f.originalname}” is not a JPG, PNG or WebP image.` });
    f.mimetype = type;
  }
  if (!(await canCreate(res))) return;
  const detail = req.body?.detail === "high" ? "high" : "standard";
  const options: ConversionOptions = { detail, aiModel: settings.aiModel() };
  const conversion = await startConversion(files, options);
  res.status(conversion.status === "failed" || conversion.status === "unknown" ? 502 : 201).json(conversion);
});

api.get("/conversions/:id", async (req, res) => {
  const id = String(req.params.id);
  const r = UUID.test(id) ? await getConversion(id) : undefined;
  if (!r) return res.status(404).json({ error: "This model was not found. It may have been deleted." });
  res.json(toPublic(r));
});

// ---- Gallery actions (the ⋯ menu on each model) ----------------------------------------------------

const BUILDING = ["submitting", "queued", "generating"];

async function findModel(req: Request, res: Response): Promise<ConversionRow | undefined> {
  const id = String(req.params.id);
  const r = UUID.test(id) ? await getConversion(id) : undefined;
  if (!r) res.status(404).json({ error: "This model was not found. It may have been deleted." });
  return r;
}

/** Rename: { name } */
api.patch("/conversions/:id", async (req, res) => {
  const r = await findModel(req, res);
  if (!r) return;
  const name = String(req.body?.name ?? "").replace(/\s+/g, " ").trim();
  if (!name || name.length > 80) return res.status(400).json({ error: "Use a name of 1 to 80 characters." });
  await pool.query("UPDATE conversions SET name = $2, updated_at = now() WHERE id = $1", [r.id, name]);
  res.json(toPublic((await getConversion(r.id))!));
});

/** Delete the model and its files. A model still being built is kept: its credits are already spent. */
api.delete("/conversions/:id", async (req, res) => {
  const r = await findModel(req, res);
  if (!r) return;
  if (BUILDING.includes(r.status)) return res.status(409).json({ error: "This model is still being built. Delete it once it is ready." });
  await deleteConversion(r.id);
  res.json({ ok: true });
});

/** Rebuild: a new model from the same stored photos, { detail: "standard" | "high" }. The original stays. */
api.post("/conversions/:id/rebuild", async (req, res) => {
  const r = await findModel(req, res);
  if (!r) return;
  const images = storedInputs(r);
  if (!images) return res.status(410).json({ error: "The original photos of this model are no longer stored, so it cannot be rebuilt." });
  if (!(await canCreate(res))) return;
  const detail = req.body?.detail === "high" ? "high" : "standard";
  const conversion = await startConversion(images, { detail, aiModel: settings.aiModel() }, r.name);
  res.status(conversion.status === "failed" || conversion.status === "unknown" ? 502 : 201).json(conversion);
});

/** Every model for the Gallery page, newest first (failed ones are left out). */
api.get("/gallery", async (_req, res) => {
  const { rows } = await pool.query<ConversionRow>(
    "SELECT * FROM conversions WHERE status NOT IN ('failed','unknown','submitting') ORDER BY created_at DESC LIMIT 500");
  res.json(rows.map(toPublic));
});

// ---- admin ------------------------------------------------------------------------------------

api.post("/admin/login", login);
api.post("/admin/logout", logout);
api.get("/admin/me", (req, res) => (isAdmin(req) ? res.json({ ok: true }) : res.status(401).json({ error: "Not signed in." })));

api.get("/admin/overview", requireAdmin, async (_req, res) => {
  const key = settings.meshyKey();
  let balance: { balance: number; monthly_credits?: number; permanent_credits?: number } | null = null;
  let balanceError: string | null = null;
  if (key) {
    try { balance = await getBalance(key); } catch (e) { balanceError = e instanceof MeshyError ? e.message : "Could not read the credit balance."; }
  } else balanceError = "Add the API key to server/.env, then restart the server.";
  const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  const { rows: [stats] } = await pool.query<Record<string, number>>(`SELECT count(*)::int AS total,
      count(*) FILTER (WHERE status = 'ready')::int AS ready,
      count(*) FILTER (WHERE status IN ('failed','unknown'))::int AS failed,
      count(*) FILTER (WHERE status IN ('submitting','queued','generating','saving'))::int AS active,
      coalesce(sum(credits) FILTER (WHERE created_at >= $1), 0)::int AS credits_month
    FROM conversions`, [monthStart]);
  res.json({
    balance, balanceError,
    stats: { total: stats.total ?? 0, ready: stats.ready ?? 0, failed: stats.failed ?? 0, active: stats.active ?? 0, creditsThisMonth: stats.credits_month ?? 0, today: await usedToday() },
    settings: { dailyLimit: settings.dailyLimit() },
  });
});

api.get("/admin/conversions", requireAdmin, async (_req, res) => {
  const { rows } = await pool.query<ConversionRow>("SELECT * FROM conversions ORDER BY created_at DESC LIMIT 500");
  res.json(rows.map(toPublic));
});

api.delete("/admin/conversions/:id", requireAdmin, async (req, res) => {
  const id = String(req.params.id);
  if (!UUID.test(id) || !(await deleteConversion(id))) return res.status(404).json({ error: "Not found." });
  res.json({ ok: true });
});

// ---- stored files (photos, models, thumbnails) ---------------------------------------------------

export const files = Router();
const FILE = /^(input-[1-4]\.(jpg|png|webp)|model\.(glb|3dm)|thumbnail\.png)$/;

files.get("/:id/:name", async (req, res) => {
  const id = String(req.params.id);
  const name = String(req.params.name);
  const r = UUID.test(id) && FILE.test(name) ? await getConversion(id) : undefined;
  const file = r ? path.join(filesDir(id), name) : "";
  if (!r || !fs.existsSync(file)) return res.status(404).json({ error: "File not found." });
  if (req.query.download !== undefined) {
    const base = r.name.replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").toLowerCase() || "model";
    return res.download(file, `${base}${path.extname(name)}`);
  }
  res.sendFile(file, { maxAge: "1d" });
});
