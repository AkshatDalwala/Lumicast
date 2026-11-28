// AI studio images: projects (photo sets), batches (one "Generate" click) and images (one row per view attempt).
// Generation runs in a small background runner backed by the database, so it survives refreshes and restarts.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { config, LIST_PRICE_USD, SIZE_PIXELS } from "./config.ts";
import { pool } from "./db.ts";
import { generateImage, type GeminiOutcome, type RefImage } from "./gemini.ts";
import { checkImage, findMirrorLine, writeAtomic } from "./studio-files.ts";
import { buildEditPrompt, buildPrompt, cleanLabel, EDIT_PROMPT_VERSION, EDIT_SYSTEM, isShot, PROMPT_VERSION, VIEW_LABEL, type Category, type StudioSettings, type View } from "./studio-prompts.ts";

export const MAX_SOURCES = 8;
/** Still frames taken from one video (picked in the browser, spread over the clip so they show different sides). */
export const VIDEO_FRAMES = 3;
const ACTIVE = ["waiting", "generating", "saving"];
export const studioDir = (projectId: string) => path.join(config.dataDir, "studio", projectId);

/** Swappable for tests (mocked Gemini). */
export const runtime = {
  generate: (c: Parameters<typeof generateImage>[0]): Promise<GeminiOutcome> => generateImage(c) };

export function geminiStatus(): { ready: boolean; reason: string | null } {
  const g = config.gemini;
  if (g.problems.length) return { ready: false, reason: `White-background images are switched off: ${g.problems.join(" ")} Then restart the server.` };
  if (!g.apiKey && !g.model) return { ready: false, reason: "Studio images are not configured yet: add GEMINI_API_KEY and GEMINI_IMAGE_MODEL to server/.env, then restart the server." };
  if (!g.apiKey) return { ready: false, reason: "White-background images need a Gemini key: add GEMINI_API_KEY to server/.env and restart the server. Choosing and saving frames works without it." };
  if (!g.model) return { ready: false, reason: "Studio images are not configured yet: GEMINI_IMAGE_MODEL is missing in server/.env." };
  return { ready: true, reason: null };
}

export async function imagesToday(): Promise<number> {
  const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM studio_images WHERE created_at > now() - interval '24 hours'");
  return rows[0].n;
}

// ---- rows -------------------------------------------------------------------------------------------

interface ProjectRow { id: string; name: string; category: Category; conversion_id: string | null; primary_source: string | null; facts: string | null; created_at: Date; updated_at: Date }
interface SourceRow { id: string; project_id: string; position: number; file: string; mime: string; width: number | null; height: number | null; origin: string; video_time: number | null; label: string | null; created_at: Date }
interface BatchRow { id: string; project_id: string; request_key: string; settings: StudioSettings; views: View[]; source_ids: string[]; provider: string; model: string; prompt_version: string; created_at: Date }
export interface ImageRow {
  id: string; batch_id: string; view: View; attempt: number; status: string; error: string | null; note: string | null;
  file: string | null; mime: string | null; width: number | null; height: number | null; bytes: number | null;
  background: { white: boolean; mean: number } | null; usage: unknown; accepted: boolean; model: string; prompt_version: string;
  source_id: string | null; requested: { size: string; aspect: string } | null; response_id: string | null; est_cost_usd: string | null;
  review: "needs_review" | "approved" | "rejected";
  created_at: Date; started_at: Date | null; finished_at: Date | null;
}

export interface SourceImage { buffer: Buffer; mimetype: string; /** true for a still frame taken from a video */ fromVideo?: boolean; /** seconds into the video */ videoTime?: number | null; /** the user's name for this view */ label?: string | null }

async function saveSource(projectId: string, position: number, img: SourceImage, from: "upload" | "conversion"): Promise<string> {
  const origin = img.fromVideo ? "video" : from;
  const meta = await sharp(img.buffer).metadata().catch(() => null);
  if (!meta?.width) throw new Error("A photo could not be read as an image.");
  const id = crypto.randomUUID();
  const ext = img.mimetype === "image/png" ? "png" : img.mimetype === "image/webp" ? "webp" : "jpg";
  const file = `source-${id}.${ext}`;
  const dir = studioDir(projectId);
  fs.mkdirSync(dir, { recursive: true });
  writeAtomic(path.join(dir, file), img.buffer);
  await pool.query("INSERT INTO studio_sources (id, project_id, position, file, mime, width, height, origin, video_time, label) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
    [id, projectId, position, file, img.mimetype, meta.width, meta.height ?? null, origin, origin === "video" && Number.isFinite(img.videoTime) ? img.videoTime : null, cleanLabel(img.label) || null]);
  return id;
}

export async function createProject(o: { name: string; category: Category; images: SourceImage[]; conversionId?: string | null; origin: "upload" | "conversion" }): Promise<string> {
  const id = crypto.randomUUID();
  await pool.query("INSERT INTO studio_projects (id, name, category, conversion_id) VALUES ($1,$2,$3,$4)", [id, o.name, o.category, o.conversionId ?? null]);
  try {
    let first: string | null = null;
    for (const [i, img] of o.images.entries()) {
      const sid = await saveSource(id, i, img, o.origin);
      first ??= sid;
    }
    await pool.query("UPDATE studio_projects SET primary_source = $2 WHERE id = $1", [id, first]);
  } catch (e) {
    await pool.query("DELETE FROM studio_projects WHERE id = $1", [id]);
    fs.rmSync(studioDir(id), { recursive: true, force: true });
    throw e;
  }
  return id;
}

export async function addSources(projectId: string, images: SourceImage[]): Promise<void> {
  const { rows } = await pool.query<{ n: number; p: number }>("SELECT count(*)::int AS n, coalesce(max(position), -1)::int AS p FROM studio_sources WHERE project_id = $1", [projectId]);
  if (rows[0].n + images.length > MAX_SOURCES) throw new RangeError(`A project holds at most ${MAX_SOURCES} photos.`);
  for (const [i, img] of images.entries()) await saveSource(projectId, rows[0].p + 1 + i, img, "upload");
}

export async function getProjectRow(id: string): Promise<ProjectRow | undefined> {
  return (await pool.query<ProjectRow>("SELECT * FROM studio_projects WHERE id = $1", [id])).rows[0];
}

const fileUrl = (projectId: string, file: string) => `/files/studio/${projectId}/${file}`;

function stage(r: ImageRow): string {
  switch (r.status) {
    case "waiting": return "Waiting";
    case "generating": return `Generating ${VIEW_LABEL[r.view].toLowerCase()} view`;
    case "saving": return "Saving image";
    case "ready": return "Completed";
    case "rejected": return "Declined by Gemini";
    case "unknown": return "Outcome unknown";
    default: return "Failed";
  }
}

export function imagePublic(projectId: string, r: ImageRow) {
  return {
    id: r.id, view: r.view, viewLabel: VIEW_LABEL[r.view], attempt: r.attempt, status: r.status, stage: stage(r),
    error: r.error, note: r.note, accepted: r.accepted, review: r.review, sourceId: r.source_id,
    requested: r.requested, sizeMismatch: sizeMismatch(r), estCostUsd: r.est_cost_usd === null ? null : Number(r.est_cost_usd),
    url: r.status === "ready" && r.file ? fileUrl(projectId, r.file) : null,
    width: r.width, height: r.height, mime: r.mime, bytes: r.bytes,
    background: r.background, model: r.model, createdAt: r.created_at.getTime(), finishedAt: r.finished_at?.getTime() ?? null,
  };
}

/** Says so when the image Gemini returned is smaller than the size that was asked for. Nothing is resized. */
function sizeMismatch(r: ImageRow): string | null {
  const want = r.requested ? SIZE_PIXELS[r.requested.size] : undefined;
  if (r.status !== "ready" || !want || !r.width || !r.height) return null;
  const got = Math.max(r.width, r.height);
  return got < want * 0.9 ? `Requested ${r.requested!.size} (about ${want} px on the long side), but Gemini returned ${r.width} × ${r.height}.` : null;
}

/** Estimated cost of one output image: your own price if set, otherwise Google's list price for the size. */
export const estimatePerImage = (): number | null => config.gemini.pricePerImageUsd ?? LIST_PRICE_USD[config.gemini.imageSize] ?? null;

function batchStatus(latest: ImageRow[]): string {
  if (latest.some((i) => ACTIVE.includes(i.status))) return "running";
  const ready = latest.filter((i) => i.status === "ready").length;
  if (ready === latest.length) return "completed";
  if (ready > 0) return "partial";
  return latest.some((i) => i.status === "unknown") ? "unknown" : "failed";
}

export async function projectPublic(id: string) {
  const p = await getProjectRow(id);
  if (!p) return undefined;
  const [{ rows: sources }, { rows: batches }, { rows: images }] = await Promise.all([
    pool.query<SourceRow>("SELECT * FROM studio_sources WHERE project_id = $1 ORDER BY position", [id]),
    pool.query<BatchRow>("SELECT * FROM studio_batches WHERE project_id = $1 ORDER BY created_at DESC LIMIT 30", [id]),
    pool.query<ImageRow>("SELECT i.* FROM studio_images i JOIN studio_batches b ON b.id = i.batch_id WHERE b.project_id = $1 ORDER BY i.attempt", [id]),
  ]);
  return {
    id: p.id, name: p.name, category: p.category, conversionId: p.conversion_id, primarySourceId: p.primary_source, facts: p.facts ?? "",
    createdAt: p.created_at.getTime(),
    sources: sources.map((s) => ({ id: s.id, url: fileUrl(id, s.file), width: s.width, height: s.height, origin: s.origin, videoTime: s.video_time, label: s.label, mime: s.mime })),
    active: images.some((i) => ACTIVE.includes(i.status)),
    batches: batches.map((b) => {
      const own = images.filter((i) => i.batch_id === b.id);
      const views = b.views.map((v) => {
        const attempts = own.filter((i) => i.view === v);
        const viewLabel = (isShot(v) && (b.settings as { labels?: string[] }).labels?.[Number(v.slice(4)) - 1]) || VIEW_LABEL[v];
        return { view: v, viewLabel, sourceId: isShot(v) ? b.source_ids[Number(v.slice(4)) - 1] ?? null : null, current: imagePublic(id, attempts[attempts.length - 1]), earlier: attempts.slice(0, -1).reverse().map((i) => imagePublic(id, i)) };
      });
      return {
        id: b.id, createdAt: b.created_at.getTime(), settings: b.settings, model: b.model, promptVersion: b.prompt_version,
        status: batchStatus(views.map((v) => own.find((i) => i.id === v.current.id)!)), views,
      };
    }),
  };
}

export async function listProjects() {
  const { rows } = await pool.query<ProjectRow & { thumb: string | null; images: number }>(`
    SELECT p.*, coalesce(
        (SELECT i.file FROM studio_images i JOIN studio_batches b ON b.id = i.batch_id
          WHERE b.project_id = p.id AND i.status = 'ready' ORDER BY i.accepted DESC, i.finished_at DESC LIMIT 1),
        (SELECT file FROM studio_sources s WHERE s.id = p.primary_source)) AS thumb,
      (SELECT count(*)::int FROM studio_images i JOIN studio_batches b ON b.id = i.batch_id WHERE b.project_id = p.id AND i.status = 'ready') AS images
    FROM studio_projects p ORDER BY p.updated_at DESC LIMIT 100`);
  return rows.map((p) => ({ id: p.id, name: p.name, category: p.category, conversionId: p.conversion_id, createdAt: p.created_at.getTime(), thumbnail: p.thumb ? fileUrl(p.id, p.thumb) : null, images: p.images }));
}

// ---- starting work ----------------------------------------------------------------------------------

export class StudioError extends Error {
  readonly status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

/** One "Generate" click. A repeated request_key returns the earlier batch instead of a new one. */
export async function createBatch(projectId: string, requestKey: string, settings: StudioSettings, views: View[], sourceIds?: string[]): Promise<{ batchId: string; created: boolean }> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT id FROM studio_projects WHERE id = $1 FOR UPDATE", [projectId]); // one batch at a time per project
    const dup = await c.query<{ id: string; project_id: string }>("SELECT id, project_id FROM studio_batches WHERE request_key = $1", [requestKey]);
    if (dup.rows[0]) {
      await c.query("ROLLBACK");
      if (dup.rows[0].project_id !== projectId) throw new StudioError("This request was already used.", 409);
      return { batchId: dup.rows[0].id, created: false };
    }
    const running = await c.query("SELECT 1 FROM studio_images i JOIN studio_batches b ON b.id = i.batch_id WHERE b.project_id = $1 AND i.status = ANY($2) LIMIT 1", [projectId, ACTIVE]);
    if (running.rowCount) throw new StudioError("Images for this project are still being generated. Wait for them to finish.", 409);
    const used = (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM studio_images WHERE created_at > now() - interval '24 hours'")).rows[0].n;
    if (used + views.length > config.gemini.dailyLimit) throw new StudioError(`The daily limit of ${config.gemini.dailyLimit} studio images would be passed (${used} used). Try again later.`, 429);
    const p = (await c.query<ProjectRow>("SELECT * FROM studio_projects WHERE id = $1", [projectId])).rows[0];
    const src = (await c.query<SourceRow>("SELECT * FROM studio_sources WHERE project_id = $1 ORDER BY position", [projectId])).rows;
    if (!src.length) throw new StudioError("Add at least one photo first.", 400);
    const ordered = sourceIds ?? [...src.filter((s) => s.id === p.primary_source), ...src.filter((s) => s.id !== p.primary_source)].map((s) => s.id);
    const batchId = crypto.randomUUID();
    await c.query(`INSERT INTO studio_batches (id, project_id, request_key, settings, views, source_ids, provider, model, prompt_version)
      VALUES ($1,$2,$3,$4,$5,$6,'gemini',$7,$8)`,
      [batchId, projectId, requestKey, JSON.stringify(settings), JSON.stringify(views), JSON.stringify(ordered), config.gemini.model, PROMPT_VERSION]);
    for (const v of views) {
      await c.query("INSERT INTO studio_images (id, batch_id, view, status, model, prompt_version) VALUES ($1,$2,$3,'waiting',$4,$5)",
        [crypto.randomUUID(), batchId, v, config.gemini.model, isShot(v) ? EDIT_PROMPT_VERSION : PROMPT_VERSION]);
    }
    await c.query("UPDATE studio_projects SET category = $2, updated_at = now() WHERE id = $1", [projectId, settings.category]);
    await c.query("COMMIT");
    kick();
    return { batchId, created: true };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** A new attempt for one view (after the user confirmed). Earlier attempts are kept. */
export async function regenerate(imageId: string): Promise<{ projectId: string }> {
  const { rows: [img] } = await pool.query<ImageRow & { project_id: string }>(
    "SELECT i.*, b.project_id FROM studio_images i JOIN studio_batches b ON b.id = i.batch_id WHERE i.id = $1", [imageId]);
  if (!img) throw new StudioError("Image not found.", 404);
  const active = await pool.query("SELECT 1 FROM studio_images WHERE batch_id = $1 AND view = $2 AND status = ANY($3)", [img.batch_id, img.view, ACTIVE]);
  if (active.rowCount) throw new StudioError("This view is already being generated.", 409);
  if ((await imagesToday()) + 1 > config.gemini.dailyLimit) throw new StudioError(`The daily limit of ${config.gemini.dailyLimit} studio images is reached.`, 429);
  const { rows: [{ a }] } = await pool.query<{ a: number }>("SELECT max(attempt)::int AS a FROM studio_images WHERE batch_id = $1 AND view = $2", [img.batch_id, img.view]);
  await pool.query("INSERT INTO studio_images (id, batch_id, view, attempt, status, model, prompt_version) VALUES ($1,$2,$3,$4,'waiting',$5,$6)",
    [crypto.randomUUID(), img.batch_id, img.view, a + 1, config.gemini.model, isShot(img.view) ? EDIT_PROMPT_VERSION : PROMPT_VERSION]);
  await pool.query("UPDATE studio_projects SET updated_at = now() WHERE id = $1", [img.project_id]);
  kick();
  return { projectId: img.project_id };
}

/** One "Generate selected views" click: one request per chosen original, each edited on its own. */
export async function createEditBatch(projectId: string, requestKey: string, sourceIds: string[]): Promise<{ batchId: string; created: boolean }> {
  const p = await getProjectRow(projectId);
  if (!p) throw new StudioError("This project was not found.", 404);
  const ids = [...new Set(sourceIds)];
  if (!ids.length) throw new StudioError("Choose at least one original image.", 400);
  if (ids.length > config.gemini.maxOutputs) throw new StudioError(`At most ${config.gemini.maxOutputs} images per run. Generate the others in a second run.`, 400);
  const { rows } = await pool.query<SourceRow>("SELECT * FROM studio_sources WHERE project_id = $1 AND id = ANY($2)", [projectId, ids]);
  if (rows.length !== ids.length) throw new StudioError("One of the chosen images is not part of this project.", 400);
  const labels = ids.map((id, i) => rows.find((r) => r.id === id)!.label || `View ${i + 1}`);
  const settings = { mode: "edit", category: p.category, size: config.gemini.imageSize, aspect: config.gemini.aspectRatio, labels,
    metal: "original", gem: "original", background: "white-studio", pair: false, count: ids.length } as unknown as StudioSettings;
  return createBatch(projectId, requestKey, settings, ids.map((_, i) => `shot${i + 1}` as View), ids);
}

// ---- runner -----------------------------------------------------------------------------------------

const inFlight = new Set<string>();
let timer: NodeJS.Timeout | null = null;
let ticking = false;

function kick() { setImmediate(() => void tick()); }

async function prepareRef(file: string, label: string): Promise<RefImage> {
  // Shrink large photos so the request stays well under Gemini's inline-data limit.
  const data = await sharp(file).rotate().resize(2048, 2048, { fit: "inside", withoutEnlargement: true }).flatten({ background: "#ffffff" }).jpeg({ quality: 90 }).toBuffer();
  return { mime: "image/jpeg", data, label };
}

/** The original as stored (no re-compression) unless it is too large for one request. */
async function originalRef(file: string, mime: string): Promise<RefImage> {
  const label = "Original jewelry photograph to edit:";
  if (fs.statSync(file).size <= 12 * 1024 * 1024) return { mime, data: fs.readFileSync(file), label };
  const png = await sharp(file).resize(4096, 4096, { fit: "inside", withoutEnlargement: true }).png().toBuffer();
  if (png.length <= 12 * 1024 * 1024) return { mime: "image/png", data: png, label };
  return { mime: "image/jpeg", data: await sharp(file).resize(4096, 4096, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 95 }).toBuffer(), label };
}

async function finish(id: string, patch: Record<string, unknown>) {
  const keys = Object.keys(patch);
  await pool.query(`UPDATE studio_images SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")}, finished_at = now() WHERE id = $1`,
    [id, ...keys.map((k) => (k === "usage" || k === "background" || k === "requested" ? JSON.stringify(patch[k]) : patch[k]))]);
}

/** Checks and stores what Gemini returned for one image row. */
async function saveOutcome(img: ImageRow, dir: string, out: GeminiOutcome): Promise<void> {
  if (out.kind === "failed" || out.kind === "unknown") return void (await finish(img.id, { status: out.kind, error: out.message }));
  if (out.kind !== "image") return void (await finish(img.id, { status: out.kind === "rejected" ? "rejected" : "failed", error: out.message, note: out.note, usage: out.usage }));
  await pool.query("UPDATE studio_images SET status = 'saving' WHERE id = $1", [img.id]);
  let checked;
  try {
    checked = await checkImage(out.data);
  } catch (e) {
    return void (await finish(img.id, { status: "failed", error: (e as Error).message, note: out.note, usage: out.usage }));
  }
  const file = `${img.id}.${checked.ext}`;
  fs.mkdirSync(dir, { recursive: true });
  writeAtomic(path.join(dir, file), checked.buffer);
  await finish(img.id, {
    status: "ready", error: null, file, mime: checked.mime, width: checked.width, height: checked.height, bytes: checked.buffer.length,
    response_id: out.responseId ?? null,
    background: checked.background, usage: out.usage, note: out.images > 1 ? `${out.note ?? ""} (Gemini returned ${out.images} images; the first was kept.)`.trim() : out.note,
  });
}

export async function processImage(img: ImageRow): Promise<void> {
  const { rows: [b] } = await pool.query<BatchRow>("SELECT * FROM studio_batches WHERE id = $1", [img.batch_id]);
  const dir = studioDir(b.project_id);
  try {
    const status = geminiStatus();
    if (!status.ready) return void (await finish(img.id, { status: "failed", error: status.reason }));
    const { rows: sources } = await pool.query<SourceRow>("SELECT * FROM studio_sources WHERE id = ANY($1)", [b.source_ids]);
    const ordered = b.source_ids.map((id) => sources.find((s) => s.id === id)).filter((s): s is SourceRow => !!s && fs.existsSync(path.join(dir, s.file)));
    if (!ordered.length) return void (await finish(img.id, { status: "failed", error: "The reference photos are no longer stored." }));
    if (isShot(img.view)) {
      // Editing: exactly one original in, the same view out on white. Never another AI image as the source.
      const src = ordered[Number(img.view.slice(4)) - 1];
      if (!src) return void (await finish(img.id, { status: "failed", error: "That original image is no longer stored." }));
      const set = b.settings as unknown as { size: string; aspect: string; labels?: string[]; category: Category };
      const requested = { size: set.size, aspect: set.aspect };
      await pool.query("UPDATE studio_images SET source_id = $2, requested = $3, est_cost_usd = $4 WHERE id = $1", [img.id, src.id, JSON.stringify(requested), estimatePerImage()]);
      // A dark border means the piece was shot on a black surface, where a mirror image under it is expected.
      const border = await checkImage(fs.readFileSync(path.join(dir, src.file))).then((c) => c.background.mean).catch(() => 255);
      const prompt = buildEditPrompt({ label: set.labels?.[Number(img.view.slice(4)) - 1] ?? src.label ?? "", category: set.category, size: set.size, aspect: set.aspect, darkSurface: border < 70, facts: (await getProjectRow(b.project_id))?.facts ?? "",
        mirrorFound: (await findMirrorLine(fs.readFileSync(path.join(dir, src.file)))) !== null });
      const res = await runtime.generate({ apiKey: config.gemini.apiKey, model: config.gemini.model, system: EDIT_SYSTEM, prompt, refs: [await originalRef(path.join(dir, src.file), src.mime)], imageSize: set.size, aspectRatio: set.aspect, timeoutMs: config.gemini.timeoutMs });
      return void (await saveOutcome(img, dir, res));
    }
    const refs: RefImage[] = [];
    const frames = ordered.filter((s) => s.origin === "video").length;
    let frame = 0;
    for (const [i, s] of ordered.entries()) {
      const what = s.origin === "video" ? `video frame ${++frame} of ${frames}, in the order the camera moved` : "photo";
      refs.push(await prepareRef(path.join(dir, s.file), `Reference ${i + 1} (${what}${i === 0 ? "; primary reference" : ""}):`));
    }
    // An approved image of the first view may guide the other views' appearance; the originals stay first.
    const { rows: [approved] } = await pool.query<ImageRow>(
      "SELECT * FROM studio_images WHERE batch_id = $1 AND view = $2 AND view <> $3 AND accepted AND status = 'ready' ORDER BY attempt DESC LIMIT 1",
      [b.id, b.views[0], img.view]);
    if (approved?.file && fs.existsSync(path.join(dir, approved.file))) refs.push(await prepareRef(path.join(dir, approved.file), "Approved studio image (appearance reference only):"));
    const prompt = buildPrompt(img.view, b.settings, { photos: ordered.length, videoFrames: frames, approvedMain: refs.length > ordered.length });
    const out = await runtime.generate({ apiKey: config.gemini.apiKey, model: config.gemini.model, prompt, refs, imageSize: config.gemini.imageSize, timeoutMs: config.gemini.timeoutMs });
    await saveOutcome(img, dir, out);
  } catch (e) {
    console.error("[studio]", (e as Error).message);
    await finish(img.id, { status: "failed", error: "Something went wrong on the server while making this image." }).catch(() => {});
  }
}

export async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    while (inFlight.size < config.gemini.concurrency) {
      const { rows: [img] } = await pool.query<ImageRow>(`
        UPDATE studio_images SET status = 'generating', started_at = now()
        WHERE id = (SELECT id FROM studio_images WHERE status = 'waiting' ORDER BY created_at, view LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING *`);
      if (!img) break;
      inFlight.add(img.id);
      void processImage(img).finally(() => { inFlight.delete(img.id); kick(); });
    }
  } catch (e) {
    console.error("[studio]", (e as Error).message);
  } finally {
    ticking = false;
  }
}

/** Waits until nothing is running or waiting (tests). */
export async function idle(): Promise<void> {
  for (;;) {
    await tick();
    const { rowCount } = await pool.query("SELECT 1 FROM studio_images WHERE status = ANY($1) LIMIT 1", [ACTIVE]);
    if (!rowCount && !inFlight.size) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}

export async function startStudioRunner(): Promise<void> {
  // Work cut off by a restart: we can't know whether Google finished (and charged) it, so say so and don't resend.
  const { rowCount } = await pool.query(`UPDATE studio_images SET finished_at = now(), status = 'unknown',
    error = CASE WHEN status = 'saving'
      THEN 'The server restarted while saving this image, so it was lost. Google probably charged it; regenerate if needed.'
      ELSE 'The server restarted while this view was being generated. Google may have made (and charged) it; it was not resent.' END
    WHERE status IN ('generating','saving')`);
  if (rowCount) console.log(`[studio] ${rowCount} interrupted view(s) marked "outcome unknown"`);
  timer ??= setInterval(() => void tick(), 3000);
  kick();
}

export function stopStudioRunner() { if (timer) clearInterval(timer); timer = null; }
