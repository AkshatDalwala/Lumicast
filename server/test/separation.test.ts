// Image Generator must contain no 3D model generation: that lives in the separate 3D Model Generator project.
// Static checks of what the server and client entry points can reach, plus the real app's routes. No database,
// no network and no paid call.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

process.env.DATABASE_URL ||= "postgres://unused";
process.env.SESSION_SECRET = "separation-test-secret";

const root = path.resolve(import.meta.dirname, "../..");

/** Every local file reachable from `entry` through relative imports. */
function reachable(entry: string): string[] {
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const src = fs.readFileSync(file, "utf8");
    for (const m of src.matchAll(/(?:import|export)\s[^;]*?from\s+"(\.{1,2}\/[^"]+)"|import\s+"(\.{1,2}\/[^"]+)"|import\("(\.{1,2}\/[^"]+)"\)/g)) {
      const rel = m[1] ?? m[2] ?? m[3];
      const target = path.resolve(path.dirname(file), rel);
      if (/\.(tsx?|mjs|js)$/.test(target) && fs.existsSync(target)) walk(target);
    }
  };
  walk(entry);
  return [...seen].map((f) => path.relative(root, f).replaceAll("\\", "/"));
}

// "glb-check" was the 3D app's output checker; inventory-glb.ts only inspects existing inventory models (no generation).
const THREE_D = /meshy|conversion|product|glb-check|to3dm|rhino|converter|^gallery\.tsx$|^admin\.tsx$|viewer|^room\.tsx$/i;

test("server: nothing reachable from the entry point is 3D code, and nothing calls a 3D service", () => {
  const files = reachable(path.join(root, "server/src/index.ts"));
  assert.ok(files.includes("server/src/studio.ts") && files.includes("server/src/gemini.ts"));
  assert.deepEqual(files.filter((f) => THREE_D.test(path.basename(f))), []);
  for (const f of files) assert.doesNotMatch(fs.readFileSync(path.join(root, f), "utf8"), /api\.meshy\.ai|MESHY_|startConversion/, f);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "server/package.json"), "utf8"));
  assert.equal(pkg.dependencies.rhino3dm, undefined, "no 3D file-format dependency");
});

test("client: only the image pages exist", () => {
  const files = reachable(path.join(root, "client/src/main.tsx"));
  assert.ok(files.includes("client/src/pages/StudioImages.tsx") && files.includes("client/src/pages/ImageGallery.tsx"));
  assert.deepEqual(files.filter((f) => THREE_D.test(path.basename(f))), []);
  for (const f of files) assert.doesNotMatch(fs.readFileSync(path.join(root, f), "utf8"), /to-3d|\/api\/conversions|\/api\/products|model-viewer/, f);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "client/package.json"), "utf8"));
  assert.equal(pkg.dependencies["@google/model-viewer"], undefined, "no 3D viewer dependency");
});

test("the real app: image routes only, and its own sign-in cookie", async () => {
  const { buildApp, SESSION_COOKIE } = await import("../src/app.ts");
  const { useSessionCookie } = await import("../src/auth.ts");
  useSessionCookie(SESSION_COOKIE);
  const server = buildApp().listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const exp = String(Date.now() + 60_000);
  const token = `${exp}.${crypto.createHmac("sha256", process.env.SESSION_SECRET!).update(exp).digest("base64url")}`;
  const get = (url: string, cookie?: string) => fetch(`${base}${url}`, { headers: cookie ? { cookie } : {} });
  try {
    assert.deepEqual(await (await get("/api/health")).json(), { ok: true, app: "image-generator" });
    const mine = `${SESSION_COOKIE}=${token}`;
    for (const url of ["/api/conversions", "/api/gallery", "/api/products", "/api/config", "/api/admin/overview", "/api/studio/projects/x/to-3d"]) {
      const r = await get(url, mine);
      assert.equal(r.status, 404, `${url} must not exist`);
    }
    assert.equal((await get("/api/admin/me", mine)).status, 200, "signed in with this app's cookie");
    assert.equal((await get("/api/admin/me", `lumicast_models=${token}`)).status, 401, "3D Model Generator's cookie is not accepted");
    assert.equal((await get("/api/studio/projects", `lumicast_admin=${token}`)).status, 401, "the old shared cookie is not accepted");
  } finally {
    server.close();
  }
});
