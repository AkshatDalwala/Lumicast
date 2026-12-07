// AI studio images: projects (photo sets), batches (one "Generate" click) and images (one row per view attempt).
// Generation runs in a small background runner backed by the database, so it survives refreshes and restarts.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { config, intEnv } from "./config.ts";
import { gemini, IMAGE_MODELS, PRICES_CHECKED, SIZE_PIXELS } from "./config-images.ts";
import { contentBounds, cropLabel, cutCrops, INSPECTION_MAX_CROPS, planCrops, type CropBox } from "./studio-crops.ts";
import { pool } from "./db.ts";
import { buildBody, generateImage, generateText, type GeminiOutcome, type RefImage, type TextOutcome } from "./gemini.ts";
export { gateStatus } from "./studio-analysis.ts";
import { gateStatus, parseAnalysis, parseInspection, type AnalysisReport, type FinalStatus, type InspectionReport, type Verdict } from "./studio-analysis.ts";
import { checkImage, writeAtomic } from "./studio-files.ts";
import { invPath } from "./inventory-import.ts";
import { sourceQuality } from "./studio-quality.ts";
import { whitenBackground, WHITE_STEP, type WhiteResult } from "./studio-background.ts";
import { detectLoop, LOOP_MAP_VERSION, loopAgrees, removeLoopReflection } from "./studio-loop.ts";
import { compareOutline, pieceAspect, type OutlineCheck } from "./studio-outline.ts";
import { contactAgreement, detectReflection, removeReflection, REFLECTION_MAP_VERSION, type ContactAgreement } from "./studio-reflection.ts";
/** Record of the pure-white background step on a result (the model's own file is kept as modelFile). */
export interface PureWhite { applied: boolean; share: number; changed: number; gain: number; bands?: string[]; dirtyEdges?: string[]; edgeBefore: number | null; reason: string | null; modelFile: string; modelMime: string; step: string }
import { EXACT_ROLES, pickChosen, proposeReferences, referenceLabel, type ProjectInventory, type ReferenceSet } from "./inventory.ts";
import { ANALYSIS_PROMPT_VERSION, ANALYSIS_SYSTEM, buildAnalysisRequest, DEFAULT_FRAMING, FRAMING_MODES, type Framing, buildEditPrompt, buildSingleCallPrompt, buildInspectionRequest, buildPrompt, cleanLabel, EDIT_PROMPT_VERSION, EDIT_SYSTEM, GENERATED_LABEL, INSPECTION_PROMPT_VERSION, INSPECTION_SYSTEM, isShot, PROMPT_VERSION, supportingLabel, targetLabel, VIEW_LABEL, type Category, type ReflectionBrief, type StudioSettings, type View } from "./studio-prompts.ts";

export const MAX_SOURCES = 8;
/** Still frames taken from one video (picked in the browser, spread over the clip so they show different sides). */
export const VIDEO_FRAMES = 3;
const ACTIVE = ["waiting", "generating", "saving"];
export const studioDir = (projectId: string) => path.join(config.dataDir, "studio", projectId);

/** Swappable for tests (mocked Gemini). */
export const runtime = {
  generate: (c: Parameters<typeof generateImage>[0]): Promise<GeminiOutcome> => generateImage(c),
  /** Text answers (Stage A analysis, Stage C inspection) from the same configured model. */
  text: (c: Parameters<typeof generateText>[0]): Promise<TextOutcome> => generateText(c) };

export function geminiStatus(): { ready: boolean; reason: string | null } {
  const g = gemini;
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

/** conversion_id is a leftover from when image projects could come from a 3D model: kept in the database, unused. */
export interface ProjectRow { id: string; name: string; category: Category; primary_source: string | null; facts: string | null; inventory: ProjectInventory | null; created_at: Date; updated_at: Date }
export interface SourceRow { id: string; project_id: string; position: number; file: string; mime: string; width: number | null; height: number | null; origin: string; video_time: number | null; label: string | null; crop?: { of: string; left: number; top: number; width: number; height: number } | null; created_at: Date }
interface BatchRow { id: string; project_id: string; request_key: string; settings: StudioSettings; views: View[]; source_ids: string[]; provider: string; model: string; prompt_version: string; created_at: Date }
export interface ImageRow {
  id: string; batch_id: string; view: View; attempt: number; status: string; error: string | null; note: string | null;
  file: string | null; mime: string | null; width: number | null; height: number | null; bytes: number | null;
  background: { white: boolean; mean: number; pure?: PureWhite } | null; usage: unknown; accepted: boolean; model: string; prompt_version: string;
  source_id: string | null; requested: { size: string; aspect: string } | null; response_id: string | null; est_cost_usd: string | null;
  review: "needs_review" | "approved" | "rejected";
  input: EditInput | null; model_version: string | null;
  /** References sent with this edit (none = original only), with roles and provenance. */
  reference_set: ReferenceSet | null;
  /** The Stage A analysis this edit was generated from; override = generated despite UNCERTAIN / INSUFFICIENT_SOURCE. */
  analysis_id: string | null; override: boolean; inspect_after: boolean; inspection: Inspection | null;
  created_at: Date; started_at: Date | null; finished_at: Date | null;
}

/** What was actually sent to the editor for one edited image (stored in studio_images.input). */
export interface EditInput {
  sourceId: string; label: string | null; videoTime: number | null; file: string;
  /** Dimensions and type of the stored original, and of the bytes actually sent (the same unless re-encoded). */
  width: number | null; height: number | null; mime: string;
  sentWidth: number; sentHeight: number; sentMime: string; bytes: number; sha256: string;
  /** original-bytes: the stored file unchanged. png / webp-lossless: lossless re-encode at full size (file too large
   *  to send as is). jpeg-q95: lossy, only when a lossless copy is still too large. Never resized. */
  sent: "original-bytes" | "png" | "webp-lossless" | "jpeg-q95" | "png-reflection-removed";
  /** jewelry-edit-v5-evidence and later: the other original views and every image of the request, in order, with
   *  role, label, size and sha256 (no image data), and which system instruction was sent. */
  supporting?: SentPart[];
  parts?: SentPart[];
  systemInstruction?: { version: string; chars: number; sha256: string };
  analysisId?: string; analysisStatus?: FinalStatus | null; override?: boolean;
  /** Product framing sent with this request (v7 and later). */
  framing?: Framing;
  singleCall?: boolean;
  /** The request text exactly as sent (no image data). */
  prompt?: string;
  /** Originals and references the analysis used. Since the pose fix they are not attached to the generation request. */
  analysisEvidence?: { supporting: string[]; references: number; attached: boolean };
  /** Regions unclear in every original: drawn cleanly inside the shape seen in the target, named in the request; shown as "limited detail". */
  unresolved?: string[];
  /** This attempt is the single automatic retry of that image, whose outline did not match the frame. */
  autoRetryOf?: string;
  /** jewelry-edit-v9: the floor-reflection guidance sent. The removal map (IMAGE M) is attached only when the analysis's
   *  contact line and the local mirror measurement agree. */
  reflection?: ReflectionRecord;
}

export interface ReflectionRecord {
  contactLine: number | null | undefined; agreement: ContactAgreement | "local_loop"; mapAttached: boolean; mapVersion: string;
  /** The copy of IMAGE T sent had the mapped reflection painted out (pixels painted, at full size). */
  inputCleaned?: boolean; painted?: number;
  /** Removed along the piece's own curves (a loop on the floor): beneath it and inside it, or only beneath it. */
  loop?: "both" | "front";
  /** That copy, stored next to the result. */
  inputFile?: string;
  detector: { score: number; contactY: number | null; dim: number | null; share: number | null; reason: string | null } | null;
}

export interface SourceImage { buffer: Buffer; mimetype: string; /** true for a still frame taken from a video */ fromVideo?: boolean; /** seconds into the video */ videoTime?: number | null; /** the user's name for this view */ label?: string | null }

async function saveSource(projectId: string, position: number, img: SourceImage): Promise<string> {
  const origin = img.fromVideo ? "video" : "upload";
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

export async function createProject(o: { name: string; category: Category; images: SourceImage[] }): Promise<string> {
  const id = crypto.randomUUID();
  await pool.query("INSERT INTO studio_projects (id, name, category) VALUES ($1,$2,$3)", [id, o.name, o.category]);
  try {
    let first: string | null = null;
    for (const [i, img] of o.images.entries()) {
      const sid = await saveSource(id, i, img);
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
  for (const [i, img] of images.entries()) await saveSource(projectId, rows[0].p + 1 + i, img);
}

/** A person's crop of one original, stored as a NEW lossless PNG original after it; the original is never changed.
 *  rect is in the original's (orientation-corrected) pixels. Returns the project id. */
export async function cropSource(sourceId: string, rect: { left: number; top: number; width: number; height: number }): Promise<string> {
  const { rows: [src] } = await pool.query<SourceRow>("SELECT * FROM studio_sources WHERE id = $1", [sourceId]);
  if (!src) throw new StudioError("Image not found.", 404);
  const { rows: [{ n, p }] } = await pool.query<{ n: number; p: number }>("SELECT count(*)::int AS n, coalesce(max(position), -1)::int AS p FROM studio_sources WHERE project_id = $1", [src.project_id]);
  if (n >= MAX_SOURCES) throw new StudioError(`A project holds at most ${MAX_SOURCES} originals. The crop was not saved.`, 400);
  const stored = fs.readFileSync(path.join(studioDir(src.project_id), src.file));
  const oriented = await sharp(stored).rotate().toBuffer({ resolveWithObject: true });
  const W = oriented.info.width, H = oriented.info.height;
  const r = { left: Math.round(rect.left), top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) };
  if (![r.left, r.top, r.width, r.height].every(Number.isFinite) || r.left < 0 || r.top < 0 || r.width < 64 || r.height < 64 || r.left + r.width > W || r.top + r.height > H) {
    throw new StudioError(`Choose a crop of at least 64 × 64 px inside the ${W} × ${H} original.`, 400);
  }
  const png = await sharp(oriented.data).extract(r).png({ compressionLevel: 9 }).toBuffer();
  const id = crypto.randomUUID();
  const file = `source-${id}.png`;
  writeAtomic(path.join(studioDir(src.project_id), file), png);
  const label = cleanLabel(`${(src.label ?? "View").slice(0, 32)} crop`);
  await pool.query("INSERT INTO studio_sources (id, project_id, position, file, mime, width, height, origin, video_time, label, crop) VALUES ($1,$2,$3,$4,'image/png',$5,$6,$7,$8,$9,$10)",
    [id, src.project_id, p + 1, file, r.width, r.height, src.origin, src.video_time, label, JSON.stringify({ of: src.crop?.of ?? src.id, from: src.id, ...r })]);
  await pool.query("UPDATE studio_projects SET updated_at = now() WHERE id = $1", [src.project_id]);
  return src.project_id;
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
    case "ready": return "Completed (an image was returned; needs review)";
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
    modelUrl: r.status === "ready" && r.background?.pure?.applied ? fileUrl(projectId, r.background.pure.modelFile) : null,
    sentInputUrl: r.input?.reflection?.inputFile ? fileUrl(projectId, r.input.reflection.inputFile) : null,
    width: r.width, height: r.height, mime: r.mime, bytes: r.bytes,
    background: r.background, model: r.model, modelVersion: r.model_version, promptVersion: r.prompt_version, input: r.input,
    usage: usageSummary(r.usage), createdAt: r.created_at.getTime(), finishedAt: r.finished_at?.getTime() ?? null,
    references: publicReferences(r.reference_set),
    analysisId: r.analysis_id ?? null, framing: r.input?.framing ?? null, experimental: !!r.override, limitedDetail: r.input?.unresolved ?? [], inspectAfter: !!r.inspect_after, inspection: publicInspection(r.inspection ?? null),
  };
}

/** What people see about the references of one edit (no file paths). */
export function publicReferences(rs: ReferenceSet | null) {
  if (!rs) return null;
  return { mode: rs.mode, note: rs.note, refs: rs.refs.map((r) => ({ id: r.id, kind: r.kind, role: r.role, productCode: r.productCode, description: r.description, thumbUrl: r.thumbUrl,
    sourceModelId: r.sourceModelId ?? null, view: (r.recipe as { viewLabel?: string } | undefined)?.viewLabel ?? null, sha256: r.sha256 })) };
}

/** Token counts Google reported (usageMetadata). For information: the bill is the actual cost. */
function usageSummary(u: unknown): { promptTokens: number | null; outputTokens: number | null; thoughtTokens: number | null; totalTokens: number | null } | null {
  if (!u || typeof u !== "object") return null;
  const m = u as Record<string, unknown>;
  const n = (k: string) => (typeof m[k] === "number" ? (m[k] as number) : null);
  return { promptTokens: n("promptTokenCount"), outputTokens: n("candidatesTokenCount"), thoughtTokens: n("thoughtsTokenCount"), totalTokens: n("totalTokenCount") };
}

/** Says so when the image Gemini returned is smaller than the size that was asked for. Nothing is resized. */
function sizeMismatch(r: ImageRow): string | null {
  const want = r.requested ? SIZE_PIXELS[r.requested.size] : undefined;
  if (r.status !== "ready" || !want || !r.width || !r.height) return null;
  const got = Math.max(r.width, r.height);
  return got < want * 0.9 ? `Requested ${r.requested!.size} (about ${want} px on the long side), but Gemini returned ${r.width} × ${r.height}.` : null;
}

/** Estimated cost of one edit request before it is sent: your own price if set, otherwise Google's list price for one
 *  output image at the configured size plus one input image. Thinking/text tokens are not included. Not a bill. */
export function estimate(references = 0, size: string = gemini.imageSize, promptChars = 0): { perImageUsd: number | null; outputUsd: number | null; inputUsd: number | null; source: "own" | "list" | "none"; checked: string | null } {
  const g = gemini;
  if (g.pricePerImageUsd !== null) return { perImageUsd: g.pricePerImageUsd, outputUsd: null, inputUsd: null, source: "own", checked: null };
  const m = IMAGE_MODELS[g.model];
  const out = m?.outputUsd[size];
  if (out === undefined) return { perImageUsd: null, outputUsd: null, inputUsd: null, source: "none", checked: null };
  const inp = m.inputImageUsd;
  // The target plus each supporting view and inventory reference is one input image.
  // The target plus each other image is one input image; the request text (e.g. the saved analysis) is input text.
  const inputs = inp === null ? null : inp * (1 + references) + (m.textInUsdPerM ? (promptChars / 4) * (m.textInUsdPerM / 1e6) : 0);
  return { perImageUsd: Math.round((out + (inputs ?? 0)) * 10_000) / 10_000, outputUsd: out, inputUsd: inputs, source: "list", checked: PRICES_CHECKED };
}
export const estimatePerImage = (references = 0, size: string = gemini.imageSize, promptChars = 0): number | null => estimate(references, size, promptChars).perImageUsd;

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
  const [{ rows: sources }, { rows: analyses }, { rows: batches }, { rows: images }] = await Promise.all([
    pool.query<SourceRow>("SELECT * FROM studio_sources WHERE project_id = $1 ORDER BY position", [id]),
    pool.query<AnalysisRow>("SELECT * FROM studio_analyses WHERE project_id = $1 ORDER BY created_at DESC LIMIT 60", [id]),
    pool.query<BatchRow>("SELECT * FROM studio_batches WHERE project_id = $1 ORDER BY created_at DESC LIMIT 30", [id]),
    pool.query<ImageRow>("SELECT i.* FROM studio_images i JOIN studio_batches b ON b.id = i.batch_id WHERE b.project_id = $1 ORDER BY i.attempt", [id]),
  ]);
  return {
    id: p.id, name: p.name, category: p.category, primarySourceId: p.primary_source, facts: p.facts ?? "", inventory: p.inventory,
    createdAt: p.created_at.getTime(),
    sources: await Promise.all(sources.map(async (s) => ({ id: s.id, url: fileUrl(id, s.file), width: s.width, height: s.height, origin: s.origin, videoTime: s.video_time, label: s.label, mime: s.mime,
      crop: s.crop ?? null, quality: await sourceQuality(path.join(studioDir(id), s.file)) }))),
    active: images.some((i) => ACTIVE.includes(i.status) || ["waiting", "inspecting"].includes(i.inspection?.status ?? "")) || analyses.some((a) => ["waiting", "analyzing"].includes(a.status)),
    analyses: analyses.map(publicAnalysis),
    spend: await spendSummary(id),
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

// ---- Gemini spend ---------------------------------------------------------------------------------------

interface SpendPart { usd: number; possibleUsd: number; analyses: number; images: number; inspections: number }
const emptySpend = (): SpendPart => ({ usd: 0, possibleUsd: 0, analyses: 0, images: 0, inspections: 0 });

/** One text call (analysis or inspection): the tokens Google reported if any, else the estimate stored when it was
 *  sent. An unknown outcome may or may not have been charged, so it is kept apart. Calls never sent cost nothing. */
function textSpend(status: string | undefined, usage: unknown, est: unknown): { usd: number; possible: number; sent: boolean } {
  const fromUsage = textCostFromUsage(usage);
  if (fromUsage !== null) return { usd: fromUsage, possible: 0, sent: true };
  const e = Number(est ?? 0) || 0;
  if (status === "ready" || status === "invalid") return { usd: e, possible: 0, sent: true };
  if (status === "unknown") return { usd: 0, possible: e, sent: true };
  return { usd: 0, possible: 0, sent: false };
}

/** What this project, and all projects, have spent on Gemini (analysis + generation + inspection), at Google's list
 *  prices. An estimate for display; the Google billing account is the real figure. */
export async function spendSummary(projectId: string) {
  const [{ rows: an }, { rows: im }] = await Promise.all([
    pool.query<{ project_id: string; status: string; usage: unknown; est_cost_usd: string | null }>("SELECT project_id, status, usage, est_cost_usd FROM studio_analyses"),
    pool.query<{ project_id: string; status: string; est_cost_usd: string | null; requested: { size: string } | null; inspection: Inspection | null }>(
      "SELECT b.project_id, i.status, i.est_cost_usd, i.requested, i.inspection FROM studio_images i JOIN studio_batches b ON b.id = i.batch_id"),
  ]);
  const project = emptySpend(), all = emptySpend();
  const add = (pid: string, f: (s: SpendPart) => void) => { f(all); if (pid === projectId) f(project); };
  for (const a of an) {
    const t = textSpend(a.status, a.usage, a.est_cost_usd);
    if (t.sent) add(a.project_id, (s) => { s.usd += t.usd; s.possibleUsd += t.possible; s.analyses++; });
  }
  for (const i of im) {
    const price = i.est_cost_usd !== null ? Number(i.est_cost_usd) : estimate(0, i.requested?.size ?? gemini.imageSize).perImageUsd ?? 0;
    if (i.status === "ready") add(i.project_id, (s) => { s.usd += price; s.images++; });
    else if (i.status === "unknown") add(i.project_id, (s) => { s.possibleUsd += price; });
    if (i.inspection) {
      const t = textSpend(i.inspection.status, i.inspection.usage, i.inspection.estCostUsd);
      if (t.sent) add(i.project_id, (s) => { s.usd += t.usd; s.possibleUsd += t.possible; s.inspections++; });
    }
  }
  const round = (s: SpendPart) => ({ ...s, usd: Math.round(s.usd * 10_000) / 10_000, possibleUsd: Math.round(s.possibleUsd * 10_000) / 10_000 });
  return { project: round(project), all: round(all), inrPerUsd: gemini.usdToInr, pricesChecked: PRICES_CHECKED };
}

export async function listProjects() {
  const { rows } = await pool.query<ProjectRow & { thumb: string | null; images: number }>(`
    SELECT p.*, coalesce(
        (SELECT i.file FROM studio_images i JOIN studio_batches b ON b.id = i.batch_id
          WHERE b.project_id = p.id AND i.status = 'ready' ORDER BY i.accepted DESC, i.finished_at DESC LIMIT 1),
        (SELECT file FROM studio_sources s WHERE s.id = p.primary_source)) AS thumb,
      (SELECT count(*)::int FROM studio_images i JOIN studio_batches b ON b.id = i.batch_id WHERE b.project_id = p.id AND i.status = 'ready') AS images
    FROM studio_projects p ORDER BY p.updated_at DESC LIMIT 100`);
  return rows.map((p) => ({ id: p.id, name: p.name, category: p.category, createdAt: p.created_at.getTime(), thumbnail: p.thumb ? fileUrl(p.id, p.thumb) : null, images: p.images }));
}

// ---- starting work ----------------------------------------------------------------------------------

export class StudioError extends Error {
  readonly status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

/** One "Generate" click. A repeated request_key returns the earlier batch instead of a new one. */
export async function createBatch(projectId: string, requestKey: string, settings: StudioSettings, views: View[], sourceIds?: string[], perView: { referenceSet: ReferenceSet | null; analysisId: string | null; override: boolean; inspectAfter: boolean }[] = []): Promise<{ batchId: string; created: boolean }> {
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
    if (used + views.length > gemini.dailyLimit) throw new StudioError(`The daily limit of ${gemini.dailyLimit} studio images would be passed (${used} used). Try again later.`, 429);
    const p = (await c.query<ProjectRow>("SELECT * FROM studio_projects WHERE id = $1", [projectId])).rows[0];
    const src = (await c.query<SourceRow>("SELECT * FROM studio_sources WHERE project_id = $1 ORDER BY position", [projectId])).rows;
    if (!src.length) throw new StudioError("Add at least one photo first.", 400);
    const ordered = sourceIds ?? [...src.filter((s) => s.id === p.primary_source), ...src.filter((s) => s.id !== p.primary_source)].map((s) => s.id);
    const batchId = crypto.randomUUID();
    await c.query(`INSERT INTO studio_batches (id, project_id, request_key, settings, views, source_ids, provider, model, prompt_version)
      VALUES ($1,$2,$3,$4,$5,$6,'gemini',$7,$8)`,
      [batchId, projectId, requestKey, JSON.stringify(settings), JSON.stringify(views), JSON.stringify(ordered), gemini.model, views.every(isShot) ? EDIT_PROMPT_VERSION : PROMPT_VERSION]);
    for (const [i, v] of views.entries()) {
      const pv = isShot(v) ? perView[i] : undefined;
      await c.query("INSERT INTO studio_images (id, batch_id, view, status, model, prompt_version, reference_set, analysis_id, override, inspect_after) VALUES ($1,$2,$3,'waiting',$4,$5,$6,$7,$8,$9)",
        [crypto.randomUUID(), batchId, v, gemini.model, isShot(v) ? EDIT_PROMPT_VERSION : PROMPT_VERSION, pv?.referenceSet ? JSON.stringify(pv.referenceSet) : null, pv?.analysisId ?? null, pv?.override ?? false, pv?.inspectAfter ?? false]);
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

/** The single automatic retry, only when the person opted in before sending: a first attempt whose local outline check
 *  failed gets one more attempt with the same inputs. Never for a retry or a manual regeneration, never more than one,
 *  within the daily limit. The failed image is kept and labelled; nothing is approved automatically. */
async function retryOnMismatch(img: ImageRow, set: EditSettings): Promise<void> {
  if (!set.retryOnMismatch || img.attempt !== 1) return;
  const { rows: [saved] } = await pool.query<ImageRow>("SELECT * FROM studio_images WHERE id = $1", [img.id]);
  const outline = (saved?.background as { outline?: OutlineCheck | null } | null)?.outline;
  if (saved?.status !== "ready" || !outline || outline.ok) return;
  let retry: { imageId: string | null; reason: string };
  try {
    await regenerate(img.id);
    const { rows: [n] } = await pool.query<{ id: string }>("SELECT id FROM studio_images WHERE batch_id = $1 AND view = $2 ORDER BY attempt DESC LIMIT 1", [img.batch_id, img.view]);
    retry = { imageId: n.id, reason: `Outline differs from the frame (x${outline.ratio}): generated once more automatically, as chosen before sending.` };
  } catch (e) {
    retry = { imageId: null, reason: `Outline differs from the frame (x${outline.ratio}), but the automatic retry could not start: ${e instanceof StudioError ? e.message : "server error"}` };
  }
  await pool.query("UPDATE studio_images SET background = coalesce(background, '{}'::jsonb) || jsonb_build_object('retry', $2::jsonb) WHERE id = $1", [img.id, JSON.stringify(retry)]);
}

/** A new attempt for one view (after the user confirmed). Earlier attempts are kept. */
export async function regenerate(imageId: string): Promise<{ projectId: string }> {
  const { rows: [img] } = await pool.query<ImageRow & { project_id: string }>(
    "SELECT i.*, b.project_id FROM studio_images i JOIN studio_batches b ON b.id = i.batch_id WHERE i.id = $1", [imageId]);
  if (!img) throw new StudioError("Image not found.", 404);
  const active = await pool.query("SELECT 1 FROM studio_images WHERE batch_id = $1 AND view = $2 AND status = ANY($3)", [img.batch_id, img.view, ACTIVE]);
  if (active.rowCount) throw new StudioError("This view is already being generated.", 409);
  if ((await imagesToday()) + 1 > gemini.dailyLimit) throw new StudioError(`The daily limit of ${gemini.dailyLimit} studio images is reached.`, 429);
  const { rows: [{ a }] } = await pool.query<{ a: number }>("SELECT max(attempt)::int AS a FROM studio_images WHERE batch_id = $1 AND view = $2", [img.batch_id, img.view]);
  // Same inputs as the attempt being repeated: the same references (or none), so versions stay comparable.
  // Same inputs as the attempt being repeated: the same analysis, originals and references, so versions stay comparable.
  await pool.query("INSERT INTO studio_images (id, batch_id, view, attempt, status, model, prompt_version, reference_set, analysis_id, override, inspect_after) VALUES ($1,$2,$3,$4,'waiting',$5,$6,$7,$8,$9,$10)",
    [crypto.randomUUID(), img.batch_id, img.view, a + 1, gemini.model, isShot(img.view) ? EDIT_PROMPT_VERSION : PROMPT_VERSION, img.reference_set ? JSON.stringify(img.reference_set) : null, null, false, false]);
  await pool.query("UPDATE studio_projects SET updated_at = now() WHERE id = $1", [img.project_id]);
  kick();
  return { projectId: img.project_id };
}

/** "auto": the proposed set; "none": no inventory reference; a list of ids: the person's own choice among the candidates. */
export type ReferenceChoice = "auto" | "none" | string[];
/** "auto": the first other originals of the project; "none": the target alone; a list: the person's own choice. */
export type SupportingChoice = "auto" | "none" | string[];

/** Other originals sent with a target when none are chosen by hand (JEWELRY_SUPPORTING_VIEWS_MAX, default 2). */
export const SUPPORTING_MAX = intEnv("JEWELRY_SUPPORTING_VIEWS_MAX", 2, 0, 6);
/** Most other originals a person may pick for one target (other views plus detail frames). */
export const SUPPORTING_PICK_MAX = 6;
/** Google documents up to 14 input images per gemini-3-pro-image request (checked 2026-12-04). The app sends at most
 *  1 target + 6 supporting originals + 5 inventory references, plus the result in an inspection. */
export const MODEL_IMAGE_LIMIT = 14;
/** Output sizes for edits: the configured default (2K) or 4K on request. Google's native imageSize; never upscaled here. */
export const editSizes = (): string[] => [...new Set([gemini.imageSize, "2K", "4K"])];

/** Settings stored with an edit batch. Per target i: its supporting originals and the analysis it was generated from. */
export interface EditSettings {
  mode: "edit"; category: Category; size: string; aspect: string; labels: string[];
  supporting?: string[][]; analysisIds?: string[];
  singleCall?: boolean;
  /** Product framing (v7). Absent on older runs, which kept the original framing. */
  framing?: Framing;
  /** Opted in before sending: when a first attempt's outline check fails, generate that view once more (paid). */
  retryOnMismatch?: boolean;
}

/** The references one request of this project would use. Retrieval is metadata-based. */
export async function referencesFor(p: Pick<ProjectRow, "category" | "inventory">, choice: ReferenceChoice = "auto"): Promise<ReferenceSet> {
  const proposal = await proposeReferences(p);
  if (choice === "none") return { mode: "original-only", note: proposal.candidates.length ? "No inventory reference: all available candidates were unticked." : (proposal.note ?? "No suitable inventory reference."), refs: [], max: proposal.max };
  if (choice === "auto") return { mode: proposal.mode, note: proposal.note, refs: proposal.refs, max: proposal.max };
  const refs = pickChosen(proposal.candidates, choice, proposal.max);
  return refs.length ? { mode: "reference-assisted", note: null, refs, max: proposal.max } : { mode: "original-only", note: "None of the chosen references is available. No inventory reference is used.", refs: [], max: proposal.max };
}

const frameOf = (s: SourceRow) => s.crop?.of ?? s.id;

/** Other originals of the same project for one target, in the project's order: never the target, never another crop
 *  of the target's own frame (same camera view), and one per frame (a frame and its crop count once). */
export function supportingFor(all: SourceRow[], target: SourceRow, max = SUPPORTING_MAX): SourceRow[] {
  const seen = new Set([frameOf(target)]);
  const out: SourceRow[] = [];
  for (const s of [...all].sort((a, b) => a.position - b.position)) {
    if (out.length >= max) break;
    if (s.project_id !== target.project_id || seen.has(frameOf(s))) continue;
    seen.add(frameOf(s)); out.push(s);
  }
  return out;
}

/** The supporting originals for one target from a person's choice, validated against the target's own project. A hand
 *  pick may include a crop of the target's frame (a detail frame); the target itself is never repeated. */
export function chooseSupporting(all: SourceRow[], target: SourceRow, choice: SupportingChoice = "auto"): SourceRow[] {
  if (choice === "none") return [];
  if (choice === "auto") return supportingFor(all, target);
  const out: SourceRow[] = [];
  for (const id of [...new Set(choice)]) {
    const s = all.find((x) => x.id === id);
    if (!s || s.project_id !== target.project_id) throw new StudioError("A chosen supporting image is not part of this project.", 400);
    if (s.id === target.id) continue;
    out.push(s);
  }
  if (out.length > SUPPORTING_PICK_MAX) throw new StudioError(`Choose at most ${SUPPORTING_PICK_MAX} supporting originals.`, 400);
  return out;
}

/** One image of a request as sent (no image data): its identifier, role, label and exactly which bytes. */
export interface SentPart {
  id?: string; role: "target" | "supporting" | "inventory" | "generated" | "crop" | "mask"; label: string;
  /** role "crop": the region of the generated image (native pixels, not enlarged). */
  crop?: CropBox;
  sourceId?: string; imageId?: string; refId?: string; refRole?: string; productCode?: string | null; refKind?: string;
  mime: string; width: number | null; height: number | null; bytes: number; sha256: string; sent: string;
}
export interface Assembled {
  refs: RefImage[]; parts: SentPart[]; target: { ref: RefImage; input: EditInput };
  ids: { supporting: string[]; references: { id: string; role: string }[]; exactRefs: string[] };
}

const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

/** The labelled images shared by Stage A, generation and Stage C: IMAGE T (the target), S1… (supporting originals of
 *  the same project, native resolution, re-encoded only losslessly when too large to send) and R1… (inventory
 *  references with their roles). Reads local files only. */
export async function assembleImages(projectId: string, o: { target: SourceRow; label: string; supporting: SourceRow[]; referenceSet: ReferenceSet | null; extra?: number }): Promise<Assembled> {
  const dir = studioDir(projectId);
  const target = await originalRef(o.target, dir, o.label);
  const sup = o.supporting.filter((s) => s.project_id === o.target.project_id && s.id !== o.target.id && fs.existsSync(path.join(dir, s.file)));
  const supRefs: (RefImage & { part: SentPart })[] = [];
  for (const [i, s] of sup.entries()) {
    const r = await originalRef(s, dir, s.label ?? "");
    const label = supportingLabel({ label: s.label ?? "", sourceId: s.id, width: r.input.width, height: r.input.height, videoTime: s.video_time }, i + 1, sup.length);
    supRefs.push({ mime: r.ref.mime, data: r.ref.data, label, part: { id: `S${i + 1}`, role: "supporting", label, sourceId: s.id, mime: r.input.sentMime, width: r.input.sentWidth, height: r.input.sentHeight, bytes: r.input.bytes, sha256: r.input.sha256, sent: r.input.sent } });
  }
  const inv = await referenceImages(o.referenceSet);
  inv.forEach((r, i) => { r.part.id = `R${i + 1}`; });
  target.ref.label = targetLabel({ label: o.label, sourceId: o.target.id, width: target.input.width, height: target.input.height, videoTime: o.target.video_time, supporting: supRefs.length, references: inv.length });
  const refs: RefImage[] = [target.ref, ...supRefs.map(({ mime, data, label }) => ({ mime, data, label })), ...inv.map(({ mime, data, label }) => ({ mime, data, label }))];
  if (refs.length + (o.extra ?? 0) > MODEL_IMAGE_LIMIT) throw new StudioError(`This request would contain ${refs.length + (o.extra ?? 0)} images; the model accepts ${MODEL_IMAGE_LIMIT}. Nothing was sent.`, 400);
  if (refs.reduce((n, r) => n + r.data.length, 0) > MAX_REQUEST_IMAGE_BYTES) throw new StudioError("The target, its supporting originals and references are too large for one request. Choose fewer images. Nothing was sent.", 400);
  const parts: SentPart[] = [
    { id: "T", role: "target", label: target.ref.label, sourceId: o.target.id, mime: target.input.sentMime, width: target.input.sentWidth, height: target.input.sentHeight, bytes: target.input.bytes, sha256: target.input.sha256, sent: target.input.sent },
    ...supRefs.map((r) => r.part), ...inv.map((r) => r.part),
  ];
  return {
    refs, parts, target,
    ids: { supporting: supRefs.map((r) => r.part.id!), references: inv.map((r) => ({ id: r.part.id!, role: r.part.refRole! })), exactRefs: inv.filter((r) => (EXACT_ROLES as readonly string[]).includes(r.part.refRole ?? "")).map((r) => r.part.id!) },
  };
}

const sysInfo = (version: string, text: string) => ({ version, chars: text.length, sha256: sha(Buffer.from(text)) });

export interface SingleCallOptions { sourceIds: string[]; references?: ReferenceChoice; size?: string; framing?: string }

/** Prepare locally: each selected view is one image request, never an analysis or inspection. */
export async function planSingleCall(projectId: string, o: SingleCallOptions) {
  const p = await getProjectRow(projectId);
  if (!p) throw new StudioError("This project was not found.", 404);
  const ids = [...new Set(o.sourceIds)];
  if (!ids.length || ids.length > gemini.maxOutputs) throw new StudioError(`Select 1 to ${gemini.maxOutputs} views.`, 400);
  const size = o.size ?? gemini.imageSize;
  if (!editSizes().includes(size)) throw new StudioError(`Use one of these output sizes: ${editSizes().join(", ")}.`, 400);
  const framing = (o.framing ?? DEFAULT_FRAMING) as Framing;
  if (!FRAMING_MODES.includes(framing)) throw new StudioError("Choose tight or preserve framing.", 400);
  const { rows: all } = await pool.query<SourceRow>("SELECT * FROM studio_sources WHERE project_id = $1 ORDER BY position", [projectId]);
  const targets = ids.map((id) => all.find((s) => s.id === id));
  if (targets.some((s) => !s)) throw new StudioError("A selected original is not part of this project.", 400);
  const referenceSet = await referencesFor(p, o.references);
  const evidence = await runEvidence(projectId, ids);
  const supporting = (targets as SourceRow[]).map((target) => chooseSupporting(all, target, evidence(target.id)));
  const settings: EditSettings = { mode: "edit", singleCall: true, category: p.category, size, aspect: gemini.aspectRatio, framing,
    labels: targets.map((t, i) => t!.label || `View ${i + 1}`), supporting: supporting.map((ss) => ss.map((s) => s.id)), retryOnMismatch: false };
  return { p, targets: targets as SourceRow[], supporting, referenceSet, settings };
}

export async function createSingleCallBatch(projectId: string, requestKey: string, o: SingleCallOptions) {
  const plan = await planSingleCall(projectId, o);
  // Validate every actual request locally before queuing any paid work.
  for (const [i, target] of plan.targets.entries()) await assembleSingleCall(projectId, { ...plan.settings, model: gemini.model,
    target, label: plan.settings.labels[i], framing: plan.settings.framing!, supporting: plan.supporting[i], referenceSet: plan.referenceSet });
  const full = { ...plan.settings, metal: "original", gem: "original", background: "white-studio", pair: false, count: plan.targets.length } as unknown as StudioSettings;
  return createBatch(projectId, requestKey, full, plan.targets.map((_, i) => `shot${i + 1}` as View), plan.targets.map((t) => t.id),
    plan.targets.map(() => ({ referenceSet: plan.referenceSet, analysisId: null, override: false, inspectAfter: false })));
}

/** Keep the stored original. Prepare the generation copy locally for well-supported bracelet reflections. */
export async function assembleSingleCall(projectId: string, o: { target: SourceRow; label: string; supporting: SourceRow[]; referenceSet: ReferenceSet | null;
  model: string; size: string; aspect: string; framing: Framing; category: Category }): Promise<EditRequest> {
  const a = await assembleImages(projectId, o);
  let targetInput = a.target.input;
  if (o.category === "bracelet") {
    const frame = a.refs[0].data;
    const { map } = await detectLoop(frame);
    // Both arcs must independently exhibit a strong mirror pattern. A front row alone can also be a real second strand.
    if (map?.rear && map.frontScore >= 0.6 && map.rearScore >= 0.65) {
      const { buffer, painted } = await removeLoopReflection(frame, map);
      const otherBytes = a.refs.reduce((sum, ref) => sum + ref.data.length, 0);
      if (a.refs.length < MODEL_IMAGE_LIMIT && painted > 0 && buffer.length <= MAX_INLINE_BYTES && buffer.length + otherBytes <= MAX_REQUEST_IMAGE_BYTES) {
        const label = "IMAGE M: Candidate floor-reflection cleanup of the same frame. Use it only to locate reflected rows. IMAGE T is authoritative for every physical object, including supports missing in M.";
        a.refs.push({ label, data: buffer, mime: "image/png" });
        a.parts.push({ id: "M", role: "mask", label, mime: "image/png", width: map.width, height: map.height, bytes: buffer.length, sha256: sha(buffer), sent: "reflection-guide" });
        targetInput = { ...targetInput, reflection: { mapVersion: LOOP_MAP_VERSION, loop: "both", inputCleaned: false, agreement: "local_loop", contactLine: null,
          mapAttached: true, painted, detector: { score: map.frontScore, contactY: null, dim: map.dim, share: painted / (map.width * map.height), reason: null } } };
        // A single low-angle frame often resolves the near settings much better than the far arc.
        // Give the editor their native pixels without asking for another generation or enlarging the source.
        if (!o.supporting.length && a.refs.length < MODEL_IMAGE_LIMIT) {
          const span = map.x1 - map.x0;
          const left = Math.ceil(map.x0 + span * 0.25), right = Math.floor(map.x1 - span * 0.25);
          const top = Math.max(0, Math.floor(Math.min(...map.frontTop.subarray(left, right)) - map.rowHeight * 0.25));
          const bottom = Math.min(map.height, Math.ceil(Math.max(...map.front.subarray(left, right))) + 2);
          const crop = { x: left, y: top, width: right - left, height: bottom - top };
          if (crop.width > 0 && crop.height > 0) {
            const [detail] = await cutCrops(buffer, [crop]);
            if (buffer.length + otherBytes + detail.length <= MAX_REQUEST_IMAGE_BYTES && detail.length <= MAX_INLINE_BYTES) {
              const label = "IMAGE D1: Native detail from the near row of IMAGE T. Use resolved setting edges and metal finish only where the same construction is visible. The clasp and rear-facing surfaces have their own geometry.";
              a.refs.push({ label, data: detail, mime: "image/png" });
              a.parts.push({ id: "D1", role: "crop", label, crop, mime: "image/png", width: crop.width, height: crop.height, bytes: detail.length, sha256: sha(detail), sent: "target-detail-png" });
            }
          }
        }
      }
    }
  }
  const prompt = buildSingleCallPrompt(o.label, o.category, o.framing);
  return { call: { model: o.model, system: EDIT_SYSTEM, prompt, refs: a.refs, imageSize: o.size, aspectRatio: o.aspect }, parts: a.parts,
    input: { ...targetInput, singleCall: true, supporting: a.parts.filter((p) => p.role === "supporting"), parts: a.parts,
      systemInstruction: sysInfo(EDIT_PROMPT_VERSION, EDIT_SYSTEM), prompt, framing: o.framing } };
}

// ---- costs of text calls ---------------------------------------------------------------------------------

/** Output tokens assumed for a text answer (thinking included) when estimating before sending. Billing uses the
 *  tokens Google reports. */
export const ASSUMED_TEXT_OUTPUT_TOKENS = { analysis: 4000, inspection: 3000 } as const;

/** Estimate of one text call: input images + prompt text (about 4 characters per token) + assumed output tokens. */
export function textEstimate(images: number, promptChars: number, kind: keyof typeof ASSUMED_TEXT_OUTPUT_TOKENS): { usd: number | null; assumedOutputTokens: number; source: "list" | "none" } {
  const m = IMAGE_MODELS[gemini.model];
  const out = ASSUMED_TEXT_OUTPUT_TOKENS[kind];
  if (!m || m.inputImageUsd === null || m.textInUsdPerM === null || m.textOutUsdPerM === null) return { usd: null, assumedOutputTokens: out, source: "none" };
  const usd = images * m.inputImageUsd + (promptChars / 4) * (m.textInUsdPerM / 1e6) + out * (m.textOutUsdPerM / 1e6);
  return { usd: Math.round(usd * 10_000) / 10_000, assumedOutputTokens: out, source: "list" };
}

/** Cost of a finished text call from the tokens Google reported (list price; not a bill). */
export function textCostFromUsage(u: unknown): number | null {
  const m = IMAGE_MODELS[gemini.model];
  const x = u as Record<string, number> | null;
  if (!x || !m || m.textInUsdPerM === null || m.textOutUsdPerM === null || typeof x.promptTokenCount !== "number") return null;
  const usd = x.promptTokenCount * (m.textInUsdPerM / 1e6) + ((x.candidatesTokenCount ?? 0) + (x.thoughtsTokenCount ?? 0)) * (m.textOutUsdPerM / 1e6);
  return Math.round(usd * 10_000) / 10_000;
}

// ---- Stage A: evidence analysis --------------------------------------------------------------------------

export interface AnalysisRow {
  id: string; project_id: string; source_id: string; request_key: string; supporting_ids: string[]; reference_set: ReferenceSet | null;
  model: string; model_version: string | null; prompt_version: string; status: string; final_status: FinalStatus | null; effective_status: FinalStatus | null;
  report: (AnalysisReport & { notes?: string[] }) | null; problems: string[] | null; raw_text: string | null;
  input: { parts: SentPart[]; systemInstruction: { version: string; chars: number; sha256: string }; prompt?: string } | null;
  usage: unknown; est_cost_usd: string | null; response_id: string | null; error: string | null; created_at: Date; finished_at: Date | null;
  then_generate?: ThenGenerate | null;
}
export interface AnalysisOptions { sourceId: string; supporting?: SupportingChoice; references?: ReferenceChoice }

/** Target, supporting originals and references of one analysis, validated (no request is built or sent). */
export async function planAnalysis(p: ProjectRow, o: AnalysisOptions): Promise<{ target: SourceRow; supporting: SourceRow[]; referenceSet: ReferenceSet; all: SourceRow[] }> {
  const { rows: all } = await pool.query<SourceRow>("SELECT * FROM studio_sources WHERE project_id = $1 ORDER BY position", [p.id]);
  const target = all.find((s) => s.id === o.sourceId);
  if (!target) throw new StudioError("Choose an original of this project to analyze.", 400);
  return { target, supporting: chooseSupporting(all, target, o.supporting), referenceSet: await referencesFor(p, o.references ?? "auto"), all };
}

/** The exact Stage A request (same configured model; text answer; ANALYSIS_SYSTEM as systemInstruction). */
export async function assembleAnalysis(projectId: string, plan: { target: SourceRow; supporting: SourceRow[]; referenceSet: ReferenceSet | null }) {
  const a = await assembleImages(projectId, { target: plan.target, label: plan.target.label ?? "", supporting: plan.supporting, referenceSet: plan.referenceSet });
  const category = (await getProjectRow(projectId))?.category ?? "other";
  const prompt = buildAnalysisRequest(a.ids, category);
  return { ...a, category, call: { model: gemini.model, system: ANALYSIS_SYSTEM, prompt, refs: a.refs }, estimate: textEstimate(a.refs.length, ANALYSIS_SYSTEM.length + prompt.length + a.parts.reduce((n, x) => n + x.label.length, 0), "analysis") };
}

export async function createAnalysis(projectId: string, requestKey: string, o: AnalysisOptions): Promise<{ id: string; created: boolean }> {
  const r = await createAnalyses(projectId, requestKey, [o]);
  return { id: r.ids[0], created: r.created };
}

/** Stage A for several selected views at once: { sourceIds, references }. Each selected view is analysed as the
 *  target with the other selected views as its supporting originals (they clarify each other); a single view uses the
 *  default other frames. One text request per view, queued together, sent one after another, never retried. */
/** Evidence for each view of a run: the other selected views first, then originals that are not being generated
 *  (for example an unticked rear view), one per frame, up to the usual supporting limit. */
export async function runEvidence(projectId: string, ids: string[]): Promise<(sourceId: string) => SupportingChoice> {
  const { rows: all } = await pool.query<SourceRow>("SELECT * FROM studio_sources WHERE project_id = $1 ORDER BY position", [projectId]);
  const chosen = ids.map((id) => all.find((s) => s.id === id)).filter((s): s is SourceRow => !!s);
  return (sourceId: string): SupportingChoice => {
    const t = all.find((s) => s.id === sourceId);
    if (!t) return "auto";
    const seen = new Set([frameOf(t)]), out: string[] = [];
    for (const s of [...chosen, ...all]) {
      if (out.length >= Math.min(SUPPORTING_PICK_MAX, Math.max(SUPPORTING_MAX, chosen.length - 1))) break;
      if (seen.has(frameOf(s))) continue;
      seen.add(frameOf(s)); out.push(s.id);
    }
    return out.length ? out : "none";
  };
}

export async function createAnalysisSet(projectId: string, requestKey: string, o: { sourceIds: string[]; references?: ReferenceChoice; thenGenerate?: Omit<ThenGenerate, "group"> }): Promise<{ ids: string[]; created: boolean }> {
  const ids = [...new Set(o.sourceIds)];
  if (!ids.length) throw new StudioError("Select at least one view.", 400);
  if (ids.length > gemini.maxOutputs) throw new StudioError(`Select at most ${gemini.maxOutputs} views per run.`, 400);
  let then: ThenGenerate | null = null;
  if (o.thenGenerate) {
    const t = o.thenGenerate;
    if (!editSizes().includes(t.size)) throw new StudioError(`Use one of these output sizes: ${editSizes().join(", ")}.`, 400);
    if (!FRAMING_MODES.includes(t.framing)) throw new StudioError(`Use one of these framing modes: ${FRAMING_MODES.join(", ")}.`, 400);
    then = { group: requestKey, size: t.size, framing: t.framing, inspect: !!t.inspect, override: !!t.override, retryOnMismatch: !!t.retryOnMismatch };
  }
  const evidence = await runEvidence(projectId, ids);
  return createAnalyses(projectId, requestKey, ids.map((sourceId) => ({ sourceId, supporting: evidence(sourceId), references: o.references ?? "auto" })), then);
}

/** Settings carried by the analyses of one "Generate": what to make once every analysis of the group has finished. */
export interface ThenGenerate { group: string; size: string; framing: Framing; inspect: boolean; override: boolean; retryOnMismatch?: boolean; done?: boolean; batchId?: string | null; generated?: string[]; error?: string | null }

/** Called after each analysis finishes. When the last analysis of a "Generate" group is done, one generation run is
 *  created from the views whose analysis is valid and READY (or UNCERTAIN / INSUFFICIENT_SOURCE with the override
 *  chosen before sending). Invalid, failed or unknown analyses never generate. Nothing is retried. */
export async function afterAnalysis(projectId: string, group: string): Promise<void> {
  const { rows } = await pool.query<AnalysisRow>("SELECT * FROM studio_analyses WHERE project_id = $1 AND then_generate->>'group' = $2 ORDER BY created_at", [projectId, group]);
  if (!rows.length || rows.some((r) => r.status === "waiting" || r.status === "analyzing") || rows.some((r) => r.then_generate?.done)) return;
  const t = rows[0].then_generate!;
  const allowed = rows.filter((r) => r.status === "ready" && (gateStatus(r) === "READY" || t.override));
  let patch: Partial<ThenGenerate> = { done: true, batchId: null, generated: allowed.map((r) => r.source_id), error: null };
  if (!allowed.length) patch.error = "No view was generated: no analysis allowed it (see each view's analysis).";
  else {
    try {
      const b = await createEditBatch(projectId, `${group}-gen`, { analysisIds: allowed.map((r) => r.id), size: t.size, framing: t.framing, inspect: t.inspect, override: t.override, retryOnMismatch: !!t.retryOnMismatch });
      patch.batchId = b.batchId;
    } catch (e) {
      patch = { ...patch, generated: [], error: e instanceof StudioError ? e.message : "The images could not be started." };
    }
  }
  await pool.query("UPDATE studio_analyses SET then_generate = then_generate || $3::jsonb WHERE project_id = $1 AND then_generate->>'group' = $2", [projectId, group, JSON.stringify(patch)]);
}

async function createAnalyses(projectId: string, requestKey: string, list: AnalysisOptions[], then: ThenGenerate | null = null): Promise<{ ids: string[]; created: boolean }> {
  const p = await getProjectRow(projectId);
  if (!p) throw new StudioError("This project was not found.", 404);
  const keys = list.map((_, i) => (i ? `${requestKey}-${i}` : requestKey));
  const dup = await pool.query<{ id: string; project_id: string; request_key: string }>("SELECT id, project_id, request_key FROM studio_analyses WHERE request_key = ANY($1)", [keys]);
  if (dup.rows.length) {
    if (dup.rows.some((r) => r.project_id !== projectId)) throw new StudioError("This request was already used.", 409);
    return { ids: keys.map((k) => dup.rows.find((r) => r.request_key === k)?.id).filter((x): x is string => !!x), created: false };
  }
  const busy = await pool.query("SELECT 1 FROM studio_analyses WHERE project_id = $1 AND status IN ('waiting','analyzing') LIMIT 1", [projectId]);
  if (busy.rowCount) throw new StudioError("An analysis for this project is still running. Wait for it to finish.", 409);
  const plans = [];
  for (const o of list) {
    const plan = await planAnalysis(p, o);
    await assembleAnalysis(projectId, plan); // checks every request can be built before anything is queued
    plans.push(plan);
  }
  const ids = plans.map(() => crypto.randomUUID());
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    for (const [i, plan] of plans.entries()) {
      await c.query(`INSERT INTO studio_analyses (id, project_id, source_id, request_key, supporting_ids, reference_set, model, prompt_version, status, created_at, then_generate)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'waiting', now() + make_interval(secs => $9::int / 1000.0), $10)`,
        [ids[i], projectId, plan.target.id, keys[i], JSON.stringify(plan.supporting.map((s) => s.id)), JSON.stringify(plan.referenceSet), gemini.model, ANALYSIS_PROMPT_VERSION, i, then ? JSON.stringify(then) : null]);
    }
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    if ((e as { code?: string }).code === "23505") {
      const again = await pool.query<{ id: string; request_key: string }>("SELECT id, request_key FROM studio_analyses WHERE request_key = ANY($1)", [keys]);
      return { ids: keys.map((k) => again.rows.find((r) => r.request_key === k)?.id).filter((x): x is string => !!x), created: false };
    }
    throw e;
  } finally { c.release(); }
  kick();
  return { ids, created: true };
}

async function finishAnalysis(id: string, patch: Record<string, unknown>) {
  const keys = Object.keys(patch);
  const json = new Set(["report", "problems", "input", "usage"]);
  await pool.query(`UPDATE studio_analyses SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")}, finished_at = now() WHERE id = $1`, [id, ...keys.map((k) => (json.has(k) ? JSON.stringify(patch[k]) : patch[k]))]);
}

export async function processAnalysis(row: AnalysisRow): Promise<void> {
  try {
    const status = geminiStatus();
    if (!status.ready) return void (await finishAnalysis(row.id, { status: "failed", error: status.reason }));
    const { rows: all } = await pool.query<SourceRow>("SELECT * FROM studio_sources WHERE project_id = $1 ORDER BY position", [row.project_id]);
    const target = all.find((s) => s.id === row.source_id);
    if (!target) return void (await finishAnalysis(row.id, { status: "failed", error: "The target original is no longer stored. Nothing was sent." }));
    const supporting = row.supporting_ids.map((id) => all.find((s) => s.id === id)).filter((s): s is SourceRow => !!s);
    let req;
    try { req = await assembleAnalysis(row.project_id, { target, supporting, referenceSet: row.reference_set }); } catch (e) {
      return void (await finishAnalysis(row.id, { status: "failed", error: e instanceof StudioError ? e.message : `${(e as Error).message} Nothing was sent.` }));
    }
    await pool.query("UPDATE studio_analyses SET status = 'analyzing', input = $2, est_cost_usd = $3 WHERE id = $1",
      [row.id, JSON.stringify({ parts: req.parts, systemInstruction: sysInfo(ANALYSIS_PROMPT_VERSION, ANALYSIS_SYSTEM), prompt: req.call.prompt }), req.estimate.usd]);
    // One text request to the configured model. No retry, no other model.
    const res = await runtime.text({ apiKey: gemini.apiKey, ...req.call, model: row.model, timeoutMs: gemini.timeoutMs });
    if (res.kind === "failed" || res.kind === "unknown") return void (await finishAnalysis(row.id, { status: res.kind, error: res.message }));
    if (res.kind !== "text") return void (await finishAnalysis(row.id, { status: res.kind === "rejected" ? "rejected" : "failed", error: res.message, usage: res.usage }));
    const parsed = parseAnalysis(res.text, { supporting: req.ids.supporting, references: req.ids.references.map((r) => r.id), exactRefs: req.ids.exactRefs }, { category: req.category });
    await finishAnalysis(row.id, {
      status: parsed.ok ? "ready" : "invalid", final_status: parsed.report?.finalStatus ?? null, effective_status: parsed.effectiveStatus,
      report: parsed.report ? { ...parsed.report, notes: parsed.notes } : null, problems: parsed.problems, raw_text: res.text, usage: res.usage,
      response_id: res.responseId, model_version: res.modelVersion,
      error: parsed.ok ? (res.images ? "Gemini also returned an image, which was ignored." : null) : `This analysis cannot be used: ${(parsed.problems[0] ?? "it did not follow the required format").replace(/\.$/, "")}. Generate this view again.`,
    });
  } catch (e) {
    console.error("[studio] analysis:", (e as Error).message);
    await finishAnalysis(row.id, { status: "failed", error: "Something went wrong on the server during the analysis." }).catch(() => {});
  }
}

const unclearRegions = (a: AnalysisRow) => (a.report?.coverage ?? []).filter((c) => c.status === "INSUFFICIENT").map((c) => c.region);

/** Why an analysis cannot start a normal generation (null = it can). */
export function analysisBlocker(a: AnalysisRow): string | null {
  if (a.status !== "ready") return a.status === "invalid" ? `This analysis cannot be used: ${(a.problems?.[0] ?? "it did not follow the required format").replace(/\.$/, "")}. Generate this view again.` : "This analysis has not finished successfully.";
  if (gateStatus(a) === "READY") return null;
  const unclear = unclearRegions(a);
  return `${gateStatus(a) === "INSUFFICIENT_SOURCE" ? "Essential details are blurred or missing in every original" : "Important details remain ambiguous"}${unclear.length ? `: ${unclear.join(", ")}` : ""}. Add a clearer or closer detail frame showing ${unclear.length ? "that component" : "the unclear parts"} ("+ Add frames from the video"), select it with this view and analyze again, or generate an experimental image that is labelled with these limitations.`;
}

export function publicAnalysis(a: AnalysisRow) {
  return {
    id: a.id, sourceId: a.source_id, supportingIds: a.supporting_ids, references: publicReferences(a.reference_set), status: a.status,
    finalStatus: a.final_status, effectiveStatus: gateStatus(a), unresolved: unclearRegions(a), report: a.report, problems: a.problems ?? [], rawText: a.raw_text, error: a.error,
    blocker: a.status === "ready" || a.status === "invalid" ? analysisBlocker(a) : null,
    run: a.then_generate ? { group: a.then_generate.group, done: !!a.then_generate.done, batchId: a.then_generate.batchId ?? null, generated: (a.then_generate.generated ?? []).includes(a.source_id), error: a.then_generate.error ?? null, override: a.then_generate.override } : null, parts: a.input?.parts ?? null, systemInstruction: a.input?.systemInstruction ?? null,
    model: a.model, modelVersion: a.model_version, promptVersion: a.prompt_version, estCostUsd: a.est_cost_usd === null ? null : Number(a.est_cost_usd),
    costFromUsageUsd: textCostFromUsage(a.usage), usage: usageSummary(a.usage), createdAt: a.created_at.getTime(), finishedAt: a.finished_at?.getTime() ?? null,
  };
}

// ---- generation from an analysis --------------------------------------------------------------------------

export interface EditOptions { analysisIds: string[]; override?: boolean; inspect?: boolean; size?: string; framing?: string; retryOnMismatch?: boolean }

async function loadAnalyses(projectId: string, ids: string[]): Promise<AnalysisRow[]> {
  const uniq = [...new Set(ids)];
  if (!uniq.length) throw new StudioError("Analyze a view first, then generate from that analysis.", 400);
  if (uniq.length > gemini.maxOutputs) throw new StudioError(`At most ${gemini.maxOutputs} images per run.`, 400);
  const { rows } = await pool.query<AnalysisRow>("SELECT * FROM studio_analyses WHERE project_id = $1 AND id = ANY($2)", [projectId, uniq]);
  if (rows.length !== uniq.length) throw new StudioError("One of the analyses is not part of this project.", 400);
  return uniq.map((id) => rows.find((r) => r.id === id)!);
}

/** Generation needs a valid analysis per target. UNCERTAIN / INSUFFICIENT_SOURCE need an explicit override, and the
 *  image is then labelled experimental. An invalid analysis can never be used. */
export async function planGeneration(projectId: string, o: EditOptions) {
  const p = await getProjectRow(projectId);
  if (!p) throw new StudioError("This project was not found.", 404);
  const size = o.size ?? gemini.imageSize;
  if (!editSizes().includes(size)) throw new StudioError(`Use one of these output sizes: ${editSizes().join(", ")}.`, 400);
  const framing = (o.framing ?? DEFAULT_FRAMING) as Framing;
  if (!FRAMING_MODES.includes(framing)) throw new StudioError(`Use one of these framing modes: ${FRAMING_MODES.join(", ")}.`, 400);
  const analyses = await loadAnalyses(projectId, o.analysisIds);
  for (const a of analyses) {
    if (a.status !== "ready") throw new StudioError(analysisBlocker(a)!, 409);
    if (gateStatus(a) !== "READY" && !o.override) throw new StudioError(analysisBlocker(a)!, 409);
  }
  const { rows: all } = await pool.query<SourceRow>("SELECT * FROM studio_sources WHERE project_id = $1 ORDER BY position", [projectId]);
  const targets = analyses.map((a) => all.find((s) => s.id === a.source_id));
  if (targets.some((t) => !t)) throw new StudioError("An analysed original is no longer stored.", 409);
  const settings: EditSettings = {
    mode: "edit", category: p.category, size, aspect: gemini.aspectRatio, labels: targets.map((t, i) => t!.label || `View ${i + 1}`),
    supporting: analyses.map((a) => a.supporting_ids), analysisIds: analyses.map((a) => a.id), framing, retryOnMismatch: !!o.retryOnMismatch,
  };
  return { p, analyses, targets: targets as SourceRow[], settings, all };
}

export async function createEditBatch(projectId: string, requestKey: string, o: EditOptions): Promise<{ batchId: string; created: boolean }> {
  const { analyses, targets, settings } = await planGeneration(projectId, o);
  const full = { ...settings, metal: "original", gem: "original", background: "white-studio", pair: false, count: targets.length } as unknown as StudioSettings;
  return createBatch(projectId, requestKey, full, targets.map((_, i) => `shot${i + 1}` as View), targets.map((t) => t.id),
    analyses.map((a) => ({ referenceSet: a.reference_set, analysisId: a.id, override: gateStatus(a) !== "READY", inspectAfter: o.inspect !== false })));
}

export const CLEANED_NOTE = "In this copy most of the floor reflection has already been painted out in the surface's own colour, along a straight horizontal line. Some reflection can remain at the ends and inside openings, and a flat lower edge is a trace of this step, not the shape of the jewelry.";

/** The same for a loop cleaned along its own curves (studio-loop.ts). */
export const LOOP_NOTE = {
  both: "In this copy the floor reflection has already been painted out completely, both beneath the front row and inside the loop. Every row, link and clasp part still visible is real jewelry; the dark areas beneath the piece and inside the loop are empty. Thin broken traces right along the edges of the rows are left over from this step and are not jewelry.",
  front: "In this copy the floor reflection beneath the front row has already been painted out: the lowest row still visible is the real front row, and the dark area beneath it is empty. Inside the loop, beneath the rear row, some reflection can remain.",
} as const;

/** The floor-reflection handling for one target: the analysis's contact line, and a copy of the frame with the
 *  reflection painted out only when a local mirror measurement finds the same contact line (two independent
 *  judgements). Local only; the stored original is not changed. */
export async function reflectionFor(projectId: string, target: SourceRow, analysis: AnalysisRow): Promise<{ reflection: ReflectionRecord; cleaned: Buffer | null }> {
  const contactLine = analysis.report?.contactLine;
  const handling = analysis.report?.reflectionHandling;
  let det: Awaited<ReturnType<typeof detectReflection>> | null = null, frame: Buffer | null = null;
  try { frame = fs.readFileSync(path.join(studioDir(projectId), target.file)); det = await detectReflection(frame); } catch (e) { console.error("[studio] reflection map:", (e as Error).message); }
  const agreement = handling === "NONE_VISIBLE" ? "model_none" : contactAgreement(typeof contactLine === "number" ? contactLine : null, det?.map ?? null);
  // A loop on the floor (bracelet) meets it along two curves, which one straight line cannot follow. Same rule: painted
  // only when the analysis also sees a reflection there.
  if (frame && handling !== "NONE_VISIBLE" && typeof contactLine === "number") {
    try {
      const { map } = await detectLoop(frame);
      if (map && loopAgrees(contactLine, map)) {
        const r = await removeLoopReflection(frame, map);
        return {
          cleaned: r.buffer,
          reflection: {
            contactLine, agreement: "agree", mapAttached: false, inputCleaned: true, loop: map.rear ? "both" : "front", painted: r.painted, mapVersion: LOOP_MAP_VERSION,
            detector: { score: map.frontScore, contactY: Math.round((Math.max(...map.front) / map.height) * 1000) / 1000, dim: map.dim, share: Math.round((r.painted / (map.width * map.height)) * 10_000) / 10_000, reason: null },
          },
        };
      }
    } catch (e) { console.error("[studio] loop reflection:", (e as Error).message); }
  }
  const removed = agreement === "agree" && det?.map && frame ? await removeReflection(frame, det.map) : null;
  return {
    cleaned: removed?.buffer ?? null,
    reflection: {
      contactLine, agreement, mapAttached: false, inputCleaned: !!removed, painted: removed?.painted ?? 0, mapVersion: REFLECTION_MAP_VERSION,
      detector: det ? { score: det.score, contactY: det.contactY, dim: det.map?.dim ?? null, share: det.map ? Math.round(det.map.share * 10_000) / 10_000 : null, reason: det.reason } : null,
    },
  };
}

export interface EditRequest { call: { model: string; system: string; prompt: string; refs: RefImage[]; imageSize: string; aspectRatio: string }; parts: SentPart[]; input: EditInput }

/** The exact generation request: the same labelled originals as the analysis, the v6 system instruction, the v6
 *  per-image text with the focus objective and the saved analysis. Used for sending and for the preview. */
export async function assembleEdit(projectId: string, o: { model: string; size: string; aspect: string; target: SourceRow; label: string; supporting: SourceRow[]; referenceSet: ReferenceSet | null; analysis: AnalysisRow; override: boolean; framing: Framing; category?: Category }): Promise<EditRequest> {
  // Only the selected frame is attached. Other frames and references show the piece in other poses, and an image
  // model blends poses from everything it is given; what they clarified reaches generation as the analysis text.
  // The target is described exactly as in its analysis and inspection (the source's own label).
  const a = await assembleImages(projectId, { target: o.target, label: o.target.label ?? "", supporting: [], referenceSet: null, extra: 1 });
  const { reflection, cleaned } = await reflectionFor(projectId, o.target, o.analysis);
  const refs = [...a.refs], parts = [...a.parts];
  let targetInput = a.target.input;
  if (cleaned) {
    // The image model copies pixels from what it is given: a sharp, complete reflection survives any instruction. When
    // the analysis and the measurement agree, the copy sent has the reflection painted out in the surface's colour.
    const label = `${refs[0].label} ${reflection.loop ? LOOP_NOTE[reflection.loop] : CLEANED_NOTE}`;
    refs[0] = { mime: "image/png", data: cleaned, label };
    parts[0] = { ...parts[0], label, mime: "image/png", bytes: cleaned.length, sha256: sha(cleaned), sent: "png-reflection-removed" };
    targetInput = { ...targetInput, sentMime: "image/png", bytes: cleaned.length, sha256: sha(cleaned), sent: "png-reflection-removed" };
  }
  const system = EDIT_SYSTEM;
  // When the frame was cleaned, state the measured line (pixel-precise) rather than the analysis's rounded estimate.
  const line = cleaned && reflection.detector?.contactY != null ? Math.round(reflection.detector.contactY * 100) : reflection.contactLine;
  const brief: ReflectionBrief = { contactLine: line, realNearFloor: o.analysis.report?.realNearFloor, cleaned: !!cleaned, loop: reflection.loop };
  // Stated only when the whole lower reflection is gone: measured with part of it, the proportion would ask for it back.
  const aspect = cleaned && reflection.loop ? await pieceAspect(cleaned, null) : null;
  const prompt = buildEditPrompt(o.analysis.raw_text ?? "", o.framing, o.category, unclearRegions(o.analysis), brief, aspect);
  return {
    // The output size goes in generationConfig.imageConfig (imageSize "2K" = native 2048 px on the long side for 1:1),
    // not only in the text.
    call: { model: o.model, system, prompt, refs, imageSize: o.size, aspectRatio: o.aspect },
    parts,
    input: { ...targetInput, supporting: [], parts, systemInstruction: sysInfo(EDIT_PROMPT_VERSION, system), prompt,
      analysisEvidence: { supporting: o.supporting.map((s) => s.id), references: o.referenceSet?.refs.length ?? 0, attached: false },
      analysisId: o.analysis.id, analysisStatus: gateStatus(o.analysis), unresolved: unclearRegions(o.analysis), override: o.override, framing: o.framing, reflection },
  };
}

/** What a request contains, for people: no image data, no key. */
export function describeEdit(req: EditRequest, est = estimate(req.parts.length - 1, req.call.imageSize, req.call.prompt.length + req.call.system.length + req.parts.reduce((n, p) => n + p.label.length, 0))) {
  const body = buildBody(req.call.prompt, [], req.call.imageSize, req.call.aspectRatio, req.call.system);
  const count = (r: SentPart["role"]) => req.parts.filter((p) => p.role === r).length;
  return {
    endpoint: `models/${req.call.model}:generateContent`, model: req.call.model, promptVersion: EDIT_PROMPT_VERSION, framing: req.input.framing ?? null,
    systemInstruction: { sentAs: "systemInstruction", ...req.input.systemInstruction!, firstLine: req.call.system.split("\n")[0] },
    prompt: req.call.prompt, generationConfig: body.generationConfig, requested: { size: req.call.imageSize, aspect: req.call.aspectRatio, pixels: SIZE_PIXELS[req.call.imageSize] ?? null },
    images: { total: req.parts.length, target: count("target"), supporting: count("supporting"), inventory: count("inventory"), reflectionMap: count("mask"), modelLimit: MODEL_IMAGE_LIMIT },
    reflection: req.input.reflection ?? null,
    parts: req.parts, bytes: req.parts.reduce((n, p) => n + p.bytes, 0), estimate: est, paidRequests: 1, retries: 0,
  };
}

// ---- Stage C: result inspection ---------------------------------------------------------------------------

export interface Inspection {
  status: "waiting" | "inspecting" | "ready" | "invalid" | "failed" | "rejected" | "unknown";
  verdict?: Verdict | null; report?: InspectionReport | null; problems?: string[]; raw?: string | null; error?: string | null;
  usage?: unknown; estCostUsd?: number | null; model?: string; modelVersion?: string | null; promptVersion?: string; parts?: SentPart[];
  requestedAt?: string; finishedAt?: string | null; cropsNote?: string | null;
}

/** Explicit (or opted-in at generation) inspection of one ready image. Never changes the review status. */
export async function requestInspection(imageId: string): Promise<{ projectId: string }> {
  const { rows: [img] } = await pool.query<ImageRow & { project_id: string }>("SELECT i.*, b.project_id FROM studio_images i JOIN studio_batches b ON b.id = i.batch_id WHERE i.id = $1", [imageId]);
  if (!img) throw new StudioError("Image not found.", 404);
  if (img.status !== "ready" || !img.file) throw new StudioError("Only a returned image can be inspected.", 409);
  if (!img.input?.parts) throw new StudioError("This older image has no record of its original evidence, so it cannot be inspected.", 409);
  if (img.inspection && ["waiting", "inspecting"].includes(img.inspection.status)) throw new StudioError("This image is already being inspected.", 409);
  if (!geminiStatus().ready) throw new StudioError(geminiStatus().reason!, 503);
  await setInspection(imageId, { status: "waiting", requestedAt: new Date().toISOString() });
  kick();
  return { projectId: img.project_id };
}

/** The exact Stage C request: the same originals (T, S1…) and the generated result (G). No inventory references. */
export async function assembleInspection(projectId: string, img: ImageRow) {
  const { rows: all } = await pool.query<SourceRow>("SELECT * FROM studio_sources WHERE project_id = $1 ORDER BY position", [projectId]);
  const target = all.find((s) => s.id === img.input!.sourceId);
  if (!target) throw new StudioError("The target original is no longer stored.", 409);
  // The originals the analysis used (generation attaches only the target; inspection still compares with all of them).
  const ids = img.input!.analysisEvidence?.supporting ?? (img.input!.supporting ?? []).map((p) => p.sourceId);
  const supporting = ids.map((id) => all.find((s) => s.id === id)).filter((s): s is SourceRow => !!s);
  // The originals always go first and in full; crops only use the room that is left.
  const a = await assembleImages(projectId, { target, label: target.label ?? "", supporting, referenceSet: null, extra: 1 });
  const stored = fs.readFileSync(path.join(studioDir(projectId), img.file!));
  const meta = await sharp(stored).metadata();
  const W = meta.width ?? 0, H = meta.height ?? 0;
  const reencode = stored.length > MAX_INLINE_BYTES;
  const data = reencode ? await sharp(stored).webp({ lossless: true }).toBuffer() : stored;
  const mime = reencode ? "image/webp" : (img.mime ?? "image/png");
  let used = a.refs.reduce((n, r) => n + r.data.length, 0) + data.length;
  if (used > MAX_REQUEST_IMAGE_BYTES) throw new StudioError("The originals and the result are too large for one inspection request.", 400);
  const g: SentPart = { id: "G", role: "generated", label: GENERATED_LABEL, imageId: img.id, mime, width: W || null, height: H || null, bytes: data.length, sha256: sha(data), sent: reencode ? "webp-lossless" : "original-bytes" };
  // Region crops of the stored result at native pixels, within the image-count and size limits.
  const room = Math.min(INSPECTION_MAX_CROPS, MODEL_IMAGE_LIMIT - a.refs.length - 1);
  const boxes = planCrops((await contentBounds(stored)).box, W, H, room);
  const cut = await cutCrops(stored, boxes);
  const crops: { part: SentPart; ref: RefImage }[] = [];
  for (const [i, c] of boxes.entries()) {
    if (used + cut[i].length > MAX_REQUEST_IMAGE_BYTES) break;
    used += cut[i].length;
    crops.push({ part: { id: `G${i + 1}`, role: "crop", label: "", crop: c, imageId: img.id, mime: "image/png", width: c.width, height: c.height, bytes: cut[i].length, sha256: sha(cut[i]), sent: "png-crop-native" }, ref: { mime: "image/png", data: cut[i], label: "" } });
  }
  for (const [i, c] of crops.entries()) c.part.label = c.ref.label = cropLabel(i + 1, crops.length, c.part.crop!, W, H);
  const cropsNote = crops.length === boxes.length ? (boxes.length ? null : "No room for detail crops within the model's image limit; the whole result is sent.")
    : `Only ${crops.length} of ${boxes.length} detail crops fit the request-size limit; the originals and the whole result are always sent.`;
  let analysisText = "", report: AnalysisReport | null = null;
  if (img.analysis_id) {
    const r = (await pool.query<{ raw_text: string | null; report: AnalysisReport | null }>("SELECT raw_text, report FROM studio_analyses WHERE id = $1", [img.analysis_id])).rows[0];
    analysisText = r?.raw_text ?? ""; report = r?.report ?? null;
  }
  const category = (await getProjectRow(projectId))?.category ?? "other";
  const reflection: ReflectionBrief = { contactLine: report?.reflectionHandling === "NONE_VISIBLE" ? null : report?.contactLine, realNearFloor: report?.realNearFloor };
  const outline = (img.background as { outline?: OutlineCheck | null } | null)?.outline;
  const prompt = buildInspectionRequest(a.ids, analysisText, { framing: img.input?.framing ?? null, crops: crops.length, category, reflection, shape: outline && !outline.ok ? outline : null });
  const refs = [...a.refs, { mime, data, label: GENERATED_LABEL }, ...crops.map((c) => c.ref)];
  const parts = [...a.parts, g, ...crops.map((c) => c.part)];
  return { call: { model: gemini.model, system: INSPECTION_SYSTEM, prompt, refs }, parts, cropsNote, category,
    estimate: textEstimate(refs.length, INSPECTION_SYSTEM.length + prompt.length + parts.reduce((n, x) => n + x.label.length, 0), "inspection") };
}

async function setInspection(id: string, ins: Inspection) { await pool.query("UPDATE studio_images SET inspection = $2 WHERE id = $1", [id, JSON.stringify(ins)]); }

export async function processInspection(img: ImageRow & { project_id: string }): Promise<void> {
  const base: Inspection = { status: "inspecting", requestedAt: img.inspection?.requestedAt, model: gemini.model, promptVersion: INSPECTION_PROMPT_VERSION };
  try {
    let req;
    try { req = await assembleInspection(img.project_id, img); } catch (e) {
      return void (await setInspection(img.id, { ...base, status: "failed", error: e instanceof StudioError ? e.message : "The inspection request could not be built. Nothing was sent.", finishedAt: new Date().toISOString() }));
    }
    await setInspection(img.id, { ...base, parts: req.parts, estCostUsd: req.estimate.usd, cropsNote: req.cropsNote });
    // One text request to the configured model. No retry; the result's review status is never touched.
    const res = await runtime.text({ apiKey: gemini.apiKey, ...req.call, timeoutMs: gemini.timeoutMs });
    const done: Inspection = { ...base, parts: req.parts, estCostUsd: req.estimate.usd, cropsNote: req.cropsNote, finishedAt: new Date().toISOString() };
    if (res.kind === "failed" || res.kind === "unknown") return void (await setInspection(img.id, { ...done, status: res.kind, error: res.message }));
    if (res.kind !== "text") return void (await setInspection(img.id, { ...done, status: res.kind === "rejected" ? "rejected" : "failed", error: res.message, usage: res.usage }));
    const parsed = parseInspection(res.text, req.category);
    await setInspection(img.id, { ...done, status: parsed.ok ? "ready" : "invalid", verdict: parsed.report?.verdict ?? null, report: parsed.report, problems: parsed.problems, raw: res.text, usage: res.usage, modelVersion: res.modelVersion,
      error: parsed.ok ? null : "The inspection did not follow the required format; read the raw answer or inspect again." });
  } catch (e) {
    console.error("[studio] inspection:", (e as Error).message);
    await setInspection(img.id, { ...base, status: "failed", error: "Something went wrong on the server during the inspection.", finishedAt: new Date().toISOString() }).catch(() => {});
  }
}

export function publicInspection(ins: Inspection | null) {
  if (!ins) return null;
  return { status: ins.status, verdict: ins.verdict ?? null, report: ins.report ?? null, problems: ins.problems ?? [], raw: ins.raw ?? null, error: ins.error ?? null,
    estCostUsd: ins.estCostUsd ?? null, costFromUsageUsd: textCostFromUsage(ins.usage), model: ins.model ?? null, modelVersion: ins.modelVersion ?? null, promptVersion: ins.promptVersion ?? null,
    parts: ins.parts ?? null, cropsNote: ins.cropsNote ?? null, finishedAt: ins.finishedAt ?? null };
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

/** All inline images of one request together (base64 adds a third; Google's inline request limit is 20 MB). */
export const MAX_REQUEST_IMAGE_BYTES = 14 * 1024 * 1024;
const RASTER = /^image\/(png|jpeg|webp)$/;

/** Loads the references of an edit as labelled raster images. Never a GLB: only stored photos and PNG renders,
 *  each checked against its recorded sha256 and its actual bytes. Photos are reduced to 2048 px at most. */
export async function referenceImages(rs: ReferenceSet | null): Promise<(RefImage & { part: SentPart })[]> {
  if (!rs || rs.mode !== "reference-assisted") return [];
  const out: (RefImage & { part: SentPart })[] = [];
  for (const [i, r] of rs.refs.entries()) {
    if (!RASTER.test(r.mime) || /\.(glb|gltf)$/i.test(r.file)) throw new Error("A reference is not a raster image.");
    const file = invPath(r.file);
    if (!fs.existsSync(file)) throw new Error(`Reference ${i + 1} is no longer stored.`);
    const stored = fs.readFileSync(file);
    if (crypto.createHash("sha256").update(stored).digest("hex") !== r.sha256) throw new Error(`Reference ${i + 1} changed since it was chosen.`);
    const meta = await sharp(stored).metadata();
    if (!meta.width || !["png", "jpeg", "webp"].includes(meta.format ?? "")) throw new Error(`Reference ${i + 1} is not a readable image.`);
    const big = Math.max(meta.width, meta.height ?? 0) > 2048 || stored.length > 3 * 1024 * 1024;
    const data = big ? await sharp(stored).resize(2048, 2048, { fit: "inside", withoutEnlargement: true }).flatten({ background: "#ffffff" }).jpeg({ quality: 92 }).toBuffer() : stored;
    const label = referenceLabel(r, i + 1, rs.refs.length);
    const mime = big ? "image/jpeg" : `image/${meta.format}`;
    const sm = big ? await sharp(data).metadata() : meta;
    out.push({ mime, data, label, part: { role: "inventory", label, refId: r.id, refRole: r.role, refKind: r.kind, productCode: r.productCode, mime, width: sm.width ?? null, height: sm.height ?? null, bytes: data.length, sha256: sha(data), sent: big ? "jpeg-q92-2048" : "original-bytes" } });
  }
  return out;
}

/** Largest image sent inline: base64 makes it about 16 MB, inside Google's 20 MB inline request limit. */
export const MAX_INLINE_BYTES = 12 * 1024 * 1024;

/** The selected original at its own size: the stored bytes unchanged (video frames are lossless PNG). Only a file
 *  too large to send inline is re-encoded, losslessly where that fits, and never resized or enlarged. */
export async function originalRef(src: { id: string; file: string; mime: string; width: number | null; height: number | null; video_time: number | null; label: string | null }, dir: string, label: string): Promise<{ ref: RefImage; input: EditInput }> {
  const full = path.join(dir, src.file);
  const stored = fs.readFileSync(full);
  const meta = await sharp(stored).metadata();
  let data: Buffer = stored, mime = src.mime, sent: EditInput["sent"] = "original-bytes";
  if (stored.length > MAX_INLINE_BYTES) {
    const tries: [EditInput["sent"], string, () => Promise<Buffer>][] = [
      ["png", "image/png", () => sharp(stored).png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer()],
      ["webp-lossless", "image/webp", () => sharp(stored).webp({ lossless: true, effort: 6 }).toBuffer()],
      ["jpeg-q95", "image/jpeg", () => sharp(stored).flatten({ background: "#ffffff" }).jpeg({ quality: 95, chromaSubsampling: "4:4:4" }).toBuffer()],
    ];
    for (const [kind, type, make] of tries) {
      data = await make(); mime = type; sent = kind;
      if (data.length <= MAX_INLINE_BYTES) break;
    }
    if (data.length > MAX_INLINE_BYTES) throw new StudioError("This original is too large to send in one request, even re-encoded. Use a smaller photo.", 400);
  }
  const sentMeta = sent === "original-bytes" ? meta : await sharp(data).metadata();
  const ref = { mime, data, label: targetLabel({ label, sourceId: src.id, width: meta.width ?? src.width, height: meta.height ?? src.height, videoTime: src.video_time }) };
  return {
    ref,
    input: {
      sourceId: src.id, label: src.label, videoTime: src.video_time, file: src.file, width: meta.width ?? src.width, height: meta.height ?? src.height, mime: src.mime,
      sentWidth: sentMeta.width ?? 0, sentHeight: sentMeta.height ?? 0, sentMime: mime, bytes: data.length, sha256: crypto.createHash("sha256").update(data).digest("hex"), sent,
    },
  };
}

async function finish(id: string, patch: Record<string, unknown>) {
  const keys = Object.keys(patch);
  await pool.query(`UPDATE studio_images SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")}, finished_at = now() WHERE id = $1`,
    [id, ...keys.map((k) => (k === "usage" || k === "background" || k === "requested" || k === "input" ? JSON.stringify(patch[k]) : patch[k]))]);
}

/** Checks and stores what Gemini returned for one image row. */
async function saveOutcome(img: ImageRow, dir: string, out: GeminiOutcome, input?: EditInput): Promise<void> {
  if (out.kind === "failed" || out.kind === "unknown") return void (await finish(img.id, { status: out.kind, error: out.message }));
  if (out.kind !== "image") return void (await finish(img.id, { status: out.kind === "rejected" ? "rejected" : "failed", error: out.message, note: out.note, usage: out.usage }));
  await pool.query("UPDATE studio_images SET status = 'saving' WHERE id = $1", [img.id]);
  let checked;
  try {
    checked = await checkImage(out.data);
  } catch (e) {
    return void (await finish(img.id, { status: "failed", error: (e as Error).message, note: out.note, usage: out.usage }));
  }
  fs.mkdirSync(dir, { recursive: true });
  // The model's own bytes are always kept. The delivered result has its backdrop set to exactly #FFFFFF by an even
  // white-point lift (lossless PNG, recorded with its gain); if the backdrop is not near white it is the model's output unchanged.
  let white: WhiteResult | null = null;
  try { white = await whitenBackground(checked.buffer, input?.singleCall === true); } catch (e) { console.error("[studio] white background:", (e as Error).message); }
  // When the step changes nothing, the delivered file is the model's file.
  const modelFile = white?.applied ? `${img.id}.model.${checked.ext}` : `${img.id}.${checked.ext}`;
  if (white?.applied) writeAtomic(path.join(dir, modelFile), checked.buffer);
  const delivered = white?.applied && white.buffer ? { file: `${img.id}.png`, mime: "image/png", data: white.buffer } : { file: `${img.id}.${checked.ext}`, mime: checked.mime, data: checked.buffer };
  writeAtomic(path.join(dir, delivered.file), delivered.data);
  // Local outline check against the target frame (the piece above the contact line): a warning, never a decision.
  let outline: OutlineCheck | null = null;
  if (input?.file && fs.existsSync(path.join(dir, input.file))) {
    // The measured line is pixel-precise; the analysis's is a rounded estimate that can cut into the piece.
    const r = input.reflection;
    const cut = r?.agreement === "agree" && r.detector?.contactY != null ? r.detector.contactY : typeof r?.contactLine === "number" ? r.contactLine / 100 : null;
    // A loop is compared with its cleaned copy: a straight cut would leave part of the reflected row in the frame's outline.
    const clean = r?.loop && r.inputFile && fs.existsSync(path.join(dir, r.inputFile)) ? r.inputFile : null;
    try { outline = await compareOutline(fs.readFileSync(path.join(dir, clean ?? input.file)), delivered.data, clean ? null : cut); } catch (e) { console.error("[studio] outline check:", (e as Error).message); }
  }
  const pure: PureWhite = { applied: !!white?.applied, share: white ? Math.round(white.share * 1000) / 1000 : 0, changed: white?.changed ?? 0, gain: white?.gain ?? 1, bands: white?.bands ?? [], dirtyEdges: white?.dirtyEdges ?? [], edgeBefore: white?.edgeBefore ?? null,
    reason: white ? white.reason : "The background step could not run; the model's output is delivered unchanged.", modelFile, modelMime: checked.mime, step: WHITE_STEP };
  await finish(img.id, {
    status: "ready", error: null, file: delivered.file, mime: delivered.mime, width: checked.width, height: checked.height, bytes: delivered.data.length,
    response_id: out.responseId ?? null, model_version: out.modelVersion ?? null,
    background: { ...checked.background, white: (pure.applied || checked.background.white) && !(pure.dirtyEdges ?? []).length, pure, outline }, usage: out.usage, note: out.images > 1 ? `${out.note ?? ""} (Gemini returned ${out.images} images; the first was kept.)`.trim() : out.note,
  });
}

export async function processImage(img: ImageRow): Promise<void> {
  const { rows: [b] } = await pool.query<BatchRow>("SELECT * FROM studio_batches WHERE id = $1", [img.batch_id]);
  const dir = studioDir(b.project_id);
  try {
    const status = geminiStatus();
    if (!status.ready) return void (await finish(img.id, { status: "failed", error: status.reason }));
    if (isShot(img.view)) {
      // Editing: one original is the TARGET FRAME; the same view comes back on white. Never another AI image as input.
      const idx = Number(img.view.slice(4)) - 1;
      const { rows: all } = await pool.query<SourceRow>("SELECT * FROM studio_sources WHERE project_id = $1 ORDER BY position", [b.project_id]);
      const src = all.find((s) => s.id === b.source_ids[idx]);
      if (!src || !fs.existsSync(path.join(dir, src.file))) return void (await finish(img.id, { status: "failed", error: "That original image is no longer stored. Nothing was sent." }));
      const set = b.settings as unknown as EditSettings;
      const requested = { size: set.size, aspect: set.aspect };
      const label = set.labels?.[idx] ?? src.label ?? "";
      // One generation request. Old batches can also be explicitly regenerated without rerunning their analysis.
      const supporting = (set.supporting?.[idx] ?? supportingFor(all, src).map((s) => s.id)).map((id) => all.find((s) => s.id === id)).filter((s): s is SourceRow => !!s);
      let req: EditRequest;
      // Runs made before framing modes existed kept the original framing; a regeneration repeats that.
      const framing: Framing = set.framing ?? "preserve";
      try { req = await assembleSingleCall(b.project_id, { model: img.model, size: set.size, aspect: set.aspect, target: src, label, supporting, referenceSet: img.reference_set, framing, category: set.category }); } catch (e) {
        return void (await finish(img.id, { status: "failed", source_id: src.id, error: e instanceof StudioError ? e.message : `${(e as Error).message} Nothing was sent.` }));
      }
      const prev = (await pool.query<{ id: string }>("SELECT id FROM studio_images WHERE background->'retry'->>'imageId' = $1", [img.id])).rows[0];
      if (prev) req.input.autoRetryOf = prev.id;
      // The copy of the target actually sent, when the floor reflection was painted out of it (the original is kept).
      if (req.input.reflection?.inputCleaned) {
        const inputFile = `${img.id}.input.png`;
        writeAtomic(path.join(dir, inputFile), req.call.refs[0].data);
        req.input.reflection.inputFile = inputFile;
      }
      // Recorded before sending, so even an unclear outcome shows exactly what went out.
      await pool.query("UPDATE studio_images SET source_id = $2, requested = $3, est_cost_usd = $4, input = $5 WHERE id = $1",
        [img.id, src.id, JSON.stringify(requested), describeEdit(req).estimate.perImageUsd, JSON.stringify(req.input)]);
      // One image request, the v6 system instruction. No retry, no fallback model.
      const res = await runtime.generate({ apiKey: gemini.apiKey, ...req.call, timeoutMs: gemini.timeoutMs });
      await saveOutcome(img, dir, res, req.input);
      // No follow-up inspection, mismatch retry or fallback; explicit regeneration is a new paid action.
      return;
    }
    const { rows: sources } = await pool.query<SourceRow>("SELECT * FROM studio_sources WHERE id = ANY($1)", [b.source_ids]);
    const ordered = b.source_ids.map((id) => sources.find((s) => s.id === id)).filter((s): s is SourceRow => !!s && fs.existsSync(path.join(dir, s.file)));
    if (!ordered.length) return void (await finish(img.id, { status: "failed", error: "The reference photos are no longer stored." }));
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
    const out = await runtime.generate({ apiKey: gemini.apiKey, model: gemini.model, prompt, refs, imageSize: gemini.imageSize, timeoutMs: gemini.timeoutMs });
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
    while (inFlight.size < gemini.concurrency) {
      const { rows: [img] } = await pool.query<ImageRow>(`
        UPDATE studio_images SET status = 'generating', started_at = now()
        WHERE id = (SELECT id FROM studio_images WHERE status = 'waiting' ORDER BY created_at, view LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING *`);
      if (!img) break;
      inFlight.add(img.id);
      void processImage(img).finally(() => { inFlight.delete(img.id); kick(); });
    }
    // Single-call mode never drains the historical text-analysis or inspection queues.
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
    const { rowCount } = await pool.query(`SELECT 1 FROM studio_images WHERE status = ANY($1) OR inspection->>'status' IN ('waiting','inspecting')
      UNION ALL SELECT 1 FROM studio_analyses WHERE status IN ('waiting','analyzing') LIMIT 1`, [ACTIVE]);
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
  await pool.query(`UPDATE studio_analyses SET status = 'unknown', finished_at = now(),
    error = 'The server restarted during this analysis. Google may have processed (and charged) it; it was not resent.' WHERE status = 'analyzing'
    `);
  // Retain history but do not turn old analysis queues into unexpected paid requests on restart.
  await pool.query(`UPDATE studio_analyses SET status = 'failed', finished_at = now(),
    error = 'Not sent: separate analysis is disabled in single-call generation mode.' WHERE status = 'waiting'`);
  await pool.query(`UPDATE studio_analyses SET then_generate = then_generate || jsonb_build_object('done', true, 'error',
    'Single-call mode: select the originals and generate again.') WHERE then_generate IS NOT NULL AND COALESCE((then_generate->>'done')::boolean, false) = false`);
  await pool.query(`UPDATE studio_images SET inspection = inspection || jsonb_build_object('status', 'failed', 'error',
    'Not sent: paid inspection is disabled in single-call generation mode.') WHERE inspection->>'status' = 'waiting'`);
  await pool.query(`UPDATE studio_images SET inspection = inspection || jsonb_build_object('status', 'unknown', 'error',
    'The server restarted during this inspection. Google may have processed (and charged) it; it was not resent.') WHERE inspection->>'status' = 'inspecting'`);
  timer ??= setInterval(() => void tick(), 3000);
  kick();
}

export function stopStudioRunner() { if (timer) clearInterval(timer); timer = null; }
