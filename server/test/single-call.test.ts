// Integration of actual request assembly + worker with a fake DB and fake Gemini transport. Never a paid call.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import sharp from "sharp";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jewelry-single-call-"));
process.env.DATABASE_URL = "postgres://unused/unused_test";
process.env.DATA_DIR = dir;
process.env.GEMINI_API_KEY = "mock-only";
process.env.GEMINI_IMAGE_MODEL = ""; // Exercise the production default
process.env.GEMINI_IMAGE_SIZE = "2K";
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: any, init?: any) => {
  if (String(url).startsWith("http://127.0.0.1:")) return realFetch(url, init);
  throw new Error("External network is forbidden in this test");
}) as typeof fetch;

const { pool } = await import("../src/db.ts");
const studio = await import("../src/studio.ts");
const gemini = await import("../src/gemini.ts");
const { SINGLE_CALL_SYSTEM } = await import("../src/studio-prompts.ts");
const pid = crypto.randomUUID();
fs.mkdirSync(studio.studioDir(pid), { recursive: true });
const sources: any[] = [];
for (let i = 0; i < 3; i++) {
  const id = crypto.randomUUID(), file = `source-${id}.png`;
  const bytes = await sharp({ create: { width: 512, height: 512, channels: 3, background: i ? "#555555" : "#333333" } }).png().toBuffer();
  fs.writeFileSync(path.join(studio.studioDir(pid), file), bytes);
  sources.push({ id, project_id: pid, position: i, file, mime: "image/png", width: 512, height: 512, video_time: i, label: `View ${i + 1}`, origin: "video" });
}
const batch: any = { id: crypto.randomUUID(), project_id: pid, source_ids: sources.map((s) => s.id), settings: {
  mode: "edit", singleCall: true, category: "bracelet", size: "2K", aspect: "1:1", framing: "tight", labels: sources.map((s) => s.label),
  supporting: sources.map((s) => sources.filter((x) => x.id !== s.id).map((x) => x.id)), retryOnMismatch: true,
} };
let updates: { sql: string; params: any[] }[] = [];
const originalQuery = pool.query.bind(pool);
(pool as any).query = async (sql: string, params: any[] = []) => {
  if (/SELECT \* FROM studio_batches/.test(sql)) return { rows: [batch] };
  if (/SELECT \* FROM studio_sources/.test(sql)) return { rows: sources };
  if (/SELECT id FROM studio_images WHERE background/.test(sql)) return { rows: [] };
  if (/UPDATE studio_images/.test(sql) || /UPDATE studio_projects/.test(sql)) { updates.push({ sql, params }); return { rows: [], rowCount: 1 }; }
  throw new Error(`Unexpected database access: ${sql.slice(0, 90)}`);
};
after(async () => {
  studio.stopStudioRunner();
  (pool as any).query = originalQuery;
  await pool.end();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("worker sends one image call per view, original bytes + supporting images, never analysis/inspection/retry", async () => {
  let calls = 0, texts = 0;
  const bodies: any[] = [];
  const png = await sharp({ create: { width: 512, height: 512, channels: 3, background: "#fff" } }).png().toBuffer();
  studio.runtime.text = async () => { texts++; throw new Error("No text call allowed"); };
  studio.runtime.generate = (c) => gemini.generateImage({ ...c, fetchImpl: async (_url, init) => {
    assert.equal(String(_url), "https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-2.1:generateContent");
    calls++;
    bodies.push(JSON.parse(String(init!.body)));
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: png.toString("base64") } }] } }] }), { status: 200 });
  } });
  for (let i = 0; i < 3; i++) {
    await studio.processImage({ id: crypto.randomUUID(), batch_id: batch.id, view: `shot${i + 1}`, model: "gemini-nano-banana-2.1",
      analysis_id: null, inspect_after: true, reference_set: null } as any);
  }
  assert.equal(calls, 3);
  assert.equal(texts, 0);
  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    assert.equal(body.systemInstruction.parts[0].text, SINGLE_CALL_SYSTEM);
    assert.equal(body.generationConfig.imageConfig.imageSize, "2K");
    const images = body.contents[0].parts.filter((p: any) => p.inlineData);
    assert.equal(images.length, 3);
    assert.deepEqual(Buffer.from(images[0].inlineData.data, "base64"), fs.readFileSync(path.join(studio.studioDir(pid), sources[i].file)));
    assert.equal(body.tools, undefined);
  }
  assert.equal(updates.filter((u) => /requested = \$3/.test(u.sql)).length, 3);
  assert.equal(updates.filter((u) => /inspection =|INSERT|studio_analyses/.test(u.sql)).length, 0);
  assert.equal(updates.filter((u) => u.params.includes("ready")).length, 3, "all three outputs actually saved as ready");
});

test("unknown generation outcome makes one attempt with no text calls or automatic retries", async () => {
  updates = [];
  let calls = 0;
  studio.runtime.generate = async () => { calls++; return { kind: "unknown", message: "Timed out; outcome unknown" }; };
  await studio.processImage({ id: crypto.randomUUID(), batch_id: batch.id, view: "shot1", model: "gemini-nano-banana-2.1", analysis_id: null,
    inspect_after: true, reference_set: null } as any);
  assert.equal(calls, 1);
  assert.ok(updates.some((u) => u.params.includes("unknown")));
  assert.equal(updates.filter((u) => /inspection =|INSERT|studio_analyses/.test(u.sql)).length, 0);
});

test("retired paid endpoints reject old clients before any database or provider work", async () => {
  const express = (await import("express")).default;
  const { studio: routes } = await import("../src/studio-routes.ts");
  const app = express(); app.use(express.json()); app.use(routes);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  try {
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    for (const endpoint of [`projects/${pid}/analyses`, `projects/${pid}/analysis-preview`, `projects/${pid}/edits`, `projects/${pid}/request-preview`, `images/${pid}/inspect`, `images/${pid}/inspection-preview`]) {
      const res = await fetch(`${base}/${endpoint}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      assert.equal(res.status, 410);
    }
  } finally { await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve())); }
});
