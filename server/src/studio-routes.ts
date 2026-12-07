import fs from "node:fs";
import path from "node:path";
import { Router, type Request, type Response } from "express";
import multer from "multer";
import { gemini, IMAGE_MODELS, SIZE_PIXELS } from "./config-images.ts";
import { pool } from "./db.ts";
import { sniffImage } from "./fsutil.ts";
import {
  addSources, createBatch, createProject, geminiStatus, getProjectRow, imagesToday, listProjects, MAX_SOURCES, projectPublic, VIDEO_FRAMES,
  createEditBatch, estimate, regenerate, studioDir, StudioError, type ImageRow, publicReferences, referencesFor, type ReferenceChoice,
  assembleEdit, describeEdit, editSizes, cropSource, SUPPORTING_MAX, type EditOptions, estimatePerImage,
  analysisBlocker, gateStatus, assembleAnalysis, ASSUMED_TEXT_OUTPUT_TOKENS, createAnalysis, createAnalysisSet, planAnalysis, planGeneration, runEvidence, requestInspection, textEstimate,
  SUPPORTING_PICK_MAX, type AnalysisOptions, type SupportingChoice, assembleInspection, MODEL_IMAGE_LIMIT,
  planSingleCall, assembleSingleCall, createSingleCallBatch,
} from "./studio.ts";
import { INSPECTION_MAX_CROPS } from "./studio-crops.ts";
import { buildBody } from "./gemini.ts";
import { sourceQuality } from "./studio-quality.ts";
import { inventory as invConfig } from "./inventory-config.ts";
import { toJpeg, zip } from "./studio-files.ts";
import { detectLoop } from "./studio-loop.ts";
import { buildEditPrompt, DEFAULT_FRAMING, EDIT_SYSTEM, FRAMING_MODES, FRAMING_NAME, INSPECTION_SYSTEM, type Framing } from "./studio-prompts.ts";
import { ANALYSIS_PROMPT_VERSION, ANALYSIS_SYSTEM, CATEGORIES, cleanFacts, cleanLabel, EDIT_PROMPT_VERSION, INSPECTION_PROMPT_VERSION, imageFileName, METAL_LABEL, GEM_LABEL, parseRequest, VIEW_LABEL, type Category, type StudioSettings } from "./studio-prompts.ts";

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 40 * 1024 * 1024, files: MAX_SOURCES } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cleanName = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
const category = (v: unknown): Category => (CATEGORIES.includes(v as Category) ? (v as Category) : "other");

export const studio = Router();

// Historical reports remain readable, but old clients cannot start extra paid text calls or analysis-based runs.
studio.use((req, res, next) => {
  if (req.method === "POST" && /\/(analyses|analysis-preview|edits|request-preview|inspect|inspection-preview)\/?$/.test(req.path)) {
    res.status(410).json({ error: "Separate analysis and inspection are disabled. Select the original frames and Generate: one image request per view." });
    return;
  }
  next();
});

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
  const g = gemini;
  const est = estimate();
  res.json({ ready: st.ready, reason: st.reason, provider: "Gemini", model: g.model, modelLabel: IMAGE_MODELS[g.model]?.label ?? g.model, imageSize: g.imageSize, aspectRatio: g.aspectRatio,
    promptVersion: EDIT_PROMPT_VERSION, workflow: "single-generation-call", callsPerImage: 1,
    framingModes: FRAMING_MODES.map((id) => ({ id, name: FRAMING_NAME[id] })), defaultFraming: DEFAULT_FRAMING, inspectionMaxCrops: INSPECTION_MAX_CROPS,
    editSizes: editSizes(), supportingMax: SUPPORTING_MAX, supportingPickMax: SUPPORTING_PICK_MAX, priceBySize: Object.fromEntries(editSizes().map((z) => [z, estimate(0, z)])),
    maxReferences: invConfig.maxReferences, modelsAppUrl: invConfig.modelsAppUrl, maxOutputs: g.maxOutputs, maxImages: g.maxImages, maxSources: MAX_SOURCES, videoFrames: VIDEO_FRAMES,
    pricePerImageUsd: est.perImageUsd, priceIsListPrice: est.source === "list", price: est,
    remainingToday: Math.max(0, g.dailyLimit - (await imagesToday())), dailyLimit: g.dailyLimit });
});


studio.get("/projects", async (_req, res) => res.json(await listProjects()));

/** Image-only project from uploaded photos (multipart "images", plus name and category). */
studio.post("/projects", upload.array("images", MAX_SOURCES), async (req, res) => {
  const files = checkUploads(req, res);
  if (!files) return;
  try {
    const name = cleanName(req.body?.name) || "Untitled piece";
    let kind = category(req.body?.category);
    if (req.body?.category === "auto") {
      const words = name.toLowerCase().split(/[^a-z]+/);
      const matches = CATEGORIES.filter((k) => k !== "other" && words.some((w) => w.replace(/s$/, "") === k.replace(/s$/, "")));
      if (matches.length === 1) kind = matches[0];
      else if (matches.length === 0) {
        for (const file of files) {
          const loop = await detectLoop(file.buffer).catch(() => null);
          if (loop?.map?.rear && loop.map.frontScore >= 0.6 && loop.map.rearScore >= 0.65) { kind = "bracelet"; break; }
        }
      }
    }
    const id = await createProject({ name, category: kind, images: files });
    res.status(201).json(await projectPublic(id));
  } catch (e) { if ((e as Error).message.includes("could not be read")) return res.status(400).json({ error: (e as Error).message }); throw e; }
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

/** Link this project to an inventory product (or unlink with productId null): { productId, confirm, metal }.
 *  confirm = a person states the uploaded piece IS this product and the product's inventory files show it: the
 *  product's suggested file links become verified, with that statement recorded as human evidence. */
studio.put("/projects/:id/inventory", async (req, res) => {
  const p = await project(req, res);
  if (!p) return;
  const pid = req.body?.productId;
  if (pid === null) {
    await pool.query("UPDATE studio_projects SET inventory = NULL, updated_at = now() WHERE id = $1", [p.id]);
    return res.json(await projectPublic(p.id));
  }
  if (!UUID.test(String(pid))) return res.status(400).json({ error: "Choose an inventory product." });
  const { rows: [prod] } = await pool.query<{ id: string; product_code: string }>("SELECT id, product_code FROM inventory_products WHERE id = $1", [String(pid)]);
  if (!prod) return res.status(404).json({ error: "Inventory product not found." });
  const metal = ["white", "yellow", "rose", "two-tone"].includes(req.body?.metal) ? req.body.metal : null;
  const confirm = req.body?.confirm === true;
  if (confirm) {
    await pool.query(`UPDATE inventory_links SET status = 'verified', set_by = 'human', updated_at = now(),
        evidence = evidence || jsonb_build_array(jsonb_build_object('source', 'human', 'detail', $2::text, 'at', now()))
      WHERE product_id = $1 AND status = 'suggested' AND NOT evidence @> '[{"source":"model-naming-conflict"}]'`,
      [prod.id, `Confirmed while linking image project "${p.name}": the uploaded piece is this product`]);
  }
  const inv = { productId: prod.id, productCode: prod.product_code, confirmedAt: confirm ? new Date().toISOString() : null, metal };
  await pool.query("UPDATE studio_projects SET inventory = $2, updated_at = now() WHERE id = $1", [p.id, JSON.stringify(inv)]);
  res.json(await projectPublic(p.id));
});

/** The references an edit would use now (proposed set and all candidates), with the cost estimate. Local only. */
studio.get("/projects/:id/references", async (req, res) => {
  const p = await project(req, res);
  if (!p) return;
  const { proposeReferences } = await import("./inventory.ts");
  const r = await proposeReferences(p);
  const pub = (x: typeof r.refs) => publicReferences({ mode: r.mode, note: r.note, refs: x, max: r.max })!.refs;
  res.json({ mode: r.mode, note: r.note, max: r.max, proposed: pub(r.refs), candidates: pub(r.candidates), supportingMax: SUPPORTING_MAX,
    estimate: { originalOnly: estimate(0), proposed: estimate(r.refs.length) } });
});

const uuids = (v: unknown, max: number) => (Array.isArray(v) ? (v as unknown[]).map(String).filter((x) => UUID.test(x)).slice(0, max) : []);
const refChoice = (v: unknown): ReferenceChoice => (v === "none" ? "none" : Array.isArray(v) ? uuids(v, 10) : "auto");
const supChoice = (v: unknown): SupportingChoice => (v === "none" ? "none" : Array.isArray(v) ? uuids(v, 20) : "auto");
const analysisOptions = (b: any): AnalysisOptions => ({ sourceId: String(b?.sourceId ?? ""), supporting: supChoice(b?.supporting), references: refChoice(b?.references) });
const editOptions = (b: any): EditOptions => ({ analysisIds: uuids(b?.analysisIds, 10), override: b?.override === true, inspect: b?.inspect !== false, size: typeof b?.size === "string" ? b.size.toUpperCase() : undefined,
  framing: typeof b?.framing === "string" ? b.framing : undefined, retryOnMismatch: b?.retryOnMismatch === true });

/** Before paying: can the floor reflection of this bracelet be removed from the frame? */
async function reflectionWarning(file: string, category: string): Promise<string[]> {
  if (category !== "bracelet") return [];
  const { map, reason } = await detectLoop(await fs.promises.readFile(file)).catch(() => ({ map: null, reason: null }));
  if (map?.rear || (!map && !/mirror/.test(reason ?? ""))) return [];
  return [map ? "The floor reflection beneath this bracelet can be removed before sending, but not inside the loop. Another frame may give a safer result."
    : "The floor reflection of this bracelet cannot be removed before sending, so it may be drawn as jewelry. Choose a frame with the clasp at the back and the whole front row visible."];
}

/** Source hints for one target: local measurements and a resolution note. Never blocking. */
async function sourceWarnings(projectId: string, t: { file: string; width: number | null; height: number | null }, size: string, category: string) {
  const q = await sourceQuality(path.join(studioDir(projectId), t.file));
  const longSide = Math.max(t.width ?? 0, t.height ?? 0);
  const want = SIZE_PIXELS[size] ?? 0;
  return [
    ...(await reflectionWarning(path.join(studioDir(projectId), t.file), category)),
    ...(q?.warnings ?? []),
    ...(longSide && want > longSide * 1.2 ? [`The original is ${t.width} × ${t.height}; ${size} asks for about ${want} px. Extra pixels are made by the model and are not recovered source information.`] : []),
  ];
}

/** Stage A preview: the exact analysis request (same code that sends), with no image data. Nothing is sent. */
studio.post("/projects/:id/analysis-preview", async (req, res) => {
  const p = await project(req, res);
  if (!p) return;
  try {
    const plan = await planAnalysis(p, analysisOptions(req.body));
    const a = await assembleAnalysis(p.id, plan);
    res.json({
      sourceId: plan.target.id, label: plan.target.label, model: a.call.model, promptVersion: ANALYSIS_PROMPT_VERSION, systemInstruction: { sentAs: "systemInstruction", version: ANALYSIS_PROMPT_VERSION, chars: ANALYSIS_SYSTEM.length },
      generationConfig: buildBody(a.call.prompt, [], "", null, a.call.system, true).generationConfig, prompt: a.call.prompt, parts: a.parts, references: publicReferences(plan.referenceSet),
      estimate: a.estimate, sourceWarnings: await sourceWarnings(p.id, plan.target, gemini.imageSize, p.category), paidRequests: 1, retries: 0,
    });
  } catch (e) { fail(res, e); }
});

const runOptions = (b: any) => ({
  sourceIds: uuids(b?.sourceIds, 20), references: refChoice(b?.references),
  thenGenerate: { size: typeof b?.size === "string" ? b.size.toUpperCase() : gemini.imageSize, framing: (typeof b?.framing === "string" ? b.framing : DEFAULT_FRAMING) as Framing, inspect: b?.inspect !== false, override: b?.override === true, retryOnMismatch: b?.retryOnMismatch === true },
});

// Old inspect/retry/override flags are intentionally ignored; they cannot create extra paid calls.
const singleOptions = (b: any) => ({ sourceIds: uuids(b?.sourceIds, 20), references: refChoice(b?.references),
  size: typeof b?.size === "string" ? b.size.toUpperCase() : gemini.imageSize,
  framing: typeof b?.framing === "string" ? b.framing : DEFAULT_FRAMING });

/** Exact single-call generation preview. Local preparation only; no provider request. */
studio.post("/projects/:id/run-preview", async (req, res) => {
  const p = await project(req, res);
  if (!p) return;
  try {
    const plan = await planSingleCall(p.id, singleOptions(req.body));
    const views = [];
    for (const [i, target] of plan.targets.entries()) {
      const request = await assembleSingleCall(p.id, { ...plan.settings, model: gemini.model, target, label: plan.settings.labels[i],
        supporting: plan.supporting[i], referenceSet: plan.referenceSet, framing: plan.settings.framing! });
      const described = describeEdit(request);
      views.push({ sourceId: target.id, label: target.label, parts: request.parts, prompt: request.call.prompt,
        systemInstruction: described.systemInstruction, references: publicReferences(plan.referenceSet),
        sourceWarnings: await sourceWarnings(p.id, target, plan.settings.size, p.category),
        calls: [{ step: "Generate", kind: "image", estimateUsd: described.estimate.perImageUsd }], possibleRetry: [] });
    }
    const total = views.flatMap((v) => v.calls).reduce((n, c) => n + (c.estimateUsd ?? 0), 0);
    res.json({
      views, size: plan.settings.size, framing: plan.settings.framing, inspect: false, retryOnMismatch: false, model: gemini.model,
      possibleRetryUsd: 0, versions: { generation: EDIT_PROMPT_VERSION },
      generationConfig: buildBody("", [], plan.settings.size, gemini.aspectRatio, EDIT_SYSTEM).generationConfig,
      totalEstimateUsd: total ? Math.round(total * 10_000) / 10_000 : null, paidRequests: views.length, retries: 0,
      estimateNote: "Image output and estimated inputs only. Variable generation thinking/text, taxes and exchange-rate fees are extra; this is not a fixed-price quote.",
    });
  } catch (e) { fail(res, e); }
});

/** One "Generate": one image request per selected original. Extra paid-action flags cannot add calls. */
studio.post("/projects/:id/runs", async (req, res) => {
  const p = await project(req, res);
  if (!p) return;
  const st = geminiStatus();
  if (!st.ready) return res.status(503).json({ error: st.reason });
  const key = String(req.body?.requestKey ?? "");
  if (!/^[\w-]{8,64}$/.test(key)) return res.status(400).json({ error: "Missing request key." });
  try {
    const r = await createSingleCallBatch(p.id, key, singleOptions(req.body));
    res.status(r.created ? 201 : 200).json(await projectPublic(p.id));
  } catch (e) { fail(res, e); }
});

/** Stage A: { requestKey, sourceIds: [ids] } analyses each selected view with the other selected views as evidence
 *  (one text request per view); or { requestKey, sourceId, supporting, references } for one view. */
studio.post("/projects/:id/analyses", async (req, res) => {
  const p = await project(req, res);
  if (!p) return;
  const st = geminiStatus();
  if (!st.ready) return res.status(503).json({ error: st.reason });
  const key = String(req.body?.requestKey ?? "");
  if (!/^[\w-]{8,64}$/.test(key)) return res.status(400).json({ error: "Missing request key." });
  try {
    const r = Array.isArray(req.body?.sourceIds)
      ? await createAnalysisSet(p.id, key, { sourceIds: uuids(req.body.sourceIds, 20), references: refChoice(req.body?.references) })
      : await createAnalysis(p.id, key, analysisOptions(req.body));
    res.status(r.created ? 201 : 200).json(await projectPublic(p.id));
  } catch (e) { fail(res, e); }
});

/** Generate from analyses: { requestKey, analysisIds, override, inspect, size }. One image request per analysis,
 *  then (if inspect) one text inspection per returned image. Nothing else, no retries. */
studio.post("/projects/:id/edits", async (req, res) => {
  const p = await project(req, res);
  if (!p) return;
  const st = geminiStatus();
  if (!st.ready) return res.status(503).json({ error: st.reason });
  const key = String(req.body?.requestKey ?? "");
  if (!/^[\w-]{8,64}$/.test(key)) return res.status(400).json({ error: "Missing request key." });
  try {
    const r = await createEditBatch(p.id, key, editOptions(req.body));
    res.status(r.created ? 201 : 200).json(await projectPublic(p.id));
  } catch (e) { fail(res, e); }
});

/** The complete call sequence "Generate" would start, built by the same code that sends: per analysis the image
 *  request (images with roles and labels, v6 instruction, prompt with the saved analysis, generationConfig) and, if
 *  chosen, the inspection call, each with its estimate. Local only: nothing is sent and no image data is returned. */
studio.post("/projects/:id/request-preview", async (req, res) => {
  const p = await project(req, res);
  if (!p) return;
  try {
    const o = editOptions(req.body);
    const plan = await planGeneration(p.id, { ...o, override: true }); // describe blocked ones too; sending still checks
    const requests = [];
    for (const [i, a] of plan.analyses.entries()) {
      const t = plan.targets[i];
      const supporting = a.supporting_ids.map((id) => plan.all.find((s) => s.id === id)).filter((s): s is NonNullable<typeof s> => !!s);
      const r = await assembleEdit(p.id, { model: gemini.model, size: plan.settings.size, aspect: plan.settings.aspect, target: t, label: plan.settings.labels[i], supporting, referenceSet: a.reference_set, analysis: a, override: gateStatus(a) !== "READY", framing: plan.settings.framing!, category: plan.settings.category });
      const blocker = analysisBlocker(a);
      // Inspection: the originals (no inventory references), the result and up to INSPECTION_MAX_CROPS native crops.
      const insImages = r.parts.filter((x) => x.role !== "inventory").length + 1;
      const inspection = o.inspect ? textEstimate(insImages + Math.max(0, Math.min(INSPECTION_MAX_CROPS, MODEL_IMAGE_LIMIT - insImages)), 7000, "inspection") : null;
      requests.push({ analysisId: a.id, sourceId: t.id, label: plan.settings.labels[i], analysisStatus: gateStatus(a), blocker, experimental: !!blocker, ...describeEdit(r), sourceWarnings: await sourceWarnings(p.id, t, plan.settings.size, plan.settings.category),
        calls: [{ step: "Generate", kind: "image", estimateUsd: estimatePerImage(r.parts.length - 1, plan.settings.size, r.call.prompt.length) }, ...(inspection ? [{ step: "Inspect", kind: "text", estimateUsd: inspection.usd }] : [])] });
    }
    const total = requests.flatMap((r) => r.calls).reduce((n, c) => n + (c.estimateUsd ?? 0), 0);
    res.json({ requests, inspect: o.inspect, size: plan.settings.size, canSend: requests.every((r) => !r.blocker) || o.override, totalEstimateUsd: total ? Math.round(total * 10_000) / 10_000 : null,
      assumedTextOutputTokens: ASSUMED_TEXT_OUTPUT_TOKENS });
  } catch (e) { fail(res, e); }
});

/** The exact Stage C request for one result, built by the same code that sends: originals, the whole result and its
 *  native-pixel crops (coordinates, sizes, labels), prompt and estimate. Local only: nothing is sent, no image data. */
studio.post("/images/:id/inspection-preview", async (req, res) => {
  const r = await image(req, res);
  if (!r) return;
  if (r.status !== "ready" || !r.file) return res.status(409).json({ error: "Only a returned image can be inspected." });
  if (!r.input?.parts) return res.status(409).json({ error: "This older image has no record of its original evidence, so it cannot be inspected." });
  try {
    const a = await assembleInspection(r.project_id, r);
    res.json({ model: a.call.model, systemInstruction: { sentAs: "systemInstruction", version: INSPECTION_PROMPT_VERSION, chars: INSPECTION_SYSTEM.length },
      generationConfig: buildBody(a.call.prompt, [], "", null, a.call.system, true).generationConfig, prompt: a.call.prompt, parts: a.parts, cropsNote: a.cropsNote,
      estimate: a.estimate, paidRequests: 1, retries: 0 });
  } catch (e) { fail(res, e); }
});

/** Stage C on demand: { confirm: true }. One text request; never changes the review status. */
studio.post("/images/:id/inspect", async (req, res) => {
  const id = String(req.params.id);
  if (!UUID.test(id)) return res.status(404).json({ error: "Image not found." });
  if (req.body?.confirm !== true) return res.status(400).json({ error: "Confirm the inspection request first." });
  try {
    const r = await requestInspection(id);
    res.json(await projectPublic(r.projectId));
  } catch (e) { fail(res, e); }
});

/** A hand-made crop of one original, saved as a NEW original next to it (lossless). The original stays unchanged.
 *  { left, top, width, height } in the original's pixels. Never automatic. */
studio.post("/sources/:id/crop", async (req, res) => {
  const id = String(req.params.id);
  if (!UUID.test(id)) return res.status(404).json({ error: "Image not found." });
  try {
    const projectId = await cropSource(id, { left: Number(req.body?.left), top: Number(req.body?.top), width: Number(req.body?.width), height: Number(req.body?.height) });
    res.status(201).json(await projectPublic(projectId));
  } catch (e) { fail(res, e); }
});

/** Local measurements of one original (soft focus, product size in frame). Non-blocking hints only. */
studio.get("/sources/:id/quality", async (req, res) => {
  const id = String(req.params.id);
  const { rows: [src] } = UUID.test(id) ? await pool.query<{ project_id: string; file: string }>("SELECT project_id, file FROM studio_sources WHERE id = $1", [id]) : { rows: [] };
  if (!src) return res.status(404).json({ error: "Image not found." });
  res.json(await sourceQuality(path.join(studioDir(src.project_id), src.file)));
});

/** Rename a view or change an original's label: { label }. */
studio.patch("/sources/:id", async (req, res) => {
  const id = String(req.params.id);
  const { rows: [src] } = UUID.test(id) ? await pool.query<{ project_id: string }>("SELECT project_id FROM studio_sources WHERE id = $1", [id]) : { rows: [] };
  if (!src) return res.status(404).json({ error: "Image not found." });
  await pool.query("UPDATE studio_sources SET label = $2 WHERE id = $1", [id, cleanLabel(req.body?.label) || null]);
  res.json(await projectPublic(src.project_id));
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
  const parsed = parseRequest(req.body, gemini.maxImages);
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
    note: "AI-edited images. Nothing here was verified automatically: check reflections, stones and construction against the originals before publishing.",
    images: [] as unknown[],
  };
  const ordered = b.views.map((v) => rows.find((r) => r.view === v)).filter((r): r is ImageRow => !!r);
  for (const r of ordered) {
    const { data, ext } = await exportBytes(path.join(studioDir(b.project_id), r.file!), r.mime!, want);
    const name = imageFileName(b.name, b.settings, r.view, ext, r.attempt);
    entries.push({ name, data });
    manifest.images.push({ file: name, view: VIEW_LABEL[r.view], attempt: r.attempt, accepted: r.accepted, review: r.review, width: r.width, height: r.height,
      model: r.model, modelVersion: r.model_version, promptVersion: r.prompt_version, sourceId: r.source_id, generatedAt: r.finished_at?.toISOString() ?? null,
      requested: r.requested, usage: r.usage, references: publicReferences(r.reference_set) });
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
