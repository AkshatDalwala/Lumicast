// Conversion lifecycle: store the photos → create one Meshy task → poll it in the background →
// download the finished model files so they stay available after Meshy's links expire.
import crypto from "node:crypto";
import fs from "node:fs";
import { once } from "node:events";
import path from "node:path";
import { config } from "./config.ts";
import { ACTIVE, getConversion, pool, settings, updateConversion, type ConversionRow } from "./db.ts";
import { createTask, getTask, MeshyError, type ConversionOptions, type Endpoint } from "./meshy.ts";
import { checkGlb } from "./glb-check.ts";
import { glbTo3dmInWorker } from "./to3dm.ts";

export const filesDir = (id: string) => path.join(config.dataDir, "conversions", id);

export interface UploadedImage { buffer: Buffer; mimetype: string; originalname: string }

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/** Checks the file's first bytes so a renamed non-image is rejected before it costs anything. */
export function sniffImage(buf: Buffer): string | null {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length > 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}

/** The download formats offered on the website. */
export const DOWNLOADS = ["glb", "3dm"] as const;

export function toPublic(r: ConversionRow) {
  const files = r.files;
  const inputs = r.inputs;
  const url = (name: string) => `/files/${r.id}/${name}`;
  return {
    id: r.id,
    name: r.name,
    createdAt: r.created_at.getTime(),
    finishedAt: r.finished_at?.getTime() ?? null,
    status: r.status,
    progress: r.progress,
    queuePosition: r.queue_position,
    imageCount: r.image_count,
    // Only the detail level goes to the website; the provider's model name stays on the server.
    options: { detail: r.options.detail },
    credits: r.credits,
    error: r.error,
    inputs: inputs.map(url),
    thumbnail: files.thumbnail ? url(files.thumbnail) : inputs[0] ? url(inputs[0]) : null,
    downloads: Object.fromEntries(DOWNLOADS.filter((f) => files[f]).map((f) => [f, url(files[f])])) as Partial<Record<string, string>>,
    /** True while the .3dm file is still being made from the GLB. */
    filesPending: r.files_pending,
    productId: r.product_id,
  };
}

/** Conversions that count toward the daily limit: everything in the last 24 h except definite failures Meshy didn't charge. */
export async function usedToday(): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM conversions WHERE created_at > now() - interval '24 hours' AND NOT (status = 'failed' AND coalesce(credits, 0) = 0)");
  return rows[0].n;
}

/** `name` is used for rebuilds; a new upload takes its name from the first photo's file name. */
export async function startConversion(images: UploadedImage[], options: ConversionOptions, name?: string, link?: { productId: string; key: string }) {
  const id = crypto.randomUUID();
  const dir = filesDir(id);
  fs.mkdirSync(dir, { recursive: true });
  const inputs = images.map((img, i) => {
    const name = `input-${i + 1}.${EXT[img.mimetype]}`;
    fs.writeFileSync(path.join(dir, name), img.buffer);
    return name;
  });
  name = (name ?? images[0].originalname.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim()).slice(0, 80) || "Jewelry piece";
  await pool.query(
    "INSERT INTO conversions (id, name, image_count, inputs, options, status, product_id, generation_key) VALUES ($1, $2, $3, $4, $5, 'submitting', $6, $7)",
    [id, name, images.length, JSON.stringify(inputs), JSON.stringify(options), link?.productId ?? null, link?.key ?? null]);

  try {
    const dataUris = images.map((img) => `data:${img.mimetype};base64,${img.buffer.toString("base64")}`);
    const { taskId, endpoint } = await createTask(settings.meshyKey(), dataUris, options);
    await updateConversion(id, { status: "queued", meshy_task_id: taskId, meshy_endpoint: endpoint });
    console.log(`[convert] ${id} submitted to Meshy ${endpoint} (task ${taskId}, ${images.length} photo(s))`);
  } catch (e) {
    const err = e instanceof MeshyError ? e : new MeshyError(String((e as Error)?.message ?? e), null);
    // A 4xx means Meshy created nothing. Anything else may or may not have reached Meshy: say so, never resend.
    await updateConversion(id, err.definite
      ? { status: "failed", error: err.message, credits: 0, finished_at: new Date() }
      : { status: "unknown", error: `${err.message} It is not certain whether the 3D engine started this model. Check the provider dashboard before trying again so you are not charged twice.`, finished_at: new Date() });
    console.warn(`[convert] ${id} submit failed: ${err.message}`);
  }
  return toPublic((await getConversion(id))!);
}

// ---- background polling ------------------------------------------------------------------------

const busy = new Set<string>();
/** After a failed attempt, wait before trying that conversion again (ms since epoch). */
const retryAt = new Map<string, number>();
const RETRY_MS = 30_000;
/** A download gives up only when no data has arrived for this long, so slow connections can finish big files. */
const IDLE_MS = 120_000;
/** One .3dm conversion at a time: each needs ~20 s and ~1 GB of memory for a high-detail mesh. */
let convertQueue: Promise<unknown> = Promise.resolve();

/** Makes model.3dm from model.glb (in a worker thread) and records it. */
async function make3dm(id: string, files: Record<string, string>): Promise<void> {
  const dir = filesDir(id);
  if (!(files["3dm"] && fs.existsSync(path.join(dir, files["3dm"])))) {
    const job = convertQueue.then(async () => {
      const started = Date.now();
      await glbTo3dmInWorker(path.join(dir, files.glb), path.join(dir, "model.3dm"));
      console.log(`[save] ${id} model.3dm made in ${Math.round((Date.now() - started) / 1000)} s`);
    });
    convertQueue = job.catch(() => {});
    await job;
    files["3dm"] = "model.3dm";
  }
  await updateConversion(id, { files, files_pending: false });
}

/** Streams a file to disk (never held in memory) and renames it into place only when it is complete. */
async function download(url: string, dest: string): Promise<void> {
  const ctrl = new AbortController();
  let idle = setTimeout(() => ctrl.abort(), IDLE_MS);
  const part = `${dest}.part`;
  const out = fs.createWriteStream(part);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok || !res.body) throw new Error(`download failed (${res.status})`);
    const expected = Number(res.headers.get("content-length")) || null;
    let written = 0;
    for await (const chunk of res.body) {
      clearTimeout(idle);
      idle = setTimeout(() => ctrl.abort(), IDLE_MS);
      written += chunk.length;
      if (!out.write(chunk)) await once(out, "drain");
    }
    await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())));
    if (expected !== null && written !== expected) throw new Error(`download incomplete (${written} of ${expected} bytes)`);
    fs.renameSync(part, dest);
  } catch (e) {
    out.destroy();
    fs.rmSync(part, { force: true });
    throw ctrl.signal.aborted ? new Error(`download stalled (no data for ${IDLE_MS / 1000} s)`) : e;
  } finally {
    clearTimeout(idle);
  }
}

async function refresh(r: ConversionRow, key: string): Promise<void> {
  // A ready model only needs its .3dm made locally; there is nothing more to fetch.
  if (r.status === "ready" && r.files.glb && fs.existsSync(path.join(filesDir(r.id), r.files.glb))) {
    await make3dm(r.id, { ...r.files });
    return;
  }
  let t;
  try {
    t = await getTask(key, r.meshy_endpoint as Endpoint, r.meshy_task_id!);
  } catch (e) {
    if (e instanceof MeshyError && e.status === 404) {
      // A ready model keeps what it has; anything else has nothing to show.
      await updateConversion(r.id, r.status === "ready"
        ? { files_pending: false }
        : { status: "failed", error: "The 3D engine no longer has this model.", finished_at: new Date() });
      return;
    }
    throw e;
  }
  const credits = t.consumed_credits ?? r.credits;
  switch (t.status) {
    case "PENDING":
      await updateConversion(r.id, { status: "queued", progress: 0, queue_position: t.preceding_tasks ?? null, credits });
      return;
    case "IN_PROGRESS":
      await updateConversion(r.id, { status: "generating", progress: Math.min(99, t.progress ?? 0), queue_position: null, credits });
      return;
    case "FAILED":
    case "CANCELED":
      if (t.task_error?.message) console.warn(`[poll] ${r.id} failed on Meshy: ${t.task_error.message}`);
      await updateConversion(r.id, {
        status: "failed",
        // The provider's own reason is logged, not shown: the website never names the provider.
        error: t.status === "CANCELED" ? "This model was canceled." : "The 3D engine could not build a model from these photos. Try clearer photos on a plain background.",
        credits: 0,
        finished_at: new Date(),
      });
      return;
    case "SUCCEEDED": {
      const urls = t.model_urls ?? {};
      if (!urls.glb) {
        await updateConversion(r.id, { status: "failed", error: "The 3D engine finished but returned no GLB model.", finished_at: new Date(), files_pending: false });
        return;
      }
      if (r.status !== "ready") await updateConversion(r.id, { status: "saving", progress: 100, queue_position: null, credits, files_pending: true });
      const dir = filesDir(r.id);
      const files: Record<string, string> = { ...r.files };
      const have = (k: string) => Boolean(files[k]) && fs.existsSync(path.join(dir, files[k]));
      const save = async (k: string, url: string, name: string) => {
        if (have(k)) return;
        // A file only gets its final name once it is complete, so one already on disk can be reused.
        if (fs.existsSync(path.join(dir, name))) {
          files[k] = name;
          await updateConversion(r.id, { files });
          return;
        }
        const started = Date.now();
        await download(url, path.join(dir, name));
        files[k] = name;
        await updateConversion(r.id, { files });
        console.log(`[save] ${r.id} ${name} saved in ${Math.round((Date.now() - started) / 1000)} s`);
      };

      await save("glb", urls.glb, "model.glb");
      if (r.status !== "ready") {
        // The provider's file is kept as it came; a file that is not a real mesh is never shown as a model.
        try {
          const info = checkGlb(path.join(dir, "model.glb"));
          console.log(`[save] ${r.id} model.glb checked: ${info.meshes} mesh(es), ${info.vertices} vertices, ${info.triangles} triangles`);
        } catch (e) {
          fs.renameSync(path.join(dir, "model.glb"), path.join(dir, "model.rejected.glb"));
          delete files.glb;
          await updateConversion(r.id, { status: "failed", files, files_pending: false, finished_at: new Date(), error: `The 3D engine's file did not pass the model check: ${(e as Error).message}. Nothing fake was substituted.` });
          console.warn(`[save] ${r.id} model.glb rejected: ${(e as Error).message}`);
          return;
        }
      }
      if (t.thumbnail_url && !have("thumbnail")) {
        try { await save("thumbnail", t.thumbnail_url, "thumbnail.png"); } catch { /* optional */ }
      }
      if (r.status !== "ready") {
        await updateConversion(r.id, { status: "ready", finished_at: new Date(), error: null });
        console.log(`[poll] ${r.id} ready to view (${credits ?? "?"} credits); making the .3dm`);
      }
      await make3dm(r.id, files);
    }
  }
}

async function tick() {
  const key = settings.meshyKey();
  if (!key) return;
  let rows: ConversionRow[];
  try {
    // Active conversions, plus ready ones whose .3dm is still to be made.
    rows = (await pool.query<ConversionRow>("SELECT * FROM conversions WHERE status = ANY($1) OR files_pending", [ACTIVE])).rows;
  } catch (e) {
    console.warn(`[poll] database: ${(e as Error).message}`);
    return;
  }
  for (const r of rows) {
    if (busy.has(r.id) || (retryAt.get(r.id) ?? 0) > Date.now()) continue;
    busy.add(r.id);
    refresh(r, key)
      .then(() => retryAt.delete(r.id))
      .catch((e) => {
        retryAt.set(r.id, Date.now() + RETRY_MS);
        console.warn(`[poll] ${r.id}: ${(e as Error).message} (trying again in ${RETRY_MS / 1000} s; saved files are kept)`);
      })
      .finally(() => busy.delete(r.id));
  }
}

export async function startPoller() {
  // A conversion left in "submitting" by a server restart may or may not have reached Meshy.
  await pool.query(`UPDATE conversions SET status = 'unknown', finished_at = now(), updated_at = now(),
    error = 'The server restarted while sending this model. It is not certain whether the 3D engine started this model. Check the provider dashboard before trying again so you are not charged twice.'
    WHERE status = 'submitting'`);
  setInterval(() => void tick(), 4000);
  void tick();
}

/** The stored photos of a conversion, front view first, ready to send again (used by Rebuild). */
export function storedInputs(r: ConversionRow): UploadedImage[] | null {
  const images: UploadedImage[] = [];
  for (const file of r.inputs) {
    const p = path.join(filesDir(r.id), file);
    if (!fs.existsSync(p)) return null;
    const buffer = fs.readFileSync(p);
    const mimetype = sniffImage(buffer);
    if (!mimetype) return null;
    images.push({ buffer, mimetype, originalname: file });
  }
  return images.length ? images : null;
}

export async function deleteConversion(id: string): Promise<boolean> {
  const { rowCount } = await pool.query("DELETE FROM conversions WHERE id = $1", [id]);
  if (!rowCount) return false;
  fs.rmSync(filesDir(id), { recursive: true, force: true });
  return true;
}
