// Safe, resumable import of an inventory archive (e.g. D:\Stock.zip) into the local reference library.
//
// Safety: entries are read one at a time from the ZIP's central directory (never the whole archive in memory);
// entry names are untrusted text that is only parsed and stored, never used as a file path (files are stored under
// their sha256), so path traversal cannot write anywhere; entry count, per-type size, total size and compression
// ratio are capped; actual content is checked by magic bytes and decoding; encrypted entries and unsupported types
// are skipped with a reason. Nothing is executed and nothing is sent anywhere: no network access at all.
// Resumable: each entry's outcome is recorded; a rerun of the same archive skips entries already done.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import sharp from "sharp";
import yauzl from "yauzl";
import { pool } from "./db.ts";
import { writeAtomic } from "./fsutil.ts";
import { inventory, parseEntryPath, styleHints, type EntryInfo } from "./inventory-config.ts";
import type { ModelJob, ModelResult } from "./inventory-worker.ts";
import { RENDERER_VERSION, recipesFor, type RenderRecipe } from "./inventory-render.ts";

export interface ImportOptions { limit?: number; render?: boolean; copyModels?: boolean; log?: (s: string) => void; only?: RegExp; select?: Set<string> }

/**
 * Curated selection: a few UNIQUE concepts per category instead of the whole archive. Per category folder, up to
 * `perCategory` products, each from a different style folder and with a different design code (round-robin over
 * styles, products with both photos and a GLB first). Per product: one metal set of photos (no W/Y/R repeats of the
 * same view; a "NEW" photo replaces the older one of the same view) and one GLB. Only names are read here.
 * `products` (design codes such as "NLR 11140") are always added in full, for exact same-product references.
 */
export async function planSelection(archive: string, perCategory: number, products: string[] = []): Promise<{ entries: Set<string>; concepts: { category: string; style: string | null; product: string; images: number; models: number }[] }> {
  const z = await openZip(archive);
  type P = { code: string; design: string; catFolder: string; style: string | null; images: { path: string; metal: string | null; view: string | null; isNew: boolean }[]; models: { path: string; size: number }[] };
  const byProduct = new Map<string, P>();
  try {
    await eachEntry(z, async (e) => {
      const info = parseEntryPath(e.fileName);
      if ((info.kind !== "image" && info.kind !== "model") || !info.productCode || !info.categoryFolder) return;
      const key = `${info.categoryFolder}|${info.productCode}`;
      const p = byProduct.get(key) ?? { code: info.productCode, design: info.designCode!, catFolder: info.categoryFolder, style: info.style, images: [], models: [] };
      if (info.kind === "image") p.images.push({ path: e.fileName, metal: info.metalHint, view: info.viewHint, isNew: /\/new\//i.test(e.fileName) });
      else p.models.push({ path: e.fileName, size: e.uncompressedSize });
      byProduct.set(key, p);
    });
  } finally { z.close(); }
  const pick = (p: P) => {
    // One metal set: the metal with the most views (white first on a tie); one image per view, NEW preferred.
    const metals = new Map<string, number>();
    for (const i of p.images) metals.set(i.metal ?? "?", (metals.get(i.metal ?? "?") ?? 0) + 1);
    const metal = [...metals].sort((a, b) => b[1] - a[1] || (a[0] === "white" ? -1 : b[0] === "white" ? 1 : 0))[0]?.[0];
    const views = new Map<string, P["images"][number]>();
    for (const i of p.images.filter((i) => (i.metal ?? "?") === metal)) {
      const k = i.view ?? i.path;
      const prev = views.get(k);
      if (!prev || (i.isNew && !prev.isNew)) views.set(k, i);
    }
    const model = [...p.models].sort((a, b) => a.path.localeCompare(b.path))[0];
    return [...[...views.values()].map((i) => i.path), ...(model ? [model.path] : [])];
  };
  const entries = new Set<string>();
  const concepts: { category: string; style: string | null; product: string; images: number; models: number }[] = [];
  const cats = new Map<string, P[]>();
  for (const p of byProduct.values()) cats.set(p.catFolder, [...(cats.get(p.catFolder) ?? []), p]);
  for (const [cat, list] of [...cats].sort((a, b) => a[0].localeCompare(b[0]))) {
    const styles = new Map<string, P[]>();
    // Style names that differ only in case or the word "band" ("5 stone" / "5 STONE BAND") are one concept.
    const styleKey = (s: string | null) => (s ? s.toLowerCase().replace(/\bbands?\b/g, "").replace(/[^a-z0-9]+/g, " ").trim() || "(no style)" : "(no style)");
    for (const p of list) styles.set(styleKey(p.style), [...(styles.get(styleKey(p.style)) ?? []), p]);
    for (const l of styles.values()) l.sort((a, b) => Number(!!b.models.length && !!b.images.length) - Number(!!a.models.length && !!a.images.length) || a.code.localeCompare(b.code));
    const order = [...styles.keys()].sort((a, b) => Number(a === "(no style)") - Number(b === "(no style)") || a.localeCompare(b));
    const usedDesign = new Set<string>();
    let chosen = 0;
    for (let round = 0; chosen < perCategory && round < 1; round++) { // one concept per style, never two
      let any = false;
      for (const s of order) {
        if (chosen >= perCategory) break;
        const p = styles.get(s)!.find((x) => !usedDesign.has(x.design));
        if (!p) continue; // round-robin: every style gets one concept before any style gets a second
        usedDesign.add(p.design);
        styles.set(s, styles.get(s)!.filter((x) => x !== p));
        const files = pick(p);
        files.forEach((f) => entries.add(f));
        concepts.push({ category: cat, style: p.style, product: p.code, images: files.filter((f) => !f.toLowerCase().endsWith(".glb")).length, models: files.filter((f) => f.toLowerCase().endsWith(".glb")).length });
        chosen++; any = true;
      }
      if (!any) break;
    }
  }
  const wanted = products.map((s) => s.toUpperCase().replace(/\s+/g, ""));
  for (const p of byProduct.values()) {
    if (!wanted.some((w) => p.design.replace(/\s+/g, "") === w || p.code.replace(/\s+/g, "") === w)) continue;
    for (const i of p.images) entries.add(i.path);
    for (const m of p.models) entries.add(m.path);
    concepts.push({ category: p.catFolder, style: p.style, product: `${p.code} (requested in full)`, images: p.images.length, models: p.models.length });
  }
  return { entries, concepts };
}
export type Counts = Record<string, number>;

// ---- ZIP access ---------------------------------------------------------------------------------------

export function openZip(file: string): Promise<yauzl.ZipFile> {
  // decodeStrings: false so a hostile name is recorded and rejected per entry instead of aborting the archive.
  return new Promise((res, rej) => yauzl.open(file, { lazyEntries: true, autoClose: false, validateEntrySizes: true, decodeStrings: false }, (e, z) => (e ? rej(e) : res(z!))));
}

/** Entry name as text (UTF-8 flag, else CP437 read as Latin-1), forward slashes. Untrusted: parsed, never a path. */
function entryName(e: yauzl.Entry): string {
  const raw = e.fileName as unknown as Buffer | string;
  if (typeof raw === "string") return raw;
  return ((e.generalPurposeBitFlag & 0x800) ? raw.toString("utf8") : raw.toString("latin1")).replace(/\\/g, "/");
}

/** Why an entry name is unacceptable (absolute, drive letter, "..", control characters), or null. */
export function badName(name: string): string | null {
  if (!name || name.length > 1024) return "Entry name is empty or too long.";
  if (/[\u0000-\u001f]/.test(name)) return "Entry name contains control characters.";
  if (name.startsWith("/") || /^[a-z]:/i.test(name)) return "Absolute path in the archive (ignored for safety).";
  if (name.split("/").some((p) => p === "..")) return 'Path traversal ("..") in the entry name (ignored for safety).';
  return null;
}

/** Iterates entries one by one; the callback may await (backpressure). */
export async function eachEntry(z: yauzl.ZipFile, fn: (e: yauzl.Entry) => Promise<void>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    z.on("error", reject);
    z.on("end", () => resolve());
    z.on("entry", (e: yauzl.Entry) => { (e as { fileName: string }).fileName = entryName(e); fn(e).then(() => z.readEntry(), reject); });
    z.readEntry();
  });
}

/** Reads one entry fully, refusing more than `cap` bytes (yauzl also checks the declared size). */
export function readEntry(z: yauzl.ZipFile, e: yauzl.Entry, cap: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    z.openReadStream(e, (err, s) => {
      if (err || !s) return reject(err ?? new Error("Could not open the entry."));
      const parts: Buffer[] = [];
      let n = 0;
      s.on("data", (b: Buffer) => { n += b.length; if (n > cap) { s.destroy(new Error("Entry is larger than allowed.")); return; } parts.push(b); });
      s.on("error", reject);
      s.on("end", () => resolve(Buffer.concat(parts, n)));
    });
  });
}

/** Reads one named entry from an archive (used to re-render or download models kept in the archive). */
export async function readArchiveEntry(archive: string, entryPath: string, cap: number): Promise<Buffer> {
  const z = await openZip(archive);
  try {
    let found: yauzl.Entry | null = null;
    await eachEntry(z, async (e) => { if (!found && e.fileName === entryPath) found = e; });
    if (!found) throw new Error("The entry is no longer in the archive.");
    return await readEntry(z, found, cap);
  } finally { z.close(); }
}

export const sha256 = (b: Uint8Array) => crypto.createHash("sha256").update(b).digest("hex");

export function sniff(b: Uint8Array): "image/jpeg" | "image/png" | "image/webp" | "model/gltf-binary" | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length >= 12 && b.toString === Buffer.prototype.toString && Buffer.from(b.subarray(0, 4)).toString("latin1") === "RIFF" && Buffer.from(b.subarray(8, 12)).toString("latin1") === "WEBP") return "image/webp";
  if (b.length >= 4 && Buffer.from(b.subarray(0, 4)).toString("latin1") === "glTF") return "model/gltf-binary";
  return null;
}

/** Checks an entry's header before reading it. Returns a reason to skip/reject, or null. */
export function precheck(e: { fileName: string; uncompressedSize: number; compressedSize: number; encrypted: boolean; symlink: boolean }, info: EntryInfo): { status: "skipped" | "rejected"; reason: string } | null {
  const bad = badName(e.fileName);
  if (bad) return { status: "rejected", reason: bad };
  if (e.symlink) return { status: "rejected", reason: "Symbolic-link entry." };
  if (info.kind === "unsupported") return { status: "skipped", reason: `Unsupported file type "${info.ext || "(none)"}".` };
  if (e.encrypted) return { status: "rejected", reason: "Encrypted entry." };
  const cap = info.kind === "image" ? inventory.maxImageBytes : inventory.maxModelBytes;
  if (e.uncompressedSize > cap) return { status: "rejected", reason: `Larger than the ${Math.round(cap / 1024 / 1024)} MB limit for ${info.kind === "image" ? "images" : "models"}.` };
  if (e.uncompressedSize > 1024 * 1024 && e.uncompressedSize / Math.max(1, e.compressedSize) > inventory.maxRatio) return { status: "rejected", reason: "Suspicious compression ratio (possible decompression bomb)." };
  if (e.uncompressedSize === 0) return { status: "rejected", reason: "Empty file." };
  return null;
}

// ---- storage --------------------------------------------------------------------------------------------

const rel = (...p: string[]) => p.join("/");
export const invPath = (r: string) => path.join(inventory.dir, ...r.split("/"));
function store(r: string, data: Uint8Array) { const f = invPath(r); fs.mkdirSync(path.dirname(f), { recursive: true }); writeAtomic(f, Buffer.from(data.buffer, data.byteOffset, data.byteLength)); }

/** Measured border/bottom brightness of an image: information for review, not a reflection verdict. */
async function imageAnalysis(buf: Buffer) {
  const { data, info } = await sharp(buf, { limitInputPixels: inventory.maxImagePixels }).removeAlpha().resize(64, 64, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
  const px = (x: number, y: number) => { const i = (y * 64 + x) * info.channels; return (data[i] + data[i + 1] + data[i + 2]) / 3; };
  let edge = 0, n = 0, low = 255;
  for (let i = 0; i < 64; i++) for (const [x, y] of [[i, 0], [i, 63], [0, i], [63, i]]) { const v = px(x, y); edge += v; n++; low = Math.min(low, v); }
  let bottom = 0;
  for (let y = 52; y < 64; y++) for (let x = 0; x < 64; x++) bottom += px(x, y);
  const edgeMean = Math.round(edge / n), bottomMean = Math.round(bottom / (64 * 12));
  return {
    edgeMean, edgeMin: Math.round(low), bottomMean, dhash: await dHash(buf),
    background: edgeMean >= 240 && low >= 200 ? "light (measured at the border)" : edgeMean <= 60 ? "dark (measured at the border)" : "mixed",
    whiteBackground: edgeMean >= 240 && low >= 200,
    note: "Border brightness only. It says nothing about reflections or shadows near the jewelry; review the image.",
  };
}

/** 64-bit difference hash (hex) of the image, computed locally: near-identical pictures get close hashes. Used only
 *  to avoid sending two references that show the same thing; never to decide that two products are the same. */
export async function dHash(buf: Buffer): Promise<string> {
  const g = await sharp(buf, { limitInputPixels: inventory.maxImagePixels }).flatten({ background: "#ffffff" }).greyscale().resize(9, 8, { fit: "fill" }).raw().toBuffer();
  let bits = 0n;
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits = (bits << 1n) | (g[y * 9 + x] > g[y * 9 + x + 1] ? 1n : 0n);
  return bits.toString(16).padStart(16, "0");
}

// ---- model worker pool ------------------------------------------------------------------------------------

class ModelPool {
  private idle: Worker[] = [];
  private all = new Set<Worker>();
  private seq = 0;
  private size: number;
  constructor(size: number) { this.size = size; }
  private spawn(): Worker {
    const w = new Worker(new URL("./inventory-worker.ts", import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: 4096 } });
    w.unref();
    this.all.add(w);
    return w;
  }
  async run(bytes: Uint8Array, render: boolean, recipes?: RenderRecipe[]): Promise<ModelResult> {
    const w = this.idle.pop() ?? this.spawn();
    const id = ++this.seq;
    const deadline = Date.now() + inventory.modelTimeoutMs;
    return new Promise<ModelResult>((resolve) => {
      let done = false;
      const end = (r: ModelResult, keep: boolean) => {
        if (done) return; done = true; clearTimeout(t); w.off("message", onMsg); w.off("error", onErr); w.off("exit", onExit);
        if (keep && this.idle.length < this.size) this.idle.push(w); else { this.all.delete(w); void w.terminate(); }
        resolve(r);
      };
      const onMsg = (r: ModelResult) => { if (r.id === id) end(r, true); };
      const onErr = (e: Error) => end({ id, error: `Worker failed: ${String(e.message).slice(0, 200)}` }, false);
      const onExit = () => end({ id, error: "Worker stopped (out of memory or crashed)." }, false);
      const t = setTimeout(() => end({ id, error: `Took longer than ${Math.round(inventory.modelTimeoutMs / 1000)} s: stopped.` }, false), inventory.modelTimeoutMs + 2000);
      w.on("message", onMsg); w.on("error", onErr); w.on("exit", onExit);
      const copy = new Uint8Array(bytes); // transferable copy
      w.postMessage({ id, bytes: copy, render, maxTriangles: inventory.maxTriangles, deadline, recipes } satisfies ModelJob, [copy.buffer]);
    });
  }
  async close() { await Promise.all([...this.all].map((w) => w.terminate())); this.all.clear(); this.idle = []; }
}

// ---- database helpers ---------------------------------------------------------------------------------------

type Q = { query: typeof pool.query };

async function upsertProduct(c: Q, info: EntryInfo): Promise<string | null> {
  if (!info.productCode) return null;
  const id = crypto.randomUUID();
  const { rows } = await c.query<{ id: string; folders: string[]; category: string; category_source: string }>(
    `INSERT INTO inventory_products (id, product_code, design_code, category, category_source, style, folders)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (product_code) DO UPDATE SET updated_at = inventory_products.updated_at
     RETURNING id, folders, category, category_source`,
    [id, info.productCode, info.designCode, info.category, info.category === "unknown" ? "none" : "archive-folder", info.style, JSON.stringify(info.productFolder ? [info.productFolder] : [])]);
  const p = rows[0];
  if (info.productFolder && !p.folders.includes(info.productFolder)) {
    const meta = p.category_source === "archive-folder" && info.category !== "unknown" && p.category !== info.category
      ? `, metadata = metadata || jsonb_build_object('categoryConflict', true)` : "";
    await c.query(`UPDATE inventory_products SET folders = folders || $2::jsonb${meta} WHERE id = $1`, [p.id, JSON.stringify([info.productFolder])]);
  }
  return p.id;
}

async function addTag(c: Q, t: { productId?: string | null; assetId?: string | null; tag: string; source: string; detail: string }) {
  await c.query(`INSERT INTO inventory_tags (id, product_id, asset_id, tag, source, detail) VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (coalesce(product_id::text, ''), coalesce(asset_id::text, ''), tag, source) DO NOTHING`,
    [crypto.randomUUID(), t.productId ?? null, t.assetId ?? null, t.tag, t.source, t.detail.slice(0, 300)]);
}

/** Links an asset to the product its folder names, as a suggestion with its evidence (never "verified" by import). */
async function linkAsset(c: Q, productId: string | null, assetId: string, info: EntryInfo, entryPath: string, modelCodeNames: string[] = []) {
  if (!productId) return;
  const evidence: { source: string; detail: string }[] = [{ source: "archive-folder", detail: `In product folder "${info.productFolder}" (entry ${entryPath.slice(0, 200)})` }];
  if (info.kind === "model" && info.designCode) {
    const norm = (s: string) => s.toUpperCase().replace(/\s+/g, "");
    const match = modelCodeNames.find((n) => norm(n).includes(norm(info.designCode!)));
    const other = modelCodeNames.find((n) => !norm(n).includes(norm(info.designCode!)));
    if (match) evidence.push({ source: "model-naming", detail: `Node name "${match.slice(0, 100)}" contains ${info.designCode}` });
    if (!match && other) evidence.push({ source: "model-naming-conflict", detail: `Node name "${other.slice(0, 100)}" names a different code than the folder` });
  }
  await c.query(`INSERT INTO inventory_links (product_id, asset_id, status, evidence, metal_hint, view_hint)
    VALUES ($1,$2,'suggested',$3,$4,$5)
    ON CONFLICT (product_id, asset_id) DO UPDATE SET evidence = (
      SELECT jsonb_agg(DISTINCT x) FROM jsonb_array_elements(inventory_links.evidence || EXCLUDED.evidence) x)`,
    [productId, assetId, JSON.stringify(evidence), info.metalHint, info.viewHint]);
}

export async function saveRenders(c: Q, modelId: string, modelSha: string, renders: NonNullable<ModelResult["renders"]>): Promise<number> {
  let n = 0;
  for (const r of renders) {
    const key = recipeKey(r.recipe);
    const file = rel("renders", modelSha.slice(0, 2), modelSha, `${key}.png`), thumb = rel("renders", modelSha.slice(0, 2), modelSha, `${key}.thumb.webp`);
    store(file, r.png); store(thumb, r.thumb);
    const { rowCount } = await c.query(`INSERT INTO inventory_renders (id, model_id, model_sha256, recipe_key, view, mode, appearance, recipe, renderer_version, width, height, file, thumb, sha256)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (model_id, recipe_key) DO NOTHING`,
      [crypto.randomUUID(), modelId, modelSha, key, r.recipe.view, r.recipe.mode, r.recipe.mode === "neutral" ? "geometry-reference" : "base-colour-preview",
        JSON.stringify(r.recipe), r.recipe.rendererVersion, r.width, r.height, file, thumb, sha256(r.png)]);
    n += rowCount ?? 0;
  }
  return n;
}

export const recipeKey = (r: RenderRecipe) => `${r.view}-${r.mode}-${sha256(Buffer.from(JSON.stringify(r))).slice(0, 12)}`;

// ---- import ----------------------------------------------------------------------------------------------

export async function importArchive(archive: string, o: ImportOptions = {}): Promise<{ importId: string; counts: Counts; resumed: boolean }> {
  const log = o.log ?? (() => {});
  const render = o.render !== false;
  const real = fs.realpathSync(archive);
  const st = fs.statSync(real);
  const archiveKey = sha256(Buffer.from(`${real.toLowerCase()}|${st.size}|${st.mtimeMs}`));
  const prev = (await pool.query<{ id: string }>("SELECT id FROM inventory_imports WHERE archive_key = $1 AND status = 'running' ORDER BY started_at DESC LIMIT 1", [archiveKey])).rows[0];
  const importId = prev?.id ?? crypto.randomUUID();
  if (!prev) {
    await pool.query("INSERT INTO inventory_imports (id, archive_key, archive_path, archive_size, archive_mtime, status, options) VALUES ($1,$2,$3,$4,$5,'running',$6)",
      [importId, archiveKey, real, st.size, st.mtime, JSON.stringify({ render, copyModels: !!o.copyModels, limit: o.limit ?? null })]);
  }
  log(`${prev ? "Resuming" : "Starting"} import ${importId} of ${real} (${(st.size / 1e9).toFixed(1)} GB)`);
  const done = new Set((await pool.query<{ entry_path: string }>("SELECT entry_path FROM inventory_import_entries WHERE archive_key = $1 AND status <> 'failed'", [archiveKey])).rows.map((r) => r.entry_path));
  const counts: Counts = {};
  const bump = (k: string) => { counts[k] = (counts[k] ?? 0) + 1; };
  const z = await openZip(real);
  const models = new ModelPool(inventory.workers);
  const inflight = new Set<Promise<void>>();
  let bufferedBytes = 0, seen = 0, total = 0;
  const record = async (c: Q, entry: string, status: string, kind: string, reason: string | null, assetId: string | null, bytes: number | null) => {
    await c.query(`INSERT INTO inventory_import_entries (archive_key, entry_path, import_id, status, kind, reason, asset_id, bytes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (archive_key, entry_path) DO UPDATE SET status = EXCLUDED.status, reason = EXCLUDED.reason, asset_id = EXCLUDED.asset_id, import_id = EXCLUDED.import_id`,
      [archiveKey, entry, importId, status, kind, reason, assetId, bytes]);
    bump(`${kind}:${status}`);
  };
  const addSource = (c: Q, assetId: string, e: yauzl.Entry) => c.query(
    `INSERT INTO inventory_asset_sources (archive_key, entry_path, asset_id, archive_path, entry_size, entry_crc32, import_id) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
    [archiveKey, e.fileName, assetId, real, e.uncompressedSize, e.crc32, importId]);
  const tx = async (fn: (c: Q) => Promise<void>) => {
    const c = await pool.connect();
    try { await c.query("BEGIN"); await fn(c); await c.query("COMMIT"); } catch (err) { await c.query("ROLLBACK").catch(() => {}); throw err; } finally { c.release(); }
  };

  const processEntry = async (e: yauzl.Entry, info: EntryInfo, buf: Buffer) => {
    const hash = sha256(buf);
    const type = sniff(buf);
    const want = info.kind === "image" ? /^image\// : /^model\//;
    if (!type || !want.test(type)) return tx((c) => record(c, e.fileName, "rejected", info.kind, `Content is not a ${info.kind === "image" ? "JPEG/PNG/WebP image" : "GLB model"} (checked by its bytes).`, null, buf.length));
    const existing = (await pool.query<{ id: string; status: string }>("SELECT id, status FROM inventory_assets WHERE sha256 = $1", [hash])).rows[0];
    if (existing) {
      // Same content seen before (elsewhere in this archive or an earlier import): add this location and link only.
      const codeNames = info.kind === "model" ? ((await pool.query<{ c: string[] }>("SELECT coalesce(analysis->'codeNames','[]'::jsonb) AS c FROM inventory_assets WHERE id = $1", [existing.id])).rows[0]?.c ?? []) : [];
      if (info.kind === "model" && render && existing.status === "ok") await ensureRenders(existing.id, hash, () => Promise.resolve(buf), models);
      return tx(async (c) => {
        await addSource(c, existing.id, e);
        const pid = await upsertProduct(c, info);
        await linkAsset(c, pid, existing.id, info, e.fileName, codeNames);
        await record(c, e.fileName, "duplicate", info.kind, "Same content (sha256) as an asset already in the library.", existing.id, buf.length);
      });
    }
    const id = crypto.randomUUID();
    if (info.kind === "image") {
      let meta: sharp.Metadata, analysis, thumb: Buffer;
      try {
        meta = await sharp(buf, { limitInputPixels: inventory.maxImagePixels }).metadata();
        if (!meta.width || !meta.height) throw new Error("no size");
        analysis = await imageAnalysis(buf);
        thumb = await sharp(buf, { limitInputPixels: inventory.maxImagePixels }).rotate().resize(384, 384, { fit: "inside" }).flatten({ background: "#ffffff" }).webp({ quality: 80 }).toBuffer();
      } catch {
        return tx((c) => record(c, e.fileName, "rejected", "image", "The image could not be decoded (or is larger than the pixel limit).", null, buf.length));
      }
      const ext = type === "image/png" ? "png" : type === "image/webp" ? "webp" : "jpg";
      const file = rel("originals", hash.slice(0, 2), `${hash}.${ext}`), th = rel("thumbs", hash.slice(0, 2), `${hash}.webp`);
      store(file, buf); store(th, thumb);
      return tx(async (c) => {
        await c.query(`INSERT INTO inventory_assets (id, sha256, kind, mime, bytes, width, height, storage, file, thumb, original_name, analysis)
          VALUES ($1,$2,'image',$3,$4,$5,$6,'app',$7,$8,$9,$10)`, [id, hash, type, buf.length, meta.width, meta.height, file, th, info.fileName, JSON.stringify(analysis)]);
        await addSource(c, id, e);
        const pid = await upsertProduct(c, info);
        await linkAsset(c, pid, id, info, e.fileName);
        if (pid) for (const h of styleHints(info.style, info.category)) await addTag(c, { productId: pid, tag: h.tag, source: "machine-suggestion", detail: h.detail });
        await record(c, e.fileName, "imported", "image", null, id, buf.length);
      });
    }
    // model
    const res = await models.run(buf, render);
    if (res.error || !res.inspection) return tx((c) => record(c, e.fileName, "rejected", "model", `Could not be inspected safely: ${res.error ?? "unknown error"}`, null, buf.length));
    const ins = res.inspection;
    let file: string | null = null;
    if (o.copyModels) { file = rel("originals", hash.slice(0, 2), `${hash}.glb`); store(file, buf); }
    const firstRender = res.renders?.find((r) => r.recipe.view === "C" && r.recipe.mode === "neutral") ?? res.renders?.[0];
    let th: string | null = null;
    if (firstRender) { th = rel("thumbs", hash.slice(0, 2), `${hash}.webp`); store(th, firstRender.thumb); }
    await tx(async (c) => {
      await c.query(`INSERT INTO inventory_assets (id, sha256, kind, mime, bytes, storage, file, thumb, original_name, status, analysis, validation)
        VALUES ($1,$2,'model','model/gltf-binary',$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, hash, buf.length, file ? "app" : "archive", file, th, info.fileName, ins.ok ? "ok" : "unrenderable", JSON.stringify(ins), JSON.stringify(res.validation ?? null)]);
      await addSource(c, id, e);
      const pid = await upsertProduct(c, info);
      await linkAsset(c, pid, id, info, e.fileName, ins.codeNames);
      for (const h of res.hints ?? []) await addTag(c, { productId: pid, assetId: id, tag: h.tag, source: "model-naming", detail: h.detail });
      if (res.renders?.length) await saveRenders(c, id, hash, res.renders);
      await record(c, e.fileName, ins.ok ? "imported" : "imported", "model", ins.ok ? null : `Stored with inspection only, not renderable: ${ins.problems.join(" ")}`.slice(0, 500), id, buf.length);
    });
  };

  try {
    if (z.entryCount > inventory.maxEntries) throw new Error(`The archive has ${z.entryCount} entries (limit ${inventory.maxEntries}). Raise INVENTORY_MAX_ENTRIES if this is expected.`);
    log(`${z.entryCount} entries; ${done.size} already handled earlier`);
    let declared = 0;
    await eachEntry(z, async (e) => {
      seen++;
      const info = parseEntryPath(e.fileName);
      if (info.kind === "directory") return;
      if (o.only && !o.only.test(e.fileName)) return;
      if (o.select && !o.select.has(e.fileName)) return;
      if (done.has(e.fileName)) { bump("already-done"); return; }
      if (o.limit !== undefined && total >= o.limit) return;
      total++;
      declared += e.uncompressedSize;
      if (declared > inventory.maxTotalBytes) throw new Error(`Total uncompressed size passes INVENTORY_MAX_TOTAL_GB (${Math.round(inventory.maxTotalBytes / 2 ** 30)} GB). Import stopped; rerun to resume after raising it.`);
      const mode = (e.externalFileAttributes >>> 16) & 0o170000;
      const pre = precheck({ fileName: e.fileName, uncompressedSize: e.uncompressedSize, compressedSize: e.compressedSize, encrypted: e.isEncrypted(), symlink: mode === 0o120000 }, info);
      if (pre) { await tx((c) => record(c, e.fileName, pre.status, info.kind, pre.reason, null, e.uncompressedSize)); return; }
      // Backpressure: at most `workers` entries in flight and about 1.5 GB buffered.
      while (inflight.size >= inventory.workers || (inflight.size && bufferedBytes + e.uncompressedSize > 1.5 * 2 ** 30)) await Promise.race(inflight);
      let buf: Buffer;
      try { buf = await readEntry(z, e, info.kind === "image" ? inventory.maxImageBytes : inventory.maxModelBytes); } catch (err) {
        await tx((c) => record(c, e.fileName, "rejected", info.kind, `Could not be read from the archive: ${(err as Error).message}`.slice(0, 300), null, e.uncompressedSize));
        return;
      }
      bufferedBytes += buf.length;
      const p: Promise<void> = processEntry(e, info, buf)
        .catch((err) => tx((c) => record(c, e.fileName, "failed", info.kind, `Unexpected error: ${(err as Error).message}`.slice(0, 300), null, buf.length)).catch(() => {}))
        .finally(() => { bufferedBytes -= buf.length; inflight.delete(p); });
      inflight.add(p);
      if (total % 100 === 0) log(`… ${total} files processed (${seen}/${z.entryCount} entries scanned)`);
    });
    await Promise.all(inflight);
    const stopped = o.limit !== undefined && total >= o.limit;
    await pool.query(`UPDATE inventory_imports SET status = $2, counts = counts || $3::jsonb, finished_at = CASE WHEN $2 = 'finished' THEN now() END WHERE id = $1`,
      [importId, stopped ? "running" : "finished", JSON.stringify(counts)]);
    log(stopped ? `Stopped after ${o.limit} files (limit). Run again to continue.` : "Import finished.");
  } catch (err) {
    await Promise.allSettled(inflight);
    await pool.query("UPDATE inventory_imports SET counts = counts || $2::jsonb, error = $3 WHERE id = $1", [importId, JSON.stringify(counts), (err as Error).message.slice(0, 500)]);
    throw err;
  } finally {
    z.close();
    await models.close();
  }
  return { importId, counts, resumed: !!prev };
}

/** Renders any current-recipe view a model is missing. Cached by (model, recipe): nothing is redone otherwise. */
export async function ensureRenders(modelId: string, modelSha: string, bytes: () => Promise<Uint8Array>, pool_?: ModelPool): Promise<number> {
  const { rows: [a] } = await pool.query<{ analysis: { materialsSupported?: boolean } | null }>("SELECT analysis FROM inventory_assets WHERE id = $1", [modelId]);
  const wanted = recipesFor({ materialsSupported: !!a?.analysis?.materialsSupported });
  const have = new Set((await pool.query<{ recipe_key: string }>("SELECT recipe_key FROM inventory_renders WHERE model_id = $1", [modelId])).rows.map((r) => r.recipe_key));
  const missing = wanted.filter((r) => !have.has(recipeKey(r)));
  if (!missing.length) return 0;
  const own = !pool_;
  const p = pool_ ?? new ModelPool(1);
  try {
    const res = await p.run(await bytes(), true, missing);
    if (res.error || !res.renders) throw new Error(res.error ?? "No renders.");
    return await saveRenders(pool, modelId, modelSha, res.renders);
  } finally { if (own) await p.close(); }
}

/** Re-renders every renderable model whose renders for the current recipes are missing (after a recipe change). */
export async function renderMissing(log: (s: string) => void = () => {}, limit = Infinity): Promise<Counts> {
  const counts: Counts = {};
  const { rows } = await pool.query<{ id: string; sha256: string; storage: string; file: string | null; archive_path: string; entry_path: string }>(`
    SELECT a.id, a.sha256, a.storage, a.file, s.archive_path, s.entry_path FROM inventory_assets a
    JOIN LATERAL (SELECT archive_path, entry_path FROM inventory_asset_sources WHERE asset_id = a.id LIMIT 1) s ON true
    WHERE a.kind = 'model' AND a.status = 'ok'`);
  const p = new ModelPool(inventory.workers);
  try {
    for (const r of rows.slice(0, limit)) {
      try {
        const n = await ensureRenders(r.id, r.sha256, () => modelBytes(r), p);
        counts[n ? "rendered" : "up-to-date"] = (counts[n ? "rendered" : "up-to-date"] ?? 0) + 1;
        if (n) log(`rendered ${n} view(s) for ${r.entry_path}`);
      } catch (e) { counts.failed = (counts.failed ?? 0) + 1; log(`failed ${r.entry_path}: ${(e as Error).message}`); }
    }
  } finally { await p.close(); }
  return counts;
}

/** The original GLB bytes, from app storage or from the archive entry, checked against the recorded sha256. */
export async function modelBytes(a: { sha256: string; storage: string; file: string | null; archive_path: string; entry_path: string }): Promise<Buffer> {
  const buf = a.storage === "app" && a.file ? fs.readFileSync(invPath(a.file)) : await readArchiveEntry(a.archive_path, a.entry_path, inventory.maxModelBytes);
  if (sha256(buf) !== a.sha256) throw new Error("The stored model no longer matches its recorded hash.");
  return buf;
}

export { RENDERER_VERSION };
