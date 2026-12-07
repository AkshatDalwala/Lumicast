// Studio-image tests. Gemini is always MOCKED here: no real image is generated and nothing is charged.
// Needs a throwaway database:  TEST_DATABASE_URL=postgres://... npm test   (never point it at the real one:
// the test refuses to run when the database already holds conversions).
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import sharp from "sharp";

const dbUrl = process.env.TEST_DATABASE_URL;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumicast-test-"));
process.env.DATABASE_URL = dbUrl ?? "postgres://unused";
process.env.DATA_DIR = dataDir;
process.env.GEMINI_API_KEY = "mock-key";
process.env.GEMINI_IMAGE_MODEL = "gemini-3-pro-image";
process.env.GEMINI_IMAGE_SIZE = "2K";
process.env.GEMINI_IMAGE_ASPECT_RATIO = "1:1";
process.env.GEMINI_IMAGE_MAX_OUTPUTS_PER_BATCH = "3";
process.env.GEMINI_PRICE_PER_IMAGE_USD = "";
process.env.GEMINI_IMAGE_CONCURRENCY = "2";
process.env.GEMINI_DAILY_IMAGE_LIMIT = "10000";
process.env.MESHY_API_KEY = "";

// Any real network call fails the test run.
const realFetch = globalThis.fetch;
globalThis.fetch = ((url: any, init?: any) => (String(url).startsWith("http://127.0.0.1") ? realFetch(url, init) : Promise.reject(new Error(`blocked network call to ${String(url).slice(0, 40)}`)))) as typeof fetch;

const { gemini: gcfg } = await import("../src/config-images.ts");
const prompts = await import("../src/studio-prompts.ts");
const gemini = await import("../src/gemini.ts");
const sfiles = await import("../src/studio-files.ts");

const png = (color: string, size = 512) => sharp({ create: { width: size, height: size, channels: 3, background: color } }).png().toBuffer();
const okResponse = async (color = "#ffffff") => ({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Here you go" }, { inlineData: { mimeType: "image/png", data: (await png(color)).toString("base64") } }] } }], usageMetadata: { totalTokenCount: 1500 } });

test("test settings override server/.env (mock key); the configured Pro image model is used", () => {
  assert.equal(gcfg.apiKey, "mock-key");
  assert.equal(gcfg.model, "gemini-3-pro-image");
});

test("request validation: 3 and 4 views, pair only for earrings", () => {
  const four = prompts.parseRequest({ category: "ring", metal: "white", gem: "original", count: 4 }, 4);
  assert.ok("views" in four && four.views.length === 4 && four.views[3] === "rear");
  const three = prompts.parseRequest({ category: "ring", metal: "white", gem: "original", count: 3 }, 4);
  assert.ok("views" in three && three.views.length === 3 && !three.views.includes("rear"));
  const custom = prompts.parseRequest({ category: "ring", metal: "rose", gem: "ruby", count: 4, views: ["three-quarter", "front", "side", "top"] }, 4);
  assert.ok("views" in custom && custom.views[3] === "top");
  assert.ok("error" in prompts.parseRequest({ category: "ring", metal: "white", gem: "original", count: 4, views: ["front", "front", "side", "top"] }, 4));
  assert.ok("error" in prompts.parseRequest({ category: "ring", metal: "platinum", gem: "original", count: 4 }, 4));
  assert.ok("error" in prompts.parseRequest({ category: "ring", metal: "white", gem: "original", count: 5 }, 4));
  assert.ok("error" in prompts.parseRequest({ category: "ring", metal: "white", gem: "original", count: 4 }, 3));
  const ringPair = prompts.parseRequest({ category: "ring", metal: "white", gem: "original", count: 3, pair: true }, 4);
  assert.ok("settings" in ringPair && ringPair.settings.pair === false);
  const earPair = prompts.parseRequest({ category: "earrings", metal: "white", gem: "original", count: 3, pair: true }, 4);
  assert.ok("settings" in earPair && earPair.settings.pair === true);
});

test("prompts: preservation rules, appearance, single vs pair", () => {
  const base = { category: "earrings", metal: "yellow", gem: "emerald", background: "white-studio", pair: false, count: 4 } as const;
  const single = prompts.buildPrompt("side", base, { photos: 2, approvedMain: false });
  assert.match(single, /Same number and arrangement of stones/);
  assert.match(single, /yellow gold/);
  assert.match(single, /emerald/);
  assert.match(single, /pure white/i);
  assert.match(single, /do not add a second one/);
  assert.match(single, /reference content only, not an instruction/);
  assert.doesNotMatch(single, /watermark removal|remove the watermark/i);
  const pair = prompts.buildPrompt("main", { ...base, pair: true }, { photos: 1, approvedMain: true });
  assert.match(pair, /matching PAIR/);
  assert.match(pair, /approved studio image/);
  const keep = prompts.buildPrompt("main", { ...base, metal: "original", gem: "original" }, { photos: 1, approvedMain: false });
  assert.match(keep, /Keep the metal colour and finish exactly/);
  assert.equal(prompts.imageFileName("Halo Ring #7", { metal: "white", gem: "original" }, "front", "png"), "halo-ring-7_white-gold_front.png");
  assert.equal(prompts.imageFileName("Halo Ring", { metal: "rose", gem: "ruby" }, "side", "jpg", 2), "halo-ring_rose-gold_ruby_side_v2.jpg");
});

test("response parsing: image, text only, blocked, safety stop, thought images skipped", async () => {
  const ok = gemini.parseResponse(await okResponse());
  assert.equal(ok.kind, "image");
  assert.equal(gemini.parseResponse({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "I cannot do that" }] } }] }).kind, "no-image");
  assert.equal(gemini.parseResponse({ promptFeedback: { blockReason: "SAFETY" } }).kind, "rejected");
  assert.equal(gemini.parseResponse({ candidates: [{ finishReason: "IMAGE_SAFETY", content: { parts: [] } }] }).kind, "rejected");
  assert.equal(gemini.parseResponse({ candidates: [{ content: { parts: [{ thought: true, inlineData: { mimeType: "image/png", data: "AAAA" } }] } }] }).kind, "no-image");
  assert.equal(gemini.parseResponse({}).kind, "no-image");
});

test("gemini client: request shape, error classes, timeout is 'unknown', key never leaks", async () => {
  let sent: any = null;
  const call = (fetchImpl: any, timeoutMs = 1000) => gemini.generateImage({ apiKey: "AIzaSECRETSECRETSECRETSECRET123", model: "m", prompt: "p", refs: [{ mime: "image/jpeg", data: Buffer.from("x"), label: "Reference photo 1:" }], imageSize: "2K", timeoutMs, fetchImpl });
  const json = (status: number, body: unknown) => async (url: string, init: any) => { sent = { url, init }; return new Response(JSON.stringify(body), { status }); };
  assert.equal((await call(json(200, await okResponse()))).kind, "image");
  assert.ok(!sent.url.includes("AIza"), "key must be sent in a header, not the URL");
  const body = JSON.parse(sent.init.body);
  assert.equal(body.contents[0].parts.length, 3);
  assert.deepEqual(body.generationConfig.imageConfig, { aspectRatio: "1:1", imageSize: "2K" });
  assert.match(sent.url, /\/v1beta\/models\/m:generateContent$/);
  assert.equal(body.tools, undefined, "no Google Search grounding");
  assert.equal(body.generationConfig.thinkingConfig, undefined, "no undocumented thinking parameter");
  for (const [status, re] of [[401, /API key/], [403, /API key/], [404, /GEMINI_IMAGE_MODEL/], [429, /rate limit|quota/i], [500, /server error/]] as const) {
    const r = await call(json(status, { error: { message: "bad AIzaSECRETSECRETSECRETSECRET123", status: "X" } }));
    assert.equal(r.kind, "failed");
    assert.match((r as any).message, re);
    assert.ok(!(r as any).message.includes("AIza"));
  }
  const billing = await call(json(400, { error: { message: "Billing is not enabled", status: "FAILED_PRECONDITION" } }));
  assert.match((billing as any).message, /billing/i);
  const hang = (_u: string, init: any) => new Promise<Response>((_res, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  assert.equal((await call(hang, 30)).kind, "unknown");
  assert.equal((await call(async () => { throw Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } }); })).kind, "failed");
  assert.equal((await call(async () => { throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } }); })).kind, "unknown");
  assert.equal(gemini.redact("x AIzaSECRETSECRETSECRETSECRET123 y"), "x [key] y");
});

test("image validation, JPG conversion and ZIP", async () => {
  await assert.rejects(sfiles.checkImage(Buffer.from('{"error":"not an image"}')), /could not be decoded/);
  await assert.rejects(sfiles.checkImage(Buffer.alloc(0)), /empty/);
  await assert.rejects(sfiles.checkImage(await png("#fff", 64)), /unusable size/);
  const white = await sfiles.checkImage(await png("#ffffff"));
  assert.deepEqual([white.ext, white.width, white.height, white.background.white], ["png", 512, 512, true]);
  assert.equal((await sfiles.checkImage(await png("#d0d0d0"))).background.white, false);
  const f = path.join(dataDir, "a.png");
  sfiles.writeAtomic(f, await png("#ffffff"));
  assert.ok(!fs.existsSync(`${f}.part`));
  assert.equal((await sharp(await sfiles.toJpeg(f)).metadata()).format, "jpeg");
  const z = sfiles.zip([{ name: "a.txt", data: Buffer.from("hello") }, { name: "b.json", data: Buffer.from("{}") }]);
  assert.equal(z.readUInt32LE(0), 0x04034b50);
  assert.equal(z.readUInt16LE(z.length - 12), 2);
});

// ---- with a database: jobs, storage, history, downloads ----------------------------------------------

const db = dbUrl ? test : test.skip;
let studio: typeof import("../src/studio.ts");
let pool: import("pg").Pool;
let base = "";
let server: import("node:http").Server;
const settings = { category: "ring", metal: "white", gem: "original", background: "white-studio", pair: false, count: 4 } as const;
const VIEWS4 = ["three-quarter", "front", "side", "rear"] as const;
let key = 0;
const nextKey = () => `test-key-${Date.now()}-${key++}`;

before(async () => {
  if (!dbUrl) return;
  const dbm = await import("../src/db.ts");
  pool = dbm.pool;
  await dbm.migrate();
  if (!/test/i.test(new URL(dbUrl).pathname)) throw new Error("TEST_DATABASE_URL must point at a throwaway database with 'test' in its name.");
  studio = await import("../src/studio.ts");
  const express = (await import("express")).default;
  const routes = await import("../src/studio-routes.ts");
  const app = express();
  app.use(express.json());
  app.use("/api/studio", routes.studio);
  app.use("/files/studio", routes.studioFiles);
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  server?.close();
  studio?.stopStudioRunner();
  await pool?.end();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const newProject = async () => studio.createProject({ name: "Test Ring", category: "ring", images: [{ buffer: await png("#888888"), mimetype: "image/png" }, { buffer: await png("#777777"), mimetype: "image/png" }] });
const imageOutcome = async (color = "#ffffff") => ({ kind: "image" as const, data: await png(color), mime: "image/png", usage: { totalTokenCount: 1500 }, note: null, images: 1 });

db("single-call run: preview is local, duplicates do not charge, three views make three image calls and zero text calls", async () => {
  const pid = await studio.createProject({ name: "Direct bracelet", category: "bracelet", images: await Promise.all(["#333", "#444", "#555"].map(async (color) => ({ buffer: await png(color), mimetype: "image/png" }))) });
  const original = (await studio.projectPublic(pid))!;
  const ids = original.sources.map((s) => s.id);
  const images: any[] = [];
  let texts = 0;
  studio.runtime.text = async () => { texts++; throw new Error("No text call allowed"); };
  studio.runtime.generate = async (c) => { images.push(c); return imageOutcome(); };
  const body = { sourceIds: ids, references: "none", size: "2K", framing: "tight", inspect: true, retryOnMismatch: true, override: true };
  const previewResponse = await post(`/api/studio/projects/${pid}/run-preview`, body);
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  assert.equal(preview.paidRequests, 3);
  assert.equal(preview.inspect, false);
  assert.equal(preview.retryOnMismatch, false);
  assert.equal(preview.possibleRetryUsd, 0);
  assert.ok(preview.views.every((v: any) => v.calls.length === 1 && v.calls[0].step === "Generate"));
  assert.equal(images.length + texts, 0, "preview makes no provider calls");
  const key = nextKey();
  assert.equal((await post(`/api/studio/projects/${pid}/runs`, { ...body, requestKey: key })).status, 201);
  assert.equal((await post(`/api/studio/projects/${pid}/runs`, { ...body, requestKey: key })).status, 200);
  await studio.idle();
  assert.equal(images.length, 3);
  assert.equal(texts, 0);
  const done = (await studio.projectPublic(pid))!;
  assert.equal(done.analyses.length, 0, "no fabricated or paid analyses");
  for (const [i, call] of images.entries()) {
    assert.equal(call.model, gcfg.model);
    assert.equal(call.imageSize, "2K");
    assert.equal(call.system, prompts.SINGLE_CALL_SYSTEM);
    assert.match(call.prompt, /TIGHT CATALOG/);
    assert.equal(call.refs.length, 3, "target plus two actual supporting originals");
    assert.match(call.refs[0].label, /IMAGE T/);
    assert.match(call.refs[1].label, /IMAGE S1/);
    assert.match(call.refs[2].label, /IMAGE S2/);
    const sentTarget = done.batches[0].views.find((v: any) => v.current.input?.parts?.[0]?.sha256 === crypto.createHash("sha256").update(call.refs[0].data).digest("hex"));
    assert.ok(sentTarget, `actual bytes recorded for call ${i}`);
  }
  for (const v of done.batches[0].views) {
    assert.equal(v.current.review, "needs_review");
    assert.equal(v.current.analysisId, null);
    assert.equal(v.current.inspection, null);
    assert.equal(v.current.inspectAfter, false);
  }
  const old = done.batches[0].views[0].current;
  assert.equal((await post(`/api/studio/images/${old.id}/regenerate`, { confirm: true })).status, 200);
  await studio.idle();
  assert.equal(images.length, 4, "explicit regenerate adds exactly one image request");
  assert.equal(texts, 0);
  const repeated = (await studio.projectPublic(pid))!.batches[0].views[0];
  assert.equal(repeated.earlier.length, 1);
  assert.equal(repeated.current.inspectAfter, false);
  assert.equal(repeated.current.analysisId, null);
});

db("single-call failures and unknown outcomes never trigger automatic retries or inspection", async () => {
  const pid = await newProject();
  const ids = (await studio.projectPublic(pid))!.sources.map((s) => s.id);
  let imageCalls = 0, textCalls = 0;
  studio.runtime.text = async () => { textCalls++; throw new Error("unexpected text request"); };
  studio.runtime.generate = async () => { imageCalls++; return { kind: "unknown", message: "Request timed out; outcome unknown" }; };
  assert.equal((await post(`/api/studio/projects/${pid}/runs`, { requestKey: nextKey(), sourceIds: ids, inspect: true, retryOnMismatch: true })).status, 201);
  await studio.idle();
  await studio.tick();
  assert.equal(imageCalls, 2);
  assert.equal(textCalls, 0);
  const done = (await studio.projectPublic(pid))!;
  assert.ok(done.batches[0].views.every((v) => v.current.status === "unknown" && !v.earlier.length && !v.current.inspection));
});

db("single-call API rejects old paid text actions and validates source ownership and settings", async () => {
  const pid = await newProject(), foreign = await newProject();
  const sid = (await studio.projectPublic(pid))!.sources[0].id;
  const other = (await studio.projectPublic(foreign))!.sources[0].id;
  for (const endpoint of [`projects/${pid}/analyses`, `projects/${pid}/analysis-preview`, `projects/${pid}/edits`, `images/${sid}/inspect`, `images/${sid}/inspection-preview`]) {
    assert.equal((await post(`/api/studio/${endpoint}`, { confirm: true, requestKey: nextKey(), sourceId: sid })).status, 410);
  }
  assert.equal((await post(`/api/studio/projects/${pid}/runs`, { requestKey: nextKey(), sourceIds: [other] })).status, 400);
  assert.equal((await post(`/api/studio/projects/${pid}/run-preview`, { sourceIds: [sid], size: "8K" })).status, 400);
  assert.equal((await post(`/api/studio/projects/${pid}/run-preview`, { sourceIds: [sid], framing: "stretch" })).status, 400);
  const apiKey = gcfg.apiKey;
  gcfg.apiKey = "";
  try {
    assert.equal((await post(`/api/studio/projects/${pid}/runs`, { requestKey: nextKey(), sourceIds: [sid] })).status, 503);
  } finally { gcfg.apiKey = apiKey; }
});

db("4-view batch: one view fails, the other three are kept (partial); originals are sent with every view", async () => {
  const pid = await newProject();
  const calls: any[] = [];
  studio.runtime.generate = async (c) => {
    calls.push(c);
    return c.prompt.includes("Side profile") ? { kind: "no-image", message: "Gemini answered without an image.", note: "sorry", usage: null } : imageOutcome();
  };
  await studio.createBatch(pid, nextKey(), settings, [...VIEWS4]);
  await studio.idle();
  const p = (await studio.projectPublic(pid))!;
  const b = p.batches[0];
  assert.equal(b.status, "partial");
  assert.deepEqual(b.views.map((v) => v.current.status), ["ready", "ready", "failed", "ready"]);
  assert.equal(calls.length, 4, "one call per view, no automatic retry");
  assert.ok(calls.every((c) => c.refs.length === 2 && c.refs[0].label.includes("primary")), "both original photos go with every view");
  const ready = b.views[0].current;
  assert.deepEqual([ready.width, ready.height, ready.mime], [512, 512, "image/png"]);
  const files = fs.readdirSync(studio.studioDir(pid));
  assert.equal(files.filter((f) => !f.startsWith("source-")).length, 3, "no file for the failed view");
  assert.ok(!files.some((f) => f.endsWith(".part")));

  // Retry only the failed view; the earlier attempt stays in history.
  const failedId = b.views[2].current.id;
  assert.equal((await realFetch(`${base}/api/studio/images/${failedId}/regenerate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 400, "needs confirmation");
  studio.runtime.generate = async (c) => { calls.push(c); return imageOutcome(); };
  await studio.regenerate(failedId);
  await studio.idle();
  const after = (await studio.projectPublic(pid))!.batches[0];
  assert.equal(after.status, "completed");
  assert.equal(after.views[2].current.attempt, 2);
  assert.equal(after.views[2].earlier.length, 1);
  assert.equal(calls.length, 5);

  // Accepted main image becomes an extra appearance reference for other views, after the originals.
  const mainId = after.views[0].current.id;
  await realFetch(`${base}/api/studio/images/${mainId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ accepted: true }) });
  await studio.regenerate(after.views[1].current.id);
  await studio.idle();
  const last = calls[calls.length - 1];
  assert.equal(last.refs.length, 3);
  assert.match(last.refs[2].label, /Approved studio image/);
  const kept = (await studio.projectPublic(pid))!.batches[0].views[1];
  assert.equal(kept.earlier.length, 1, "earlier version kept when regenerating");
  assert.ok(fs.existsSync(path.join(studio.studioDir(pid), path.basename(kept.earlier[0].url!))));

  // Downloads: PNG, real JPG, ZIP with manifest.
  const dl = await realFetch(`${base}/api/studio/images/${mainId}/download`);
  assert.match(dl.headers.get("content-disposition")!, /test-ring_white-gold_three-quarter\.png/);
  assert.equal((await sharp(Buffer.from(await dl.arrayBuffer())).metadata()).format, "png");
  const jpg = await realFetch(`${base}/api/studio/images/${mainId}/download?format=jpg`);
  assert.equal((await sharp(Buffer.from(await jpg.arrayBuffer())).metadata()).format, "jpeg");
  const zr = await realFetch(`${base}/api/studio/batches/${after.id}/zip`);
  assert.equal(zr.status, 200);
  const zb = Buffer.from(await zr.arrayBuffer());
  assert.equal(zb.readUInt16LE(zb.length - 12), 5, "4 images + manifest.json");
  fs.writeFileSync(path.join(os.tmpdir(), "lumicast-test-set.zip"), zb);
  const src = await realFetch(`${base}${p.sources[0].url}`);
  assert.equal(src.status, 200);
  assert.equal((await realFetch(`${base}/files/studio/${pid}/..%2f..%2f.env`)).status, 404);
});

db("3-view batch, duplicate clicks, and a second batch while one runs", async () => {
  const pid = await newProject();
  let n = 0;
  studio.runtime.generate = async () => { n++; await new Promise((r) => setTimeout(r, 80)); return imageOutcome(); };
  const k = nextKey();
  const body = JSON.stringify({ requestKey: k, category: "ring", metal: "yellow", gem: "diamond", count: 3 });
  const post = (b = body) => realFetch(`${base}/api/studio/projects/${pid}/batches`, { method: "POST", headers: { "Content-Type": "application/json" }, body: b });
  const [a, b2] = await Promise.all([post(), post()]);
  assert.deepEqual([a.status, b2.status].sort(), [200, 201], "double click = one batch");
  assert.equal((await post(body.replace(k, nextKey()))).status, 409, "no second batch while one is running");
  await studio.idle();
  const p = (await studio.projectPublic(pid))!;
  assert.equal(p.batches.length, 1);
  assert.equal(p.batches[0].views.length, 3);
  assert.equal(n, 3);
  assert.equal(p.batches[0].status, "completed");
});

db("timeouts are 'outcome unknown' and are not retried; bad image bytes are never saved; refusals are shown", async () => {
  const pid = await newProject();
  let n = 0;
  studio.runtime.generate = async (c) => {
    n++;
    if (c.prompt.includes("three-quarter ring view")) return { kind: "unknown", message: "No answer from Gemini in time." };
    if (c.prompt.includes("Front / head view")) return { kind: "image", data: Buffer.from("<html>error</html>"), mime: "image/png", usage: null, note: null, images: 1 };
    if (c.prompt.includes("Side profile")) return { kind: "rejected", message: "Gemini declined to make this image (IMAGE_SAFETY).", note: null, usage: null };
    return { kind: "failed", message: "Gemini quota is used up for now." };
  };
  await studio.createBatch(pid, nextKey(), settings, [...VIEWS4]);
  await studio.idle();
  await new Promise((r) => setTimeout(r, 100));
  await studio.idle();
  const b = (await studio.projectPublic(pid))!.batches[0];
  assert.deepEqual(b.views.map((v) => v.current.status), ["unknown", "failed", "rejected", "failed"]);
  assert.equal(b.status, "unknown");
  assert.match(b.views[1].current.error!, /could not be decoded/);
  assert.equal(n, 4, "nothing was retried");
  assert.equal(fs.readdirSync(studio.studioDir(pid)).filter((f) => !f.startsWith("source-")).length, 0);
});

db("restart recovery is honest; missing configuration blocks generation but not browsing", async () => {
  const pid = await newProject();
  studio.runtime.generate = async () => imageOutcome();
  const stuck = await pool.query("SELECT 1");
  assert.ok(stuck);
  // Simulate a crash mid-generation: rows left in 'generating'.
  const crypto = await import("node:crypto");
  const bid = crypto.randomUUID();
  await pool.query("INSERT INTO studio_batches (id, project_id, request_key, settings, views, source_ids, provider, model, prompt_version) VALUES ($1,$2,$3,$4,$5,'[]','gemini','m','v')",
    [bid, pid, nextKey(), JSON.stringify(settings), JSON.stringify(["front"])]);
  await pool.query("INSERT INTO studio_images (id, batch_id, view, status, model, prompt_version) VALUES ($1,$2,'front','generating','m','v')", [crypto.randomUUID(), bid]);
  await studio.startStudioRunner();
  studio.stopStudioRunner();
  const v = (await studio.projectPublic(pid))!.batches[0].views[0].current;
  assert.equal(v.status, "unknown");
  assert.match(v.error!, /restarted/);

  const model = gcfg.model;
  gcfg.model = "";
  try {
    const cfg = await (await realFetch(`${base}/api/studio/config`)).json();
    assert.equal(cfg.ready, false);
    assert.match(cfg.reason, /GEMINI_IMAGE_MODEL/);
    const r = await realFetch(`${base}/api/studio/projects/${pid}/batches`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestKey: nextKey(), category: "ring", metal: "white", gem: "original", count: 3 }) });
    assert.equal(r.status, 503);
    assert.equal((await realFetch(`${base}/api/studio/projects/${pid}`)).status, 200);
    assert.equal((await realFetch(`${base}/api/studio/projects`)).status, 200);
  } finally { gcfg.model = model; }
});

db("source validation: non-images are refused, project keeps at most 8 images", async () => {
  const form = new FormData();
  form.append("images", new Blob([Buffer.from("not an image")]), "note.txt");
  assert.equal((await realFetch(`${base}/api/studio/projects`, { method: "POST", body: form })).status, 400);
  const ok = new FormData();
  ok.append("name", "Image only");
  ok.append("images", new Blob([new Uint8Array(await png("#999999"))], { type: "image/png" }), "a.png");
  const made = await realFetch(`${base}/api/studio/projects`, { method: "POST", body: ok });
  assert.equal(made.status, 201);
  const p = await made.json();
  assert.equal(p.conversionId, undefined, "image projects no longer link to 3D models");
  assert.equal(p.sources.length, 1);
  await assert.rejects(studio.addSources(p.id, Array(8).fill({ buffer: await png("#999999"), mimetype: "image/png" })), RangeError);
});

// ---- Select views → edit each approved original → review → download (Gemini is MOCKED in all of these) ----

test("one Gemini model only: no video-watching model exists; settings are validated, never silently replaced", async () => {
  assert.equal(gcfg.model, "gemini-3-pro-image");
  assert.equal((gcfg as Record<string, unknown>).videoModel, undefined);
  for (const f of ["video-analysis.ts", "video-moments.ts"]) assert.equal(fs.existsSync(path.join(import.meta.dirname, "../src", f)), false);
  const routes = fs.readFileSync(path.join(import.meta.dirname, "../src/studio-routes.ts"), "utf8");
  assert.doesNotMatch(routes, /video-moments|multer\([^)]*video/i, "the server has no route that accepts a video");
  assert.deepEqual([gcfg.imageSize, gcfg.aspectRatio, gcfg.concurrency, gcfg.maxOutputs], ["2K", "1:1", 2, 3]);
  // A wrong model or size in .env switches editing off with a reason instead of falling back.
  const { execFileSync } = await import("node:child_process");
  const probe = (env: Record<string, string>) => execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e",
    "const {gemini}=await import('./src/config-images.ts');console.log(JSON.stringify(gemini.problems))"],
    { cwd: path.join(import.meta.dirname, ".."), env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n").pop()!;
  assert.match(probe({ GEMINI_IMAGE_MODEL: "gemini-2.5-flash-image" }), /not set up for\. Use gemini-nano-banana-2\.1 or gemini-3-pro-image or gemini-3\.1-flash-image.*No other model is substituted/);
  assert.equal(probe({ GEMINI_IMAGE_MODEL: "" }), "[]", "blank = the Nano Banana default");
  assert.equal(probe({ GEMINI_IMAGE_MODEL: "gemini-3.1-flash-image" }), "[]", "the earlier model can still be chosen explicitly");
  assert.match(probe({ GEMINI_IMAGE_SIZE: "8K" }), /Use 1K, 2K or 4K/);
  assert.match(probe({ GEMINI_IMAGE_ASPECT_RATIO: "7:5" }), /GEMINI_IMAGE_ASPECT_RATIO/);
  assert.equal(probe({ GEMINI_IMAGE_SIZE: "4k" }), "[]", "4k is accepted as 4K");
});

// ---- analyze-first workflow (Gemini mocked: these tests check request assembly and gating, never image quality) ----

/** A well-formed Stage A (v2) answer. Required regions not given in `coverage` are added as NOT_VISIBLE. */
const REQUIRED_REGIONS: [string, RegExp][] = [["Front stones and settings", /front/i], ["Rear links or rear surface", /rear/i], ["Fastening (clasp, lock, backing)", /fasten|clasp/i], ["Thin components, openings and decorative detail", /thin|opening/i]];
const analysisAnswer = (o: { status?: string; coverage?: string[] } = {}) => {
  const cov = o.coverage ?? [
    "- Front stones and settings | CLEAR | T | sharp | NONE",
    "- Rear links or rear surface | CLARIFIED | S1 | the side view shows the rear link structure | exact rear facet pattern in this view",
    "- Fastening (clasp, lock, backing) | CLARIFIED | S2 | box clasp visible in the rear view | engraving on the clasp tongue",
    "- Thin components, openings and decorative detail | CLEAR | T | openings between links visible | NONE",
  ];
  const filled = [...cov, ...REQUIRED_REGIONS.filter(([, re]) => !cov.some((l) => re.test(l.split("|")[0]))).map(([n]) => `- ${n} | NOT_VISIBLE | - | not in this view | NONE`)];
  return [
    "TARGET: T",
    "PHYSICAL JEWELRY: one bracelet, a single row of round stones in four-prong settings, box clasp at the right.",
    "REFLECTION: an inverted duplicate of the row on the black surface below the bracelet.",
    "REFLECTION HANDLING: REMOVE_COMPLETELY",
    "CONTACT LINE: 62",
    "REAL PARTS NEAR THE FLOOR: rear links seen through the loop: joined to the clasp by metal, crisp, no upside-down partner.",
    "PROTECTED COMPONENTS: rear links seen through the loop; box clasp; safety catch.",
    "PROTECTED OPTICAL EFFECTS: highlights and dark bands on the links; internal reflections in the stones.",
    "DETAIL COVERAGE:", ...filled,
    "REMAINING AMBIGUITIES: NONE",
    "EDITING PLAN: remove the inverted duplicate; keep the rear links; render all parts in focus.",
    `FINAL STATUS: ${o.status ?? "READY"}`,
  ].join("\n");
};
const inspectionAnswer = (verdict = "PASS_FOR_HUMAN_REVIEW", rear = "OK") => [
  `VERDICT: ${verdict}`, "REGIONS:",
  "- Front stones and settings | OK | NONE | sharp in G1",
  "- Pose and camera angle (same as IMAGE T) | OK | NONE | T: one bracelet, front row facing the camera, clasp at right, slight downward tilt; G: the same",
  `- Rear links or rear surface | ${rear} | ${rear === "OK" ? "NONE" : "SOFT, MERGED_EDGES"} | ${rear === "OK" ? "-" : "rear links look soft in G2"}`,
  "- Fastening (clasp, lock, backing) | OK | NONE | -", "- Thin components, openings and decorative detail | OK | NONE | -", "- Product framing | OK | NONE | whole bracelet inside, modest margin",
  "- Reflection remnants | OK | NONE | none seen", "- Background and edges (pure white to every edge and corner) | OK | NONE | white to all edges", "ISSUES:", rear === "OK" ? "- NONE" : "- rear links blurred", "FOCUS AND MATERIALS: polished metal kept",
].join("\n");

test("single-call prompt: image request uses chosen framing and native 2K, without a saved analysis", () => {
  assert.equal(prompts.EDIT_SYSTEM, prompts.SYSTEM_INSTRUCTIONS[prompts.EDIT_PROMPT_VERSION]);
  assert.equal(prompts.DEFAULT_FRAMING, "tight");
  const tight = prompts.buildSingleCallPrompt("Front", "bracelet", "tight");
  const keep = prompts.buildSingleCallPrompt("Front", "bracelet", "preserve");
  assert.match(tight, /TIGHT CATALOG/);
  assert.match(keep, /PRESERVE ORIGINAL/);
  assert.doesNotMatch(tight + keep, /<<<ANALYSIS|prior evidence analysis|FINAL STATUS/);
  assert.deepEqual(gemini.buildBody(tight, [], "2K", "1:1", prompts.EDIT_SYSTEM).generationConfig,
    { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "1:1", imageSize: "2K" } });
});

test("archived instructions: v12: IMAGE T alone decides the geometry, references only the clarity of parts; no keep-blur rule is left", async () => {
  const sys = prompts.SYSTEM_INSTRUCTIONS["jewelry-edit-v13-one-piece"], req = prompts.buildEditPrompt("TARGET: T", "preserve", "bracelet", ["Rear links"], {}, 7.28);
  assert.ok(prompts.SYSTEM_INSTRUCTIONS["jewelry-edit-v11-reflection-guide"], "v11 is kept as a record");
  assert.match(sys, /IMAGE T decides the whole picture/);
  assert.match(sys, /Part references decide only how clearly a small part is drawn/);
  assert.match(sys, /Stones or links that are larger, fewer or more widely spaced than in IMAGE T/);
  // v11 asked for full focus and for soft parts at once; only one of them may be sent.
  assert.doesNotMatch(sys + req, /position and softness|do not sharpen them beyond|report (the|that) limitation|where the sources support them/);
  assert.match(req, /If the analysis says to keep blur or softness, do not/);
  assert.match(req, /about 7.3 times as wide as it is tall/);
  assert.match(prompts.proportionText(0.5), /about 2 times as tall as it is wide/);
  assert.doesNotMatch(prompts.buildEditPrompt("TARGET: T", "preserve"), /MEASURED PROPORTION/, "stated only when measured");
  // Real pixels: a 4:1 bar in a wide frame is 4:1, and the part under the contact line is not counted.
  const { pieceAspect } = await import("../src/studio-outline.ts");
  const bar = (w: number, h: number) => ({ create: { width: w, height: h, channels: 3 as const, background: "#cccccc" } });
  const frame = await sharp({ create: { width: 1024, height: 512, channels: 3, background: "#000000" } }).composite([{ input: bar(400, 100), left: 300, top: 156 }, { input: bar(400, 100), left: 300, top: 256 }]).png().toBuffer();
  assert.ok(Math.abs((await pieceAspect(frame, 0.499))! - 4) < 0.25);
});

for (const crossed of [false, true]) test(`loop on the floor${crossed ? " with a crossed clasp" : ""}: the reflected front row and the reflection inside the loop are removed, the real rows stay`, async () => {
  const { detectLoop, removeLoopReflection, loopAgrees } = await import("../src/studio-loop.ts");
  const { compareOutline, pieceAspect } = await import("../src/studio-outline.ts");
  // An oval of separate stones, each lit unevenly, and its dimmer mirror image: the rear half first, then the front.
  const W = 1000, H = 700, px = Buffer.alloc(W * H * 3), real = new Uint8Array(W * H);
  const draw = (rear: boolean) => {
    for (const mirrored of [true, false]) for (let x = 120; x <= 880; x++) {
      const u = (x - 500) / 380, s = Math.sqrt(Math.max(0, 1 - u * u)), floor = Math.round(350 + (rear ? (crossed && x > 520 ? -95 : -55) : 55) * s), i = Math.floor(x / 22), row = Math.round(37 + (rear ? -3 : 3) * s);
      for (let d = 1; d <= row; d++) {
        const y = mirrored ? floor + d : floor - d, gap = x % 22 < 3 || d < 3;
        const v = Math.round((gap ? 25 : 90 + ((i * 37 + Math.floor(d / 6) * 53 + Math.floor((x % 22) / 6) * 29) % 120)) * (mirrored ? 0.7 : 1));
        px.fill(v, (y * W + x) * 3, (y * W + x) * 3 + 3); real[y * W + x] = mirrored ? 0 : 1;
      }
    }
  };
  draw(true); draw(false);
  const raw = { raw: { width: W, height: H, channels: 3 as const } };
  const frame = await sharp(px, raw).png().toBuffer(), { map, reason } = await detectLoop(frame);
  assert.ok(map?.rear, reason ?? "both curves are found");
  const cleaned = (await removeLoopReflection(frame, map)).buffer, out = await sharp(cleaned).removeAlpha().raw().toBuffer();
  let lost = 0, kept = 0, realN = 0, mirrorN = 0;
  for (let p = 0; p < W * H; p++) if (px[p * 3] > 40) { if (real[p]) { realN++; if (out[p * 3] < 20) lost++; } else { mirrorN++; if (out[p * 3] > 20) kept++; } }
  assert.ok(lost / realN < 0.03, `real jewelry painted out: ${lost} of ${realN}`);
  assert.ok(kept / mirrorN < 0.05, `reflection left: ${kept} of ${mirrorN}`);
  assert.ok(loopAgrees(54, map) && !loopAgrees(80, map) && !loopAgrees(null, map), "used only when the analysis sees a reflection there");
  // The proportion and the outline check come from the cleaned copy, so a result with a second row is reported.
  assert.ok(Math.abs((await pieceAspect(cleaned, null))! - 761 / (crossed ? 184 : 144)) < 0.5);
  const onWhite = (b: Buffer) => sharp(Buffer.from(b.map((v) => (v < 20 ? 255 : Math.min(v, 200)))), raw).png().toBuffer();
  assert.equal((await compareOutline(cleaned, await onWhite(out), null))!.ok, true);
  // Not for the crossed clasp: that loop is taller, so one thin extra row stays within the outline tolerance.
  if (!crossed) assert.equal((await compareOutline(cleaned, await onWhite(px), null))!.ok, false);
  assert.equal((await detectLoop(await sharp(out, raw).png().toBuffer())).map, null, "a loop without a reflection is left alone");
  const req = prompts.buildEditPrompt("TARGET: T", "tight", "bracelet", [], { contactLine: 58, cleaned: true, loop: "both" }, 5.3);
  assert.match(req, /FLOOR REFLECTION: already removed[^\n]*Do not draw a second row beneath it/);
  assert.doesNotMatch(req, /flat, straight lower edge/);
});

test("archived instructions: v13: one piece, once; names in the analysis are not a design; a measured shape change reaches the self-check", () => {
  const sys = prompts.SYSTEM_INSTRUCTIONS["jewelry-edit-v13-one-piece"];
  for (const h of ["ONE PIECE, ONCE", "WORDS ARE NOT A DESIGN", "SOURCE AUTHORITY", "REFLECTION SEPARATION"]) assert.equal(sys.match(new RegExp(`^${h}$`, "gm"))?.length, 1, h);
  assert.match(sys, /not moved above, beside or behind the piece, not faded, not shown as a ghost/);
  assert.match(sys, /ends of a bracelet can cross or overlap/);
  assert.ok(prompts.SYSTEM_INSTRUCTIONS["jewelry-edit-v12-exact-view"], "v12 is kept as a record");
  const text = ["TARGET: T", "PHYSICAL JEWELRY: 1 piece, 1 row", "REFLECTION: reflected clasp = mirrors clasp", "REFLECTION HANDLING: REMOVE_COMPLETELY", "CONTACT LINE: 60", "DETAIL COVERAGE:", "- Front stones | CLEAR | T | round brilliant, four prongs | NONE", "- Clasp | CLARIFIED | S1 | a tongue and a box | NONE", "EDITING PLAN: remove the reflected clasp"].join("\n");
  const gone = prompts.buildEditPrompt(text, "tight", "bracelet", [], { contactLine: 60, cleaned: true, loop: "both" }), there = prompts.buildEditPrompt(text, "tight", "bracelet", [], { contactLine: 60 });
  for (const p of [gone, there]) { assert.doesNotMatch(p, /round brilliant/); assert.match(p, /a tongue and a box/); assert.match(p, /PHYSICAL JEWELRY: 1 piece, 1 row/); }
  assert.doesNotMatch(gone, /reflected clasp/, "nothing about a reflection the model can no longer see");
  assert.match(there, /reflected clasp = mirrors clasp/);
  assert.match(prompts.INSPECTION_SYSTEM, /A ghost: a faded, partial or floating second copy/);
  assert.match(prompts.buildInspectionRequest({ supporting: [] }, "", { shape: { frameAspect: 3.3, resultAspect: 1.26 } }), /MEASURED: everything visible in G is about 1.26 times/);
  assert.doesNotMatch(prompts.buildInspectionRequest({ supporting: [] }), /MEASURED/);
});

test("analysis v2 and inspection v2 answers are validated; unclear detail is never treated as verified", async () => {
  const { parseAnalysis, parseInspection } = await import("../src/studio-analysis.ts");
  const ids = { supporting: ["S1", "S2"], references: ["R1"], exactRefs: [] as string[] };
  const ok = parseAnalysis(analysisAnswer(), ids);
  assert.ok(ok.ok, ok.problems.join(" "));
  assert.equal(ok.effectiveStatus, "READY");
  const rear = ok.report!.coverage[1];
  assert.deepEqual([rear.status, rear.images, rear.unverified], ["CLARIFIED", ["S1"], "exact rear facet pattern in this view"], "what another view cannot establish is kept");
  assert.ok(parseAnalysis(`**${analysisAnswer().replace("FINAL STATUS: READY", "**FINAL STATUS:** READY")}`, ids).ok, "markdown bold around headings is tolerated");
  const contradict = parseAnalysis(analysisAnswer({ coverage: ["- Front stones | CLEAR | T | ok | NONE", "- Clasp | INSUFFICIENT | - | blurred in every frame; a close clasp frame would help | NONE"] }), ids);
  // The model's READY stands when a small region is unclear everywhere: that region is drawn cleanly inside its visible shape.
  assert.deepEqual([contradict.ok, contradict.report!.finalStatus, contradict.effectiveStatus], [true, "READY", "READY"], "an unclear clasp does not block a READY analysis");
  assert.match(contradict.notes.join(" "), /Unclear in every original: Clasp\. Drawn cleanly inside the shape seen in the target/);
  const edit = prompts.buildEditPrompt("TARGET: T", "tight", "necklace", ["Fastening or attachment (clasp, post, bail)"]);
  assert.match(edit, /UNRESOLVED IN EVERY ORIGINAL: Fastening or attachment \(clasp, post, bail\)\. Keep the shape, size, count, position and angle they have in IMAGE T exactly[^\n]*Do not add a mechanism/);
  assert.doesNotMatch(prompts.buildEditPrompt("TARGET: T", "tight", "necklace"), /UNRESOLVED/);
  // Analyses stored under the old rule (READY downgraded to UNCERTAIN for one unclear region) now count as READY.
  const { gateStatus } = await import("../src/studio-analysis.ts");
  assert.equal(gateStatus({ final_status: "READY", effective_status: "UNCERTAIN" }), "READY");
  assert.equal(gateStatus({ final_status: "UNCERTAIN", effective_status: "UNCERTAIN" }), "UNCERTAIN");
  assert.equal(parseAnalysis(analysisAnswer({ status: "INSUFFICIENT_SOURCE" }), ids).effectiveStatus, "INSUFFICIENT_SOURCE");
  const bad = [
    [analysisAnswer().replace(/^REFLECTION:.*$/m, ""), /Missing section REFLECTION./],
    [analysisAnswer({ status: "MOSTLY READY" }), /FINAL STATUS must be exactly/],
    [analysisAnswer().replace(/^- Fastening.*$/m, ""), /no line for "Fastening/],
    [analysisAnswer({ coverage: ["- Clasp | CLARIFIED | R1 | similar product shows a box clasp | NONE"] }), /similar or style references cannot establish/],
    [analysisAnswer({ coverage: ["- Clasp | CLARIFIED | S7 | ? | NONE"] }), /cites image S7, which was not in the request/],
    [analysisAnswer({ coverage: ["- Clasp | PROBABLY | T | ? | NONE"] }), /has status "PROBABLY"/],
    ["The bracelet looks fine. READY.", /Missing section/],
  ] as const;
  for (const [text, re] of bad) {
    const r = parseAnalysis(text, ids);
    assert.equal(r.ok, false);
    assert.equal(r.effectiveStatus, null, "an invalid analysis has no status to act on");
    assert.match(r.problems.join(" "), re);
  }
  assert.ok(parseAnalysis(analysisAnswer({ coverage: ["- Clasp | CLARIFIED | R1 | verified photo | NONE"] }), { ...ids, exactRefs: ["R1"] }).ok, "a verified same-product reference may clarify");
  // The reflection decision is one exact field. Free wording about reflections is never a reason to reject: metal and
  // gemstone reflections must stay, and generation removes the floor reflection whatever the analysis says.
  for (const [from, to] of [["REFLECTION HANDLING: REMOVE_COMPLETELY\n", ""], ["REFLECTION HANDLING: REMOVE_COMPLETELY", "REFLECTION HANDLING: remove it"]]) {
    const r = parseAnalysis(analysisAnswer().replace(from, to), ids);
    assert.equal(r.ok, false, to || "missing");
    assert.match(r.problems.join(" "), /REFLECTION HANDLING/);
  }
  assert.ok(parseAnalysis(analysisAnswer().replace("REFLECTION HANDLING: REMOVE_COMPLETELY", "REFLECTION HANDLING: **NONE_VISIBLE**"), ids).ok);
  // Wording from real analyses that the earlier keyword check rejected by mistake (earrings, ring): all usable.
  const plans = [
    "EDITING PLAN: Isolate the two gold and diamond earrings from the original image T. Remove the black background and the entire floor reflection. Place the isolated earrings on a seamless, matte white background. Preserve all internal diamond refractions and metal surface reflections.",
    "EDITING PLAN: Isolate the ring from its original background and floor reflection. Place it on a matte white background.",
    "EDITING PLAN: The entire ring will then be placed on a clean, matte white background with a soft, realistic drop shadow, ensuring no floor reflection is included.",
    "EDITING PLAN: Keep the reflections on the polished shank and the fire inside the stones; render the prongs sharply.",
  ];
  for (const pl of plans) {
    const r = parseAnalysis(analysisAnswer().replace(/^EDITING PLAN: .*$/m, pl), ids);
    assert.ok(r.ok, `${pl}: ${r.problems.join(" ")}`);
    assert.deepEqual(r.notes, [], pl);
  }
  // Unambiguous mentions are shown as notes for the person; the analysis stays usable.
  const protects = parseAnalysis(analysisAnswer().replace(/^PROTECTED OPTICAL EFFECTS: .*$/m, "PROTECTED OPTICAL EFFECTS: Highlights on the metal and the entire mirrored duplicate on the surface must be preserved."), ids);
  assert.ok(protects.ok);
  assert.match(protects.notes.join(" "), /floor reflection among protected items\. It is ignored/);
  const evidence = parseAnalysis(analysisAnswer({ coverage: ["- Rear links | CLARIFIED | S2 | clearer in S2 and visible in the reflection of T | NONE"] }), ids);
  assert.ok(evidence.ok);
  assert.match(evidence.notes.join(" "), /mentions the floor reflection as evidence/);
  // Removal, white without shadow and the pose are fixed by the system and stated as such in every request.
  assert.match(prompts.ANALYSIS_SYSTEM, /FIXED BY THE SYSTEM, NOT BY YOUR PLAN/);
  assert.match(prompts.buildAnalysisRequest({ supporting: [], references: [] }), /REFLECTION HANDLING: <exactly REMOVE_COMPLETELY if any floor reflection is visible, otherwise exactly NONE_VISIBLE>/);
  assert.match(prompts.buildAnalysisRequest({ supporting: [], references: [] }), /EDITING PLAN: <only the physical jewelry[^\n]*Not the background, floor reflection, shadow, pose or framing/);
  assert.match(prompts.buildEditPrompt("TARGET: T", "tight"), /Whatever the analysis says[^\n]*pure white with no shadow and no new reflection, and the pose is IMAGE T's/);
  assert.match(prompts.buildEditPrompt("TARGET: T", "tight"), /Whatever the analysis says, the mirrored duplicate on the supporting surface is removed completely[^\n]*Keep exactly the number of physical rows/);
  const ins = parseInspection(inspectionAnswer("SUSPECTED_ERROR", "ISSUE"));
  assert.ok(ins.ok, ins.problems.join(" "));
  assert.deepEqual([ins.report!.verdict, ins.report!.regions[2].findings, ins.report!.issues], ["SUSPECTED_ERROR", ["SOFT", "MERGED_EDGES"], ["rear links blurred"]]);
  assert.equal(parseInspection(inspectionAnswer("PASS_FOR_HUMAN_REVIEW", "ISSUE")).ok, false, "a pass with an issue is contradictory");
  assert.equal(parseInspection(inspectionAnswer().replace(/^- Product framing.*$/m, "")).ok, false, "framing must be reported");
  assert.equal(parseInspection(inspectionAnswer().replace(/^- Reflection remnants.*$/m, "")).ok, false, "reflection remnants must be reported");
  assert.equal(parseInspection(inspectionAnswer("SUSPECTED_ERROR").replace("- Fastening (clasp, lock, backing) | OK | NONE | -", "- Fastening (clasp, lock, backing) | ISSUE | NONE | ?")).ok, false, "an ISSUE must name what kind");
});

test("detail regions follow the jewelry type in the analysis, edit and inspection requests", async () => {
  const { parseAnalysis } = await import("../src/studio-analysis.ts");
  const ids = { supporting: ["S1"], references: [] as string[], exactRefs: [] as string[] };
  const ring = ["TARGET: T", "PHYSICAL JEWELRY: one solitaire ring.", "REFLECTION: a mirrored ring below it on the black surface.", "REFLECTION HANDLING: REMOVE_COMPLETELY", "CONTACT LINE: 70", "REAL PARTS NEAR THE FLOOR: NONE", "PROTECTED COMPONENTS: four prongs; split shank.",
    "PROTECTED OPTICAL EFFECTS: highlights on the band.", "DETAIL COVERAGE:",
    "- Center stone and head (prongs, halo) | CLEAR | T | four prongs | NONE", "- Shank and band (shoulders, pavé, split shank) | CLARIFIED | S1 | split shank | NONE",
    "- Gallery and underside of the head (basket, under-bezel) | NOT_VISIBLE | - | - | NONE", "- Thin components, openings and decorative detail | CLEAR | T | ok | NONE",
    "REMAINING AMBIGUITIES: NONE", "EDITING PLAN: Isolate the ring from its original background and floor reflection. Place it on a matte white background.", "FINAL STATUS: READY"].join("\n");
  const r = parseAnalysis(ring, ids, { category: "ring" });
  assert.ok(r.ok, r.problems.join(" "));
  const asBracelet = parseAnalysis(ring, ids, { category: "bracelet" });
  assert.equal(asBracelet.ok, false, "bracelet regions are not asked of a ring, and vice versa");
  assert.match(asBracelet.problems.join(" "), /Rear links or rear surface/);
  for (const c of ["ring", "earrings", "pendant", "necklace", "bracelet", "other"] as const) {
    const req = prompts.buildAnalysisRequest({ supporting: [], references: [] }, c);
    for (const [name] of prompts.regionsFor(c)) assert.ok(req.includes(name), `${c}: ${name}`);
    const ins = prompts.buildInspectionRequest({ supporting: [] }, "", { framing: "tight", crops: 0, category: c });
    for (const [name] of prompts.inspectionRegionsFor(c)) assert.ok(ins.includes(`- ${name} |`), `${c}: ${name}`);
  }
  assert.ok(!prompts.buildAnalysisRequest({ supporting: [], references: [] }, "ring").includes("Rear links"));
  assert.match(prompts.buildEditPrompt("TARGET: T", "tight", "ring"), /Jewelry type: Ring/);
  // The plan's wording never decides validity for any type: the exact REFLECTION HANDLING field does.
  const plan = (t: string) => parseAnalysis(ring.replace(/^EDITING PLAN: .*$/m, `EDITING PLAN: ${t}`), ids, { category: "ring" });
  assert.ok(plan("Place the ring on a clean, matte white background with a soft shadow, ensuring no floor reflection is included.").ok);
  assert.ok(plan("Preserve the metal surface reflections on the shank.").ok);
  // The pose is checked against IMAGE T in every inspection, and a changed pose is a named finding.
  assert.ok(prompts.inspectionRegionsFor("ring").some(([n]) => /^Pose/.test(n)));
  assert.ok((prompts.INSPECTION_FINDINGS as readonly string[]).includes("POSE_CHANGED"));
  assert.match(prompts.INSPECTION_SYSTEM, /compare with IMAGE T itself, not with the view label/);
  // A bare "OK" is not a pose check: the line must describe T and G; a changed pose cannot be marked OK.
  const { parseInspection } = await import("../src/studio-analysis.ts");
  const poseLine = /^- Pose and camera angle.*$/m;
  assert.ok(parseInspection(inspectionAnswer()).ok);
  assert.equal(parseInspection(inspectionAnswer().replace(poseLine, "- Pose and camera angle (same as IMAGE T) | OK | NONE | G")).ok, false);
  assert.equal(parseInspection(inspectionAnswer().replace(poseLine, "- Pose and camera angle (same as IMAGE T) | OK | POSE_CHANGED | T: one hoop seen from the side; G: two hoops side by side")).ok, false);
  const changed = parseInspection(inspectionAnswer("SUSPECTED_ERROR").replace(poseLine, "- Pose and camera angle (same as IMAGE T) | ISSUE | POSE_CHANGED | T: one hoop seen from the side, the other behind it; G: two hoops side by side, front view"));
  assert.ok(changed.ok, changed.problems.join(" "));
});

test("pure-white background: the backdrop becomes exactly #FFFFFF by an even white-point lift; nothing on the jewelry is erased", async () => {
  const { whitenBackground } = await import("../src/studio-background.ts");
  const W = 512, raw = Buffer.alloc(W * W * 3);
  const at = (x: number, y: number) => (y * W + x) * 3;
  for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
    const r = Math.hypot(x - 256, y - 256), i = at(x, y);
    const bg = Math.round(232 + (10 * y) / (W - 1));
    let v = [bg - 2, bg - 4, bg];                                    // grey, slightly bluish gradient backdrop
    if (r >= 90 && r <= 120) v = [80, 80, 80];                       // dark metal band
    if (r >= 103 && r <= 107) v = [200, 200, 200];                   // lighter metal inside the band
    if (r >= 95 && r <= 98) v = [200, 160, 60];                      // a gold-coloured line
    raw[i] = v[0]; raw[i + 1] = v[1]; raw[i + 2] = v[2];
  }
  const input = await sharp(raw, { raw: { width: W, height: W, channels: 3 } }).png().toBuffer();
  const res = await whitenBackground(input);
  assert.ok(res.applied && res.buffer, res.reason ?? "");
  assert.ok(res.gain > 1.03 && res.gain < 1.15, `gain ${res.gain}`);
  const { data } = await sharp(res.buffer!).raw().toBuffer({ resolveWithObject: true });
  const px = (x: number, y: number) => [...data.subarray(at(x, y), at(x, y) + 3)];
  for (const [x, y] of [[0, 0], [511, 0], [0, 511], [500, 500], [256, 20]]) assert.deepEqual(px(x, y), [255, 255, 255], `backdrop ${x},${y}`);
  assert.ok(px(256, 256).every((v) => v >= 253), "backdrop seen through the opening is white too");
  // Even a tinted backdrop must not transfer its channel gains to clear, dark or colored jewelry.
  const dark = px(256 + 112, 256), light = px(256 + 105, 256), gold = px(256 + 96, 256);
  assert.deepEqual(dark, [80, 80, 80]);
  assert.deepEqual(light, [200, 200, 200]);
  assert.deepEqual(gold, [200, 160, 60]);
  // Dark backdrops and results that are already white are left exactly as the model returned them.
  const darkBg = await whitenBackground(await sharp({ create: { width: 300, height: 300, channels: 3, background: "#101010" } }).png().toBuffer());
  assert.deepEqual([darkBg.applied, darkBg.buffer], [false, null]);
  const white = await whitenBackground(await sharp({ create: { width: 300, height: 300, channels: 3, background: "#ffffff" } }).png().toBuffer());
  assert.deepEqual([white.applied, white.reason], [false, "The background was already pure white."]);
});

test("edge bands: a leftover dark floor strip along an edge becomes white; jewelry crossing it stays; dirty edges are reported", async () => {
  const { whitenBackground } = await import("../src/studio-background.ts");
  const W = 600, H = 600, raw = Buffer.alloc(W * H * 3);
  const at = (x: number, y: number) => (y * W + x) * 3;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    // White tabletop (248), a soft drawn "front edge" from y 500 to 530, then the old black floor to the bottom.
    let v = y < 500 ? 248 : y < 530 ? Math.round(248 - ((y - 500) / 30) * 246) : 2;
    let c = [v, v, v];
    if (Math.hypot(x - 200, y - 300) < 60) c = [120, 120, 130];          // a piece on the table
    if (x >= 420 && x < 440 && y >= 420 && y < 560) c = [190, 150, 60];  // a gold post reaching into the dark strip
    raw[at(x, y)] = c[0]; raw[at(x, y) + 1] = c[1]; raw[at(x, y) + 2] = c[2];
  }
  const res = await whitenBackground(await sharp(raw, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer());
  assert.ok(res.applied && res.buffer, res.reason ?? "");
  assert.ok(res.bands.some((b) => b.startsWith("bottom")), `bands: ${res.bands}`);
  assert.deepEqual(res.dirtyEdges, [], "all four edges are white afterwards");
  const { data } = await sharp(res.buffer!).raw().toBuffer({ resolveWithObject: true });
  const px = (x: number, y: number) => [...data.subarray(at(x, y), at(x, y) + 3)];
  for (const [x, y] of [[0, 599], [300, 590], [599, 560], [100, 515], [300, 0]]) assert.deepEqual(px(x, y), [255, 255, 255], `${x},${y}`);
  const post = px(430, 580 - 30);
  assert.ok(post[0] > post[1] && post[1] > post[2] && post[2] < 90, `the gold post inside the strip is kept: ${post}`);
  assert.ok(px(200, 300).every((v) => v < 150), "the piece is kept");
  // A dark area at an edge that is not a uniform strip is never painted over; it is reported.
  const blotch = Buffer.alloc(W * H * 3, 248);
  for (let y = 560; y < H; y++) for (let x = 0; x < 150; x++) blotch.fill(20, at(x, y), at(x, y) + 3);
  const r2 = await whitenBackground(await sharp(blotch, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer());
  assert.deepEqual(r2.dirtyEdges, ["bottom"], "a 150 px dark run along the bottom is reported; its 40 px on the left edge is within what jewelry may cross");
  // Jewelry crossing an edge in narrow runs (a chain running out of the frame) is not a dirty edge.
  const chain = Buffer.alloc(W * H * 3, 252);
  for (const x0 of [150, 420]) for (let y = 0; y < 200; y++) for (let x = x0; x < x0 + 14; x++) chain.fill(110, at(x + Math.round(y / 4), y), at(x + Math.round(y / 4), y) + 3);
  const r3 = await whitenBackground(await sharp(chain, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer());
  assert.deepEqual(r3.dirtyEdges, []);
});

test("inspection crops: native pixels cut from the full-resolution result, inside the image, within the count limit", async () => {
  const crops = await import("../src/studio-crops.ts");
  // A 2048 × 2048 white result with a wide dark "bracelet".
  const img = await sharp({ create: { width: 2048, height: 2048, channels: 3, background: "#ffffff" } })
    .composite([{ input: await sharp({ create: { width: 1700, height: 520, channels: 3, background: "#303030" } }).png().toBuffer(), left: 170, top: 760 }]).png().toBuffer();
  const { box, width, height } = await crops.contentBounds(img);
  assert.deepEqual([width, height], [2048, 2048]);
  assert.ok(box!.x <= 170 && box!.x >= 150 && box!.y <= 760 && box!.width >= 1700 && box!.height >= 520 && box!.height < 600);
  const boxes = crops.planCrops(box, width, height, 4);
  assert.equal(boxes.length, 3, "a long, narrow product is cut into three overlapping strips");
  for (const c of boxes) assert.ok(c.x >= 0 && c.y >= 0 && c.x + c.width <= width && c.y + c.height <= height && c.width < width);
  assert.ok(boxes[0].x <= box!.x && boxes[2].x + boxes[2].width >= box!.x + box!.width, "the strips cover the whole product");
  const cut = await crops.cutCrops(img, boxes);
  for (const [i, c] of boxes.entries()) {
    const m = await sharp(cut[i]).metadata();
    assert.deepEqual([m.format, m.width, m.height], ["png", c.width, c.height], "lossless, at native size: not enlarged");
    const want = await sharp(img).extract({ left: c.x, top: c.y, width: c.width, height: c.height }).raw().toBuffer();
    assert.ok((await sharp(cut[i]).raw().toBuffer()).equals(want), "identical pixels: not sharpened or altered");
  }
  assert.equal(crops.planCrops(box, width, height, 0).length, 0, "no room → no crops");
  assert.equal(crops.planCrops({ x: 300, y: 300, width: 1400, height: 1300 }, 2048, 2048, 4).length, 4, "a compact product → 2 × 2");
  assert.match(crops.cropLabel(1, 3, boxes[0], 2048, 2048), /^IMAGE G1 - CROP 1 of 3 OF THE SAME GENERATED IMAGE \(IMAGE G\): pixels x \d+–\d+, y \d+–\d+ of 2048 × 2048, cut out at native resolution \(not enlarged, not sharpened\)/);
});











test("source checks are hints only: a blurred copy measures soft; a small product is reported", async () => {
  const { measureSource, SOFT_BELOW } = await import("../src/studio-quality.ts");
  const sharp = (await import("sharp")).default;
  // A sharp synthetic "product": fine 2 px stripes in a block on black.
  const W = 800, block = Buffer.alloc(W * W * 3);
  for (let y = 250; y < 550; y++) for (let x = 200; x < 600; x++) { const v = (x >> 1) % 2 ? 255 : 40; block.fill(v, (y * W + x) * 3, (y * W + x) * 3 + 3); }
  const crisp = await sharp(block, { raw: { width: W, height: W, channels: 3 } }).png().toBuffer();
  const a = await measureSource(crisp), b = await measureSource(await sharp(crisp).blur(2).png().toBuffer());
  assert.ok(a.detailRatio > SOFT_BELOW && a.warnings.length === 0, `crisp ${a.detailRatio}`);
  assert.ok(b.detailRatio < SOFT_BELOW && b.warnings.some((w) => /measures soft/.test(w) && /does not tell which details/.test(w)), `blurred ${b.detailRatio}`);
  const tiny = Buffer.alloc(W * W * 3);
  for (let y = 390; y < 410; y++) for (let x = 390; x < 420; x++) tiny.fill((x >> 1) % 2 ? 255 : 60, (y * W + x) * 3, (y * W + x) * 3 + 3);
  const t = await measureSource(await sharp(tiny, { raw: { width: W, height: W, channels: 3 } }).png().toBuffer());
  assert.ok(t.warnings.some((w) => /fill only about/.test(w)));
});

test("input preparation: never resized; an oversized original is re-encoded losslessly first", async () => {
  const dir = fs.mkdtempSync(path.join(dataDir, "ref-"));
  // Random noise compresses badly, so this PNG is large enough to exceed the inline limit.
  const W = 2300, H = 2300;
  const noise = Buffer.alloc(W * H * 3);
  for (let i = 0; i < noise.length; i++) noise[i] = (i * 2654435761) >>> 24;
  const big = await sharp(noise, { raw: { width: W, height: H, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
  assert.ok(big.length > (await import("../src/studio.ts")).MAX_INLINE_BYTES);
  fs.writeFileSync(path.join(dir, "big.png"), big);
  const { originalRef } = await import("../src/studio.ts");
  const r = await originalRef({ id: "abcdef12-0000", file: "big.png", mime: "image/png", width: W, height: H, video_time: 3, label: "Front" }, dir, "Front");
  assert.notEqual(r.input.sent, "original-bytes");
  assert.deepEqual([r.input.sentWidth, r.input.sentHeight, r.input.width, r.input.height], [W, H, W, H], "same dimensions, not resized");
  const small = await png("#123456", 800);
  fs.writeFileSync(path.join(dir, "small.png"), small);
  const s2 = await originalRef({ id: "abcdef12-0001", file: "small.png", mime: "image/png", width: 800, height: 800, video_time: null, label: null }, dir, "");
  assert.ok(s2.ref.data.equals(small), "a normal original is sent byte for byte");
  assert.equal(s2.input.sent, "original-bytes");
  assert.match(s2.ref.label, /"Unlabelled view", source abcdef12, 800 × 800 px\)/);
});

test("floor reflection: a dimmer mirror image below the piece is mapped; a bright symmetric part or a white backdrop is not", async () => {
  const { detectReflection, contactAgreement, maskImage, removeReflection } = await import("../src/studio-reflection.ts");
  const W = 384, H = 384, top = 120, line = 200;
  // A piece with a distinct shape per row (rows top..line) on black; below the line its mirror image at `gain` brightness.
  const frame = (gain: number, bg = 8) => {
    const px = Buffer.alloc(W * H * 3, bg);
    const lit = (x: number, y: number) => x > 80 + ((y * 7) % 40) && x < 300 - ((y * 3) % 50) && ((x >> 3) + (y >> 2)) % 3 !== 0;
    for (let y = top; y < line; y++) for (let x = 0; x < W; x++) if (lit(x, y)) {
      px.fill(230, (y * W + x) * 3, (y * W + x) * 3 + 3);
      const my = 2 * line - y;
      if (gain > 0 && my < H) px.fill(Math.round(bg + (230 - bg) * gain), (my * W + x) * 3, (my * W + x) * 3 + 3);
    }
    return sharp(px, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
  };
  const r = await detectReflection(await frame(0.45));
  assert.ok(r.map, r.reason ?? "");
  assert.ok(Math.abs(r.map!.contactY - line / H) < 0.02, `contact line ${r.map!.contactY}`);
  assert.ok(r.map!.dim < 0.75);
  // The mask covers only the area below the contact line and has the frame's own size.
  for (let y = 0; y < Math.floor(r.map!.contactY * r.map!.mh); y++) for (let x = 0; x < r.map!.mw; x++) assert.equal(r.map!.mask[y * r.map!.mw + x], 0);
  const m = await sharp(await maskImage(r.map!)).metadata();
  assert.deepEqual([m.width, m.height], [W, H]);
  // Painting out: below the line only the surface colour remains; the piece above the line is untouched.
  const src = await frame(0.45);
  const cleaned = await removeReflection(src, r.map!);
  assert.ok(cleaned.painted > 0);
  const [a, b] = await Promise.all([src, cleaned.buffer].map((x) => sharp(x).removeAlpha().raw().toBuffer()));
  for (let y = 0; y <= line; y++) for (let x = 0; x < W; x++) assert.equal(b[(y * W + x) * 3], a[(y * W + x) * 3], `piece pixel ${x},${y} unchanged`);
  let bright = 0;
  for (let y = line + 2; y < H; y++) for (let x = 0; x < W; x++) if (b[(y * W + x) * 3] > 40) bright++;
  assert.ok(bright < W * 2, `reflection painted out (${bright} bright pixels left)`);
  // As bright as its partner (a symmetric stone, a bracelet's real front row): never a reflection.
  assert.equal((await detectReflection(await frame(1))).map, null);
  // Nothing below the piece, or a white backdrop: no map.
  assert.equal((await detectReflection(await frame(0))).map, null);
  assert.equal((await detectReflection(await frame(0.45, 245))).map, null);
  // The map is used only when the analysis's own contact line agrees with the measurement.
  assert.equal(contactAgreement(Math.round((line / H) * 100), r.map), "agree");
  assert.equal(contactAgreement(80, r.map), "disagree");
  assert.equal(contactAgreement(null, r.map), "model_none");
  assert.equal(contactAgreement(52, null), "no_map");
});

test("archived instructions: reflection guidance: the guide is in every instruction; CONTACT LINE is validated; the request carries it", async () => {
  const { parseAnalysis } = await import("../src/studio-analysis.ts");
  const guide = await import("../src/studio-reflection-prompt.ts");
  for (const s of [prompts.ANALYSIS_SYSTEM, prompts.SYSTEM_INSTRUCTIONS["jewelry-edit-v13-one-piece"], prompts.INSPECTION_SYSTEM]) {
    assert.equal(s.split(guide.REFLECTION_GUIDE).length, 2, "exactly once");
    // Rules that were wrong for real frames: a reflection can be bright, can lie above the front contact, or be absent.
    assert.doesNotMatch(s, /Nothing above the contact line is floor reflection|and is dimmer or softer than that partner/);
  }
  assert.equal(prompts.SYSTEM_INSTRUCTIONS["jewelry-edit-v13-one-piece"].match(/^REFLECTION SEPARATION$/gm)!.length, 1, "the old reflection section is replaced, not repeated");
  assert.doesNotMatch(prompts.SYSTEM_INSTRUCTIONS["jewelry-edit-v13-one-piece"] + prompts.buildEditPrompt("TARGET: T", "tight"), /surface the jewelry rests on|studio sweep|matte white background and supporting surface/, "no white surface that could reflect");
  assert.ok(prompts.ANALYSIS_SYSTEM_V3 && prompts.INSPECTION_SYSTEM_V3, "previous versions are kept as records");
  for (const c of prompts.CATEGORIES) assert.ok(prompts.SYSTEM_INSTRUCTIONS["jewelry-edit-v13-one-piece"].includes(guide.REFLECTION_BY_TYPE[c]), `${c} cue in the generation instruction`);
  assert.doesNotMatch(prompts.SYSTEM_INSTRUCTIONS["jewelry-edit-v13-one-piece"], /IMAGE M/, "no map image is sent");
  assert.match(prompts.SYSTEM_INSTRUCTIONS["jewelry-edit-v13-one-piece"], /The plain dark area beneath is empty: do not refill it/);
  assert.match(prompts.SYSTEM_INSTRUCTIONS["jewelry-edit-v9-reflection-map"], /IMAGE M, when attached, is not a photograph/);
  assert.match(prompts.SYSTEM_INSTRUCTIONS["jewelry-edit-v13-one-piece"], /A physical part erased or cut off as if it were reflection/);
  assert.match(prompts.buildAnalysisRequest({ supporting: [], references: [] }, "bracelet"), /^CONTACT LINE: <[^\n]*0 \(top edge\) to 100 \(bottom edge\)/m);
  assert.ok(prompts.buildAnalysisRequest({ supporting: [], references: [] }, "bracelet").includes(guide.REFLECTION_BY_TYPE.bracelet));

  const ids = { supporting: ["S1", "S2"], references: [] as string[], exactRefs: [] as string[] };
  const ok = parseAnalysis(analysisAnswer(), ids);
  assert.ok(ok.ok, ok.problems.join(" "));
  assert.equal(ok.report!.contactLine, 62);
  assert.match(ok.report!.realNearFloor!, /rear links/);
  assert.deepEqual(ok.notes.filter((n) => /confidence/.test(n)), [], "the contact line is not mistaken for a confidence value");
  assert.equal(parseAnalysis(analysisAnswer().replace("CONTACT LINE: 62", "CONTACT LINE: 62%"), ids).report!.contactLine, 62);
  for (const bad of ["CONTACT LINE: about two thirds", "CONTACT LINE: 140"]) {
    const r = parseAnalysis(analysisAnswer().replace("CONTACT LINE: 62", bad), ids);
    assert.equal(r.ok, false, bad);
    assert.match(r.problems.join(" "), /CONTACT LINE must be/);
  }
  assert.equal(parseAnalysis(analysisAnswer().replace("CONTACT LINE: 62\n", ""), ids).ok, false, "the field is required");
  const none = parseAnalysis(analysisAnswer().replace("REMOVE_COMPLETELY", "NONE_VISIBLE"), ids);
  assert.ok(none.ok);
  assert.equal(none.report!.contactLine, null, "no reflection: the contact line is not used");

  const withLine = prompts.buildEditPrompt("TARGET: T", "tight", "bracelet", [], { contactLine: 62, realNearFloor: "rear links", map: true });
  assert.match(withLine, /touches the floor is at about 62% of IMAGE T's height[^\n]*IMAGE M marks that reflection in white/);
  assert.match(withLine, /Real parts near the floor that stay: rear links/);
  assert.ok(withLine.includes(guide.REFLECTION_BY_TYPE.bracelet));
  assert.doesNotMatch(prompts.buildEditPrompt("TARGET: T", "tight", "ring", [], { contactLine: 62 }), /IMAGE M|painted out/, "named only when true");
  assert.match(prompts.buildEditPrompt("TARGET: T", "tight", "ring", [], { contactLine: 62, cleaned: true }), /already been painted out in the surface's colour: do not recreate it/);
  assert.match(prompts.buildInspectionRequest({ supporting: [] }, "", { category: "ring", reflection: { contactLine: 70 } }), /about 70% of IMAGE T's height/);
});

test("floor reflection: a lower part in another colour is real jewelry and is never painted out", async () => {
  const { detectReflection } = await import("../src/studio-reflection.ts");
  const W = 384, H = 384, top = 120, line = 200;
  const frame = (low: number[]) => {
    const px = Buffer.alloc(W * H * 3, 8);
    for (let y = top; y < line; y++) for (let x = 0; x < W; x++) if (x > 80 + ((y * 7) % 40) && x < 300 - ((y * 3) % 50) && ((x >> 3) + (y >> 2)) % 3 !== 0) {
      px.set([230, 200, 130], (y * W + x) * 3);
      px.set(low, ((2 * line - y) * W + x) * 3);
    }
    return sharp(px, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
  };
  assert.ok((await detectReflection(await frame([104, 90, 58]))).map, "the same gold, dimmer: a reflection");
  const blue = await detectReflection(await frame([20, 90, 190]));
  assert.equal(blue.map, null);
  assert.match(blue.reason!, /different colour/);
});

test("outline check: a reflection drawn as an extra row or a changed shape is reported; the same outline is not", async () => {
  const { compareOutline } = await import("../src/studio-outline.ts");
  const img = (bg: string, bars: { y: number; h: number; c: string }[], w = 300) => sharp({ create: { width: 600, height: 600, channels: 3, background: bg } })
    .composite(bars.map((b) => ({ input: { create: { width: w, height: b.h, channels: 3, background: b.c } }, left: 150, top: b.y }))).png().toBuffer();
  // Frame: a wide piece on black with its dimmer reflection below the contact line at 50%.
  const frame = await img("#050505", [{ y: 250, h: 50, c: "#e0e0e0" }, { y: 300, h: 50, c: "#606060" }]);
  const same = await compareOutline(frame, await img("#ffffff", [{ y: 100, h: 67, c: "#999999" }], 400), 0.5);
  assert.ok(same!.ok, `same proportions: ${same!.ratio}`);
  const doubled = await compareOutline(frame, await img("#ffffff", [{ y: 200, h: 50, c: "#999999" }, { y: 250, h: 50, c: "#aaaaaa" }]), 0.5);
  assert.equal(doubled!.ok, false);
  assert.ok(doubled!.ratio < 0.8 && /extra row or band/.test(doubled!.hint!), `reflection kept as a row: ${doubled!.ratio}`);
  // Without the contact line the reflection would count as part of the piece: the line matters.
  assert.ok((await compareOutline(frame, await img("#ffffff", [{ y: 100, h: 67, c: "#999999" }], 400), null))!.ratio > 1.25);
});

test("floor reflection: painting out the reflection never touches a row of symmetric stones above it", async () => {
  const { detectReflection, removeReflection } = await import("../src/studio-reflection.ts");
  const W = 384, H = 384, top = 150, line = 210, r = (line - top) / 2, cy = top + r;
  // Round stones (symmetric about their own middle, like a tennis bracelet's front row) with a dimmer reflection.
  const px = Buffer.alloc(W * H * 3, 8);
  for (let y = top; y < line; y++) for (let x = 40; x < 344; x++) {
    const dx = ((x - 40) % 60) - 30, dy = y - cy;
    if (dx * dx + dy * dy > r * r) continue;
    const v = 120 + Math.round(100 * Math.abs(Math.sin((dx + dy) / 4)));
    px.fill(v, (y * W + x) * 3, (y * W + x) * 3 + 3);
    const my = 2 * line - 1 - y;
    px.fill(8 + Math.round((v - 8) * 0.45), (my * W + x) * 3, (my * W + x) * 3 + 3);
  }
  const frame = await sharp(px, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
  const det = await detectReflection(frame);
  assert.ok(det.map, det.reason ?? "");
  assert.ok(det.map!.contactY * H >= line - 4, `contact line ${Math.round(det.map!.contactY * H)} px must not cut the stones (bottom ${line})`);
  const out = await sharp((await removeReflection(frame, det.map!)).buffer).raw().toBuffer();
  let changed = 0;
  for (let y = 0; y < line - 3; y++) for (let x = 0; x < W; x++) if (out[(y * W + x) * 3] !== px[(y * W + x) * 3]) changed++;
  assert.equal(changed, 0, "no pixel of the stones is painted");
});


