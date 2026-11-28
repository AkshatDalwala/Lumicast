// Guided 3D workflow tests. Gemini AND the 3D engine are MOCKED: nothing real is generated or charged.
// Needs a throwaway database whose name contains "test":  TEST_DATABASE_URL=postgres://.../lumitest npm test
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import sharp from "sharp";

const dbUrl = process.env.TEST_DATABASE_URL;
if (dbUrl && !/test/i.test(new URL(dbUrl).pathname)) throw new Error("TEST_DATABASE_URL must point at a throwaway database with 'test' in its name.");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumicast-ptest-"));
process.env.DATABASE_URL = dbUrl ?? "postgres://unused";
process.env.DATA_DIR = dataDir;
process.env.GEMINI_API_KEY = "mock-key";
process.env.GEMINI_IMAGE_MODEL = "gemini-3.1-flash-image";
process.env.GEMINI_DAILY_IMAGE_LIMIT = "10000";
process.env.MESHY_API_KEY = "mock-meshy-key";
process.env.DAILY_LIMIT = "25";

// Network: only the local test server is real. Calls to the 3D engine are answered by this mock; all else fails.
const realFetch = globalThis.fetch;
const engineCalls: { url: string; body: any }[] = [];
let engineAnswer: () => Response = () => new Response(JSON.stringify({ result: `task-${Date.now()}-${Math.random()}` }), { status: 202 });
globalThis.fetch = (async (url: any, init?: any) => {
  const u = String(url);
  if (u.startsWith("http://127.0.0.1")) return realFetch(url, init);
  if (u.startsWith("https://api.meshy.ai/") && init?.method === "POST") {
    engineCalls.push({ url: u, body: JSON.parse(init.body) });
    return engineAnswer();
  }
  throw new Error(`blocked network call to ${u.slice(0, 50)}`);
}) as typeof fetch;

const { checkGlb } = await import("../src/glb-check.ts");
const gemini = await import("../src/gemini.ts");

const png = (color: string, size = 512) => sharp({ create: { width: size, height: size, channels: 3, background: color } }).png().toBuffer();

function glb(json: object, bin = Buffer.alloc(36)): Buffer {
  let j = Buffer.from(JSON.stringify(json));
  j = Buffer.concat([j, Buffer.alloc((4 - (j.length % 4)) % 4, 0x20)]);
  const head = Buffer.alloc(12);
  head.write("glTF", 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + j.length + 8 + bin.length, 8);
  const jh = Buffer.alloc(8); jh.writeUInt32LE(j.length, 0); jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8); bh.writeUInt32LE(bin.length, 0); bh.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([head, jh, j, bh, bin]);
}
const TRI = { asset: { version: "2.0" }, buffers: [{ byteLength: 36 }], accessors: [{ count: 3, type: "VEC3", componentType: 5126 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }] };

test("model check: real GLB passes; fakes, truncated files, empty scenes and external resources fail", () => {
  const f = (name: string, data: Buffer) => { const p = path.join(dataDir, name); fs.writeFileSync(p, data); return p; };
  assert.deepEqual(checkGlb(f("ok.glb", glb(TRI))), { bytes: glb(TRI).length, meshes: 1, vertices: 3, triangles: 1, embeddedImages: 0 });
  assert.throws(() => checkGlb(f("html.glb", Buffer.from("<html>error page</html>........"))), /not a GLB/);
  assert.throws(() => checkGlb(f("cut.glb", glb(TRI).subarray(0, 60))), /incomplete/);
  assert.throws(() => checkGlb(f("empty.glb", glb({ asset: { version: "2.0" }, meshes: [] }))), /no mesh geometry/);
  assert.throws(() => checkGlb(f("ext.glb", glb({ ...TRI, images: [{ uri: "https://example.com/t.png" }] }))), /external/);
  assert.throws(() => checkGlb(f("zero.glb", Buffer.alloc(0))), /empty/);
});

test("cleanup keeps the photo's shape; estimated views are square", () => {
  assert.equal(gemini.buildBody("p", [], "", null).generationConfig.imageConfig.aspectRatio, undefined);
  assert.equal(gemini.buildBody("p", [], "").generationConfig.imageConfig.aspectRatio, "1:1");
});

const db = dbUrl ? test : test.skip;
let P: typeof import("../src/products.ts");
let pool: import("pg").Pool;
let base = "";
let server: import("node:http").Server;
const json = (method: string, url: string, body?: unknown) => realFetch(`${base}${url}`, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const image = async (color = "#ffffff") => ({ kind: "image" as const, data: await png(color), mime: "image/png", usage: null, note: null, images: 1 });
let k = 0;
const key = () => `gen-key-${Date.now()}-${k++}`;

before(async () => {
  if (!dbUrl) return;
  const dbm = await import("../src/db.ts");
  pool = dbm.pool;
  await dbm.migrate();
  P = await import("../src/products.ts");
  const express = (await import("express")).default;
  const routes = await import("../src/product-routes.ts");
  const app = express();
  app.use(express.json());
  app.use("/api/products", routes.products);
  app.use("/files/products", routes.productFiles);
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
after(async () => {
  server?.close();
  P?.stopPrepRunner();
  await pool?.end();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const newProduct = async (photos = 1) => P.createProduct("Test Ring", await Promise.all(Array.from({ length: photos }, async (_, i) => ({ buffer: await png(`#${(8 - i) * 111111}`), mimetype: "image/png" }))));

db("one photo: cleanup and estimated views need confirmation, come from the original, and wait for review", async () => {
  const pid = await newProduct(1);
  let p = (await P.productPublic(pid))!;
  const original = p.refs[0];
  assert.deepEqual([original.kind, original.included, p.selection.length, p.endpoint, p.approved], ["original", true, 1, "single-image", false]);

  assert.equal((await json("POST", `/api/products/${pid}/cleanup`, { refId: original.id })).status, 400, "paid step needs confirm");
  const calls: any[] = [];
  P.prepRuntime.generate = async (c) => { calls.push(c); return c.prompt.includes("edge-on from the side") ? { kind: "no-image", message: "Gemini answered without an image.", note: null, usage: null } : image(); };
  assert.equal((await json("POST", `/api/products/${pid}/cleanup`, { refId: original.id, confirm: true })).status, 201);
  assert.equal((await json("POST", `/api/products/${pid}/views`, { views: ["side", "back"], confirm: true })).status, 201);
  assert.equal((await json("POST", `/api/products/${pid}/views`, { views: ["front"], confirm: true })).status, 400, "only views that can be estimated");
  await P.prepIdle();
  p = (await P.productPublic(pid))!;
  const by = (kind: string, view?: string) => p.refs.find((r) => r.kind === kind && (!view || r.view === view))!;
  assert.deepEqual([by("cleaned").status, by("estimated", "side").status, by("estimated", "back").status], ["ready", "failed", "ready"], "one failed view does not undo the others");
  assert.equal(calls.length, 3, "no automatic retry");
  assert.ok(calls.every((c) => c.refs.length === 1), "every request carries the original photo only");
  assert.equal(calls.find((c) => c.prompt.includes("Edit the attached"))!.aspectRatio, null);
  assert.ok(!by("cleaned").included && !by("estimated", "back").included, "AI images are not used until the user includes them");
  assert.deepEqual(p.selection, [original.id]);
  const before = fs.readFileSync(path.join(P.productDir(pid), path.basename(original.url!)));
  assert.ok(before.equals(await png("#888888")), "original upload stored unchanged");

  // Review: include the cleaned copy and the back view, approve, then any change cancels the approval.
  await json("PATCH", `/api/products/refs/${by("cleaned").id}`, { included: true });
  await json("PATCH", `/api/products/refs/${original.id}`, { included: false });
  await json("PATCH", `/api/products/refs/${by("estimated", "back").id}`, { included: true });
  p = (await P.productPublic(pid))!;
  assert.equal((await json("POST", `/api/products/${pid}/generate`, { requestKey: key(), confirm: true })).status, 409, "not approved yet");
  assert.equal((await json("POST", `/api/products/${pid}/approve`, { refIds: p.selection })).status, 400, "checklist required");
  assert.equal((await json("POST", `/api/products/${pid}/approve`, { refIds: [...p.selection].reverse(), checklist: true })).status, 409, "must match what was shown");
  assert.equal((await json("POST", `/api/products/${pid}/approve`, { refIds: p.selection, checklist: true })).status, 200);
  assert.equal((await P.productPublic(pid))!.approved, true);
  await json("PATCH", `/api/products/refs/${by("estimated", "back").id}`, { included: false });
  assert.equal((await P.productPublic(pid))!.approved, false, "changing the selection cancels approval");

  // Cleaned original alone → single-image endpoint with exactly that file.
  p = (await P.productPublic(pid))!;
  assert.deepEqual(p.selection, [by("cleaned").id]);
  await json("POST", `/api/products/${pid}/approve`, { refIds: p.selection, checklist: true });
  assert.equal((await json("POST", `/api/products/${pid}/generate`, { requestKey: key() })).status, 400, "generation needs confirm");
  engineCalls.length = 0;
  const gk = key();
  const [a, b] = await Promise.all([json("POST", `/api/products/${pid}/generate`, { requestKey: gk, confirm: true, detail: "standard" }), json("POST", `/api/products/${pid}/generate`, { requestKey: gk, confirm: true, detail: "standard" })]);
  assert.ok([a.status, b.status].includes(201) && [a.status, b.status].every((s) => [200, 201, 409].includes(s)));
  assert.equal(engineCalls.length, 1, "a double click submits once");
  assert.match(engineCalls[0].url, /\/image-to-3d$/);
  const cleanedBytes = fs.readFileSync(path.join(P.productDir(pid), path.basename(by("cleaned").url!)));
  assert.equal(engineCalls[0].body.image_url, `data:image/png;base64,${cleanedBytes.toString("base64")}`, "exactly the approved file");
  assert.equal(engineCalls[0].body.should_texture, false);
  const conv = await (a.status === 201 ? a : b).json();
  assert.equal(conv.productId, pid);
  const row = (await pool.query("SELECT meshy_task_id, status FROM conversions WHERE id = $1", [conv.id])).rows[0];
  assert.ok(row.meshy_task_id && row.status === "queued", "task id stored at once");
  assert.equal((await json("POST", `/api/products/${pid}/generate`, { requestKey: key(), confirm: true })).status, 409, "no second model while one is building");
  assert.equal((await P.productPublic(pid))!.models.length, 1, "model saved under the product");
  await pool.query("UPDATE conversions SET status = 'failed' WHERE product_id = $1", [pid]);
});

db("several real photos: order is kept, multi-image endpoint, at most 4, main photo required", async () => {
  const pid = await newProduct(3);
  let p = (await P.productPublic(pid))!;
  assert.equal(p.endpoint, "multi-image");
  const ids = p.refs.map((r) => r.id);
  await json("PATCH", `/api/products/refs/${ids[1]}`, { view: "side" });
  await json("POST", `/api/products/${pid}/order`, { refIds: [ids[0], ids[2], ids[1]] });
  p = (await P.productPublic(pid))!;
  assert.deepEqual(p.selection, [ids[0], ids[2], ids[1]]);
  await json("POST", `/api/products/${pid}/approve`, { refIds: p.selection, checklist: true });
  engineCalls.length = 0;
  assert.equal((await json("POST", `/api/products/${pid}/generate`, { requestKey: key(), confirm: true, detail: "high" })).status, 201);
  assert.match(engineCalls[0].url, /\/multi-image-to-3d$/);
  assert.equal(engineCalls[0].body.image_urls.length, 3);
  const file = (id: string) => fs.readFileSync(path.join(P.productDir(pid), path.basename(p.refs.find((r) => r.id === id)!.url!))).toString("base64");
  assert.deepEqual(engineCalls[0].body.image_urls.map((u: string) => u.split(",")[1]), [ids[0], ids[2], ids[1]].map(file), "approved order, no collage");
  await pool.query("UPDATE conversions SET status = 'failed' WHERE product_id = $1", [pid]);

  await P.addPhotos(pid, [{ buffer: await png("#444444"), mimetype: "image/png" }, { buffer: await png("#333333"), mimetype: "image/png" }]);
  p = (await P.productPublic(pid))!;
  assert.equal(p.approved, false, "new photos cancel approval");
  assert.equal((await json("POST", `/api/products/${pid}/approve`, { refIds: p.selection, checklist: true })).status, 400, "5 images is over the limit");
  for (const r of p.refs.slice(1)) await json("PATCH", `/api/products/refs/${r.id}`, { included: r.id !== ids[0] && p.refs.indexOf(r) < 3 });
  await json("PATCH", `/api/products/refs/${ids[0]}`, { included: false });
  p = (await P.productPublic(pid))!;
  assert.equal((await json("POST", `/api/products/${pid}/approve`, { refIds: p.selection, checklist: true })).status, 400, "main photo must stay in");
  assert.equal((await json("DELETE", `/api/products/refs/${ids[2]}`)).status, 200);
  assert.ok(!(await P.productPublic(pid))!.refs.some((r) => r.id === ids[2]));
});

db("engine refusal and ambiguous submit; Gemini missing does not block own photos; restart recovery", async () => {
  const pid = await newProduct(1);
  let p = (await P.productPublic(pid))!;
  await json("POST", `/api/products/${pid}/approve`, { refIds: p.selection, checklist: true });
  engineAnswer = () => new Response(JSON.stringify({ message: "Insufficient credits" }), { status: 402 });
  let r = await json("POST", `/api/products/${pid}/generate`, { requestKey: key(), confirm: true });
  let conv = await r.json();
  assert.equal(conv.status, "failed");
  assert.equal(conv.downloads.glb, undefined, "no stand-in model");
  engineAnswer = () => { throw new Error("socket hang up"); };
  r = await json("POST", `/api/products/${pid}/generate`, { requestKey: key(), confirm: true });
  conv = await r.json();
  assert.equal(conv.status, "unknown", "ambiguous submit is not repeated");
  engineAnswer = () => new Response(JSON.stringify({ result: `task-${Date.now()}-${Math.random()}` }), { status: 202 });

  const { config } = await import("../src/config.ts");
  const model = config.gemini.model;
  config.gemini.model = "";
  try {
    const cfg = await (await json("GET", "/api/products/config")).json();
    assert.deepEqual([cfg.gemini.ready, cfg.engineReady], [false, true]);
    assert.equal((await json("POST", `/api/products/${pid}/cleanup`, { refId: p.refs[0].id, confirm: true })).status, 503);
    assert.equal((await json("POST", `/api/products/${pid}/generate`, { requestKey: key(), confirm: true })).status, 201, "own photos still generate without Gemini");
  } finally { config.gemini.model = model; }

  await pool.query("INSERT INTO product_refs (id, product_id, kind, view, status, position) VALUES (gen_random_uuid(), $1, 'estimated', 'side', 'generating', 9)", [pid]);
  await P.startPrepRunner();
  P.stopPrepRunner();
  p = (await P.productPublic(pid))!;
  const lost = p.refs.find((x) => x.kind === "estimated")!;
  assert.equal(lost.status, "unknown");
  assert.match(lost.error!, /restarted/);
  assert.equal((await json("GET", `/files/products/${pid}/..%2f..%2f.env`)).status, 404);
  assert.equal((await json("GET", `/api/products/${pid}`)).status, 200);
  assert.ok((await (await json("GET", "/api/products")).json()).some((x: any) => x.id === pid), "product history persists");
});
