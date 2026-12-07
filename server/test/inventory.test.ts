// Inventory library tests. Everything is local and MOCKED: a small synthetic archive is built in a temp folder,
// Gemini is replaced by a recorder, and any real network call fails the run. These tests check plumbing, safety
// and provenance; they say nothing about visual quality.
// Needs a throwaway database:  TEST_DATABASE_URL=postgres://.../something_test npm test
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import sharp from "sharp";
import { Document, NodeIO } from "@gltf-transform/core";

const dbUrl = process.env.TEST_DATABASE_URL;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "inventory-test-"));
process.env.DATABASE_URL = dbUrl ?? "postgres://unused";
process.env.DATA_DIR = dataDir;
process.env.GEMINI_API_KEY = "mock-key";
process.env.GEMINI_IMAGE_MODEL = "gemini-3-pro-image";
process.env.GEMINI_IMAGE_SIZE = "2K";
process.env.GEMINI_IMAGE_ASPECT_RATIO = "1:1";
process.env.GEMINI_PRICE_PER_IMAGE_USD = "";
process.env.GEMINI_DAILY_IMAGE_LIMIT = "10000";
process.env.JEWELRY_REFERENCE_MAX_IMAGES = "3";
process.env.INVENTORY_WORKERS = "2";

let networkCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = ((url: any, init?: any) => {
  if (String(url).startsWith("http://127.0.0.1")) return realFetch(url, init);
  networkCalls++;
  return Promise.reject(new Error(`blocked network call to ${String(url).slice(0, 40)}`));
}) as typeof fetch;

const skip = !dbUrl ? "set TEST_DATABASE_URL to a throwaway database" : false;
let pool: any, imp: typeof import("../src/inventory-import.ts"), inv: typeof import("../src/inventory.ts"), studio: typeof import("../src/studio.ts");
const archive = path.join(dataDir, "Stock.zip");
let uploadId = "";

/** A small GLB: two separate boxes (a "shank" and a "stone"), root node named after the product code. */
async function makeGlb(rootName: string): Promise<Uint8Array> {
  const doc = new Document();
  const buf = doc.createBuffer();
  const box = (cx: number, cy: number, s: number) => {
    const p: number[] = [], idx: number[] = [];
    const v = [[-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1], [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]];
    for (const [x, y, z] of v) p.push(cx + x * s, cy + y * s, z * s);
    idx.push(0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6, 0, 4, 5, 0, 5, 1, 1, 5, 6, 1, 6, 2, 2, 6, 7, 2, 7, 3, 3, 7, 4, 3, 4, 0);
    return doc.createPrimitive()
      .setAttribute("POSITION", doc.createAccessor().setType("VEC3").setArray(new Float32Array(p)).setBuffer(buf))
      .setIndices(doc.createAccessor().setType("SCALAR").setArray(new Uint16Array(idx)).setBuffer(buf));
  };
  const gold = doc.createMaterial("Metal 01").setBaseColorFactor([0.9, 0.7, 0.2, 1]).setMetallicFactor(1).setRoughnessFactor(0.1);
  const shank = doc.createNode("Prong On Surface").setMesh(doc.createMesh().addPrimitive(box(0, 0, 1).setMaterial(gold)));
  const stone = doc.createNode("Diamond_Round").setMesh(doc.createMesh().addPrimitive(box(0, 2.5, 0.5)));
  const root = doc.createNode(rootName).addChild(shank).addChild(stone);
  doc.createScene().addChild(root);
  return new NodeIO().writeBinary(doc);
}

const jpeg = (color: string, size = 300) => sharp({ create: { width: size, height: size, channels: 3, background: color } })
  .composite([{ input: { create: { width: Math.round(size / 3), height: Math.round(size / 3), channels: 3, background: "#333333" } }, left: Math.round(size / 3), top: Math.round(size / 3) }]).jpeg().toBuffer();

before(async () => {
  if (!dbUrl) return;
  if (!/test/i.test(new URL(dbUrl).pathname)) throw new Error("TEST_DATABASE_URL must point at a throwaway database with 'test' in its name.");
  const dbm = await import("../src/db.ts");
  pool = dbm.pool;
  await dbm.migrate();
  for (const t of ["inventory_tags", "inventory_renders", "inventory_links", "inventory_import_entries", "inventory_asset_sources", "inventory_assets", "inventory_products", "inventory_imports"]) await pool.query(`DELETE FROM ${t}`);
  imp = await import("../src/inventory-import.ts");
  inv = await import("../src/inventory.ts");
  studio = await import("../src/studio.ts");
  const { zip } = await import("../src/studio-files.ts");
  const ringW1 = await jpeg("#ffffff"), ringY1 = await jpeg("#fffdf0"), ringW2 = await jpeg("#fafafa", 320);
  const glb = Buffer.from(await makeGlb("/NLR 1234-1.00-6.5 $1.3dm"));
  const otherW1 = await jpeg("#f4f4f4", 280);
  const entries = [
    { name: "Stock/1. Ring/Solitaire/NLR 1234-1.00-6.5/W 1.jpeg", data: ringW1 },
    { name: "Stock/1. Ring/Solitaire/NLR 1234-1.00-6.5/Y 1.jpeg", data: ringY1 },
    { name: "Stock/1. Ring/Solitaire/NLR 1234-1.00-6.5/W 2.jpeg", data: ringW2 },
    { name: "Stock/1. Ring/Solitaire/NLR 1234-1.00-6.5/GLB 01.glb", data: glb },
    { name: "Stock/1. Ring/Solitaire/0_SAME/NLR 1234-1.00-6.5/W 1.jpeg", data: ringW1 }, // same bytes elsewhere
    { name: "Stock/1. Ring/Halo/NLR 5678-6.5/W 1.jpeg", data: otherW1 },
    { name: "Stock/Z_Ring Setting/scene-config.vjson", data: Buffer.from('{"x":1}') },
    { name: "Stock/1. Ring/Solitaire/NLR 9999/W 1.jpeg", data: Buffer.from("<script>alert(1)</script>") }, // not an image
    { name: "Stock/1. Ring/Solitaire/NLR 9998/GLB 01.glb", data: Buffer.concat([Buffer.from("glTF"), Buffer.alloc(40)]) }, // malformed GLB
    { name: "Stock/../../evil.jpeg", data: ringW1 }, // path traversal
    { name: "/abs/evil.jpeg", data: ringW1 },
    { name: "Stock/1. Ring/Solitaire/NLR 9997/W 1.jpeg", data: Buffer.alloc(3 * 1024 * 1024) }, // zeros: compression bomb shape
  ];
  fs.writeFileSync(archive, zip(entries));
});

after(async () => {
  await pool?.end();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const countRows = async (t: string) => (await pool.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n as number;

test("archive paths: category, style, product code and file-name hints are parsed (untrusted text, never a path)", async () => {
  const { parseEntryPath } = await import("../src/inventory-config.ts");
  const a = parseEntryPath("Stock/2. Eternity/0_NEW/7 stone/NLR 8520-0.29-7/NEW/Y 2.jpeg");
  assert.deepEqual([a.kind, a.category, a.style, a.productCode, a.designCode, a.metalHint, a.viewHint], ["image", "ring", "7 stone", "NLR 8520-0.29-7", "NLR 8520", "yellow", "image 2"]);
  const b = parseEntryPath("Stock/Z_Ring Setting/diamond setting/MIT.dmat");
  assert.deepEqual([b.kind, b.productCode, b.category], ["unsupported", null, "unknown"]);
  const c = parseEntryPath("Stock/3. Earring/Studs/NER 2364/GLB 02.glb");
  assert.deepEqual([c.kind, c.category, c.productCode, c.viewHint], ["model", "earring", "NER 2364", "model 02"]);
});

test("safe import: traversal, fake files, bombs and malformed models are refused; nothing leaves the data folder", { skip }, async () => {
  const r = await imp.importArchive(archive, { render: true });
  const rows = (await pool.query("SELECT entry_path, status, reason FROM inventory_import_entries ORDER BY entry_path")).rows as { entry_path: string; status: string; reason: string }[];
  const by = (p: string) => rows.find((x) => x.entry_path === p);
  assert.equal(by("Stock/../../evil.jpeg")?.status, "rejected");
  assert.match(by("Stock/../../evil.jpeg")!.reason, /traversal/i);
  assert.equal(by("/abs/evil.jpeg")?.status, "rejected");
  assert.equal(by("Stock/Z_Ring Setting/scene-config.vjson")?.status, "skipped");
  assert.match(by("Stock/1. Ring/Solitaire/NLR 9999/W 1.jpeg")!.reason, /checked by its bytes/);
  assert.equal(by("Stock/1. Ring/Solitaire/NLR 9998/GLB 01.glb")?.status, "rejected");
  assert.match(by("Stock/1. Ring/Solitaire/NLR 9997/W 1.jpeg")!.reason, /compression ratio/);
  assert.equal(by("Stock/1. Ring/Solitaire/0_SAME/NLR 1234-1.00-6.5/W 1.jpeg")?.status, "duplicate", "same content is stored once");
  for (const f of [path.join(dataDir, "..", "evil.jpeg"), path.join(dataDir, "evil.jpeg"), path.resolve("/abs/evil.jpeg")]) assert.ok(!fs.existsSync(f), `nothing written at ${f}`);
  assert.equal(await countRows("inventory_assets"), 5, "4 distinct images + 1 model");
  assert.equal(r.counts["model:imported"], 1);
  assert.equal(networkCalls, 0, "no network access during import");
  const imgs = (await pool.query("SELECT file FROM inventory_assets WHERE kind = 'image'")).rows as { file: string }[];
  for (const i of imgs) assert.match(i.file, /^originals\/[0-9a-f]{2}\/[0-9a-f]{64}\.jpg$/, "stored under its hash, not its archive name");
});

test("model inspection and renders: provenance, hints, no physical units, cached by model and recipe", { skip }, async () => {
  const { rows: [m] } = await pool.query("SELECT * FROM inventory_assets WHERE kind = 'model'");
  assert.equal(m.storage, "archive", "the GLB stays in the archive by default (path, entry and sha256 recorded)");
  assert.equal(m.analysis.ok, true);
  assert.equal(m.analysis.islands, 2, "two separate pieces of geometry");
  assert.equal(m.analysis.componentIdentity, "uncertain");
  assert.match(m.analysis.unitsNote, /No physical size/);
  assert.ok(m.validation.errors === 0, "Khronos validator ran");
  const renders = (await pool.query("SELECT * FROM inventory_renders WHERE model_id = $1 ORDER BY view, mode", [m.id])).rows;
  assert.deepEqual(renders.map((r: any) => `${r.view}:${r.mode}`), ["A:neutral", "B:neutral", "C:material", "C:neutral"], "plain base colours allow one base-colour preview");
  for (const r of renders) {
    assert.equal(r.model_sha256, m.sha256, "render records its source model hash");
    assert.equal(r.recipe.floor, "none");
    assert.equal(r.recipe.background, "#ffffff");
    assert.match(r.recipe.viewLabel, /^View [ABC]$/, "no claimed front/side/rear");
    assert.ok(r.renderer_version);
    const meta = await sharp(path.join(dataDir, "inventory", ...r.file.split("/"))).metadata();
    assert.deepEqual([meta.format, meta.width], ["png", 1024]);
  }
  const tags = (await pool.query("SELECT tag, source FROM inventory_tags WHERE asset_id = $1", [m.id])).rows.map((t: any) => `${t.tag}/${t.source}`);
  assert.ok(tags.includes("prong/model-naming") && tags.includes("stone-arrangement/model-naming"), "names give hints, recorded as model-naming");
  const link = (await pool.query("SELECT status, evidence FROM inventory_links WHERE asset_id = $1", [m.id])).rows[0];
  assert.equal(link.status, "suggested", "import never marks an association verified");
  assert.ok(link.evidence.some((e: any) => e.source === "model-naming"), "root node name agrees with the folder code");
  // A second render pass changes nothing: cached by (model, recipe).
  const again = await imp.renderMissing();
  assert.equal(again.rendered ?? 0, 0);
});

test("repeat and resume: no duplicates; an interrupted import continues where it stopped", { skip }, async () => {
  const before = { assets: await countRows("inventory_assets"), renders: await countRows("inventory_renders"), sources: await countRows("inventory_asset_sources") };
  const again = await imp.importArchive(archive, { render: true });
  assert.ok((again.counts["already-done"] ?? 0) >= 9, "finished entries are skipped");
  assert.equal(await countRows("inventory_assets"), before.assets);
  // Simulate an interruption: forget two finished entries and mark the latest import as still running.
  await pool.query("DELETE FROM inventory_import_entries WHERE entry_path LIKE '%NLR 1234-1.00-6.5/W 2.jpeg' OR entry_path LIKE '%GLB 01.glb' AND entry_path LIKE '%1234%'");
  await pool.query("UPDATE inventory_imports SET status = 'running', finished_at = NULL WHERE id = $1", [again.importId]);
  const resumed = await imp.importArchive(archive, { render: true });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.importId, again.importId);
  assert.equal((resumed.counts["image:duplicate"] ?? 0) + (resumed.counts["model:duplicate"] ?? 0), 2, "only the two forgotten entries are processed, as duplicates");
  assert.deepEqual({ assets: await countRows("inventory_assets"), renders: await countRows("inventory_renders"), sources: await countRows("inventory_asset_sources") }, before);
});

test("curated plan: one product per style, one metal set per product, one GLB", { skip }, async () => {
  const plan = await imp.planSelection(archive, 6);
  const solitaire = plan.concepts.filter((c) => c.style === "Solitaire");
  assert.equal(solitaire.length, 1, "one concept per style");
  assert.ok(!plan.entries.has("Stock/1. Ring/Solitaire/NLR 1234-1.00-6.5/Y 1.jpeg") || !plan.entries.has("Stock/1. Ring/Solitaire/NLR 1234-1.00-6.5/W 1.jpeg"), "no metal repeat of the same view");
});

test("reference selection: nothing without a confirmed link; one per concept; never a GLB; roles from the server", { skip }, async () => {
  const pid = uploadId = await studio.createProject({ name: "Upload", category: "ring", images: [{ buffer: await jpeg("#111111", 512), mimetype: "image/jpeg" }] });
  let p = (await studio.getProjectRow(pid))!;
  const none = await inv.proposeReferences(p);
  assert.equal(none.mode, "original-only");
  assert.match(none.note!, /not linked/);
  const { rows: [prod] } = await pool.query("SELECT id, product_code FROM inventory_products WHERE product_code = 'NLR 1234-1.00-6.5'");
  // Linked but not confirmed: still nothing exact.
  await pool.query("UPDATE studio_projects SET inventory = $2 WHERE id = $1", [pid, JSON.stringify({ productId: prod.id, productCode: prod.product_code, confirmedAt: null, metal: "white" })]);
  p = (await studio.getProjectRow(pid))!;
  assert.equal((await inv.proposeReferences(p)).mode, "original-only");
  // A person confirms: links verified, references chosen.
  await inv.setLinkStatus(prod.id, "verified", null, "test confirmation");
  await pool.query("UPDATE studio_projects SET inventory = $2 WHERE id = $1", [pid, JSON.stringify({ productId: prod.id, productCode: prod.product_code, confirmedAt: new Date().toISOString(), metal: "white" })]);
  p = (await studio.getProjectRow(pid))!;
  const r = await inv.proposeReferences(p);
  assert.equal(r.mode, "reference-assisted");
  assert.ok(r.refs.length <= 3);
  const photos = r.refs.filter((x) => x.role === "verified-photo");
  assert.equal(new Set(photos.map((x) => x.concept)).size, photos.length, "one per concept");
  assert.ok(!photos.some((x) => x.description.includes("yellow")), "the Y 1 metal variant of view 1 is not sent next to W 1");
  assert.equal(r.refs.filter((x) => x.kind === "render").length, 1, "one model view at most");
  for (const x of r.refs) { assert.match(x.mime, /^image\//); assert.doesNotMatch(x.file, /\.glb$/i); }
  // Similar products are not used until a person approves them.
  assert.ok(!r.candidates.some((c) => c.role === "similar-construction"));
  // The client cannot upgrade a role or slip in an unknown id.
  const chosen = inv.pickChosen(r.candidates, [r.candidates[0].id, "00000000-0000-0000-0000-000000000000"], 3);
  assert.deepEqual(chosen.map((c) => c.role), [r.candidates[0].role]);
});

test("similar products are never labelled exact; style examples say so; unapproved images never fill the list", { skip }, async () => {
  const p = (await studio.getProjectRow(uploadId))!;
  const before = await inv.proposeReferences({ category: p.category, inventory: null });
  assert.equal(before.mode, "original-only");
  assert.equal(before.candidates.length, 0, "nothing approved yet: no candidates, even though the library has ring images");
  assert.match(before.note!, /not linked/);
  assert.match(before.note!, /no ring image in the inventory is approved as a similar-product reference/);
  assert.match(before.note!, /no white-background image is approved as a presentation \(style\) example/);
  // A person approves one image of a DIFFERENT ring product.
  const { rows: [other] } = await pool.query(`SELECT a.id FROM inventory_assets a JOIN inventory_links l ON l.asset_id = a.id JOIN inventory_products pr ON pr.id = l.product_id
    WHERE pr.product_code = 'NLR 5678-6.5' AND a.kind = 'image' LIMIT 1`);
  await pool.query("UPDATE inventory_assets SET reference_status = 'approved' WHERE id = $1", [other.id]);
  try {
    for (const project of [{ category: p.category, inventory: null }, p]) {
      const r = await inv.proposeReferences(project);
      const sim = r.candidates.find((c) => c.id === other.id)!;
      assert.equal(sim.role, "similar-construction");
      assert.ok(!inv.EXACT_ROLES.includes(sim.role));
      const label = inv.referenceLabel(sim, 1, 1);
      assert.match(label, /^IMAGE R1 - INVENTORY REFERENCE 1 of 1 - SIMILAR PRODUCT, NOT AN EXACT MATCH/);
      assert.doesNotMatch(label, /SAME-PRODUCT|VERIFIED/);
      assert.match(label, /must not supply replacement geometry, clasps, links, settings or patterns/);
    }
    // Even if a client asks, an approved similar item cannot become a verified role.
    const r = await inv.proposeReferences({ category: p.category, inventory: null });
    assert.deepEqual(inv.pickChosen(r.candidates, [other.id], 3).map((c) => c.role), ["similar-construction"]);
  } finally {
    await pool.query("UPDATE inventory_assets SET reference_status = 'unreviewed' WHERE id = $1", [other.id]);
  }
  const style = inv.referenceLabel({ role: "finish-example", description: "example" }, 2, 3);
  assert.match(style, /^IMAGE R2 - INVENTORY REFERENCE 2 of 3 - STYLE REFERENCE ONLY, NOT THIS PRODUCT - PRESENTATION EXAMPLE: Defines background, lighting and presentation only\. It must not supply geometry/);
});

test("single-call inventory generation: real reference images reach the image request; zero text calls", { skip }, async () => {
  const p = (await studio.projectPublic(uploadId))!;
  const calls: any[] = [];
  const gen = studio.runtime.generate, txt = studio.runtime.text;
  studio.runtime.text = async () => { throw new Error("No paid text requests allowed"); };
  studio.runtime.generate = async (c) => { calls.push(c); return { kind: "image", data: await sharp({ create: { width: 512, height: 512, channels: 3, background: "#fff" } }).png().toBuffer(), mime: "image/png", usage: null, note: null, images: 1 }; };
  try {
    await studio.createSingleCallBatch(uploadId, "inv-direct-" + Date.now(), { sourceIds: [p.sources[0].id], references: "auto", size: "2K" });
    await studio.idle();
    assert.equal(calls.length, 1);
    assert.match(calls[0].refs[0].label, /IMAGE T/);
    assert.ok(calls[0].refs.some((r: any) => /IMAGE R/.test(r.label)), "approved verified inventory references are actually attached");
    assert.ok(calls[0].refs.every((r: any) => /^image\//.test(r.mime)), "only images, never GLB bytes");
    const result = (await studio.projectPublic(uploadId))!.batches[0].views[0].current;
    assert.equal(result.analysisId, null);
    assert.equal(result.inspection, null);
    assert.ok(result.input?.parts?.some((p: any) => p.role === "inventory"));
  } finally { studio.runtime.generate = gen; studio.runtime.text = txt; }
});
