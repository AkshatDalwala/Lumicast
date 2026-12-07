// Local reference renders of inventory GLBs: a small CPU rasteriser (no GPU, no browser, no cloud service).
// Orthographic camera, matte white background, no floor and therefore no reflection or shadow. The whole model is
// fitted from its own projected vertices, so thin or protruding parts are never clipped.
//
// Views are named A/B/C after model-space directions. A model's axes say nothing verified about which side is the
// product's front, so no render is called "front", "side" or "rear".
//
// Modes:
//   neutral  - one matte grey for every part, plus outlines between separate pieces: shape and construction only.
//   material - the file's own plain base colours (only offered when every material is plain metallic-roughness
//              without textures or unsupported extensions). Still an approximation, never a verified appearance.
// No material is ever assigned from names ("Diamond_Round" is not turned into a diamond) and no sparkle is added.
import type { GlbInspection, Mesh } from "./inventory-glb.ts";

export const RENDERER_VERSION = "inventory-raster-1";

export type ViewKey = "A" | "B" | "C";
export interface ViewSpec { key: ViewKey; label: string; /** Unit vector from the model towards the camera (model space). */ toCamera: [number, number, number]; up: [number, number, number]; axisNote: string }

export const RENDER_VIEWS: ViewSpec[] = [
  { key: "A", label: "View A", toCamera: [0, 0, 1], up: [0, 1, 0], axisNote: "camera on the model's +Z axis, +Y up" },
  { key: "B", label: "View B", toCamera: [1, 0, 0], up: [0, 1, 0], axisNote: "camera on the model's +X axis, +Y up" },
  { key: "C", label: "View C", toCamera: norm([0.62, 0.48, 0.62]), up: [0, 1, 0], axisNote: "camera above the +X/+Z quadrant (oblique), +Y up" },
];

export interface RenderRecipe {
  renderer: string;
  rendererVersion: string;
  view: ViewKey;
  viewLabel: string;
  mode: "neutral" | "material";
  camera: { projection: "orthographic"; toCamera: number[]; up: number[]; axisNote: string; fit: "all-vertices"; padding: number };
  size: number;
  supersample: number;
  lighting: { model: "lambert+blinn"; key: number[]; fill: number[]; ambient: number };
  background: "#ffffff";
  floor: "none";
  outlines: boolean;
}

export const RENDER_SIZE = 1024;
export const THUMB_SIZE = 256;
const KEY = norm([-0.45, 0.6, 0.66]);
const FILL = norm([0.6, 0.05, 0.8]);

export function recipeFor(view: ViewSpec, mode: "neutral" | "material", size = RENDER_SIZE): RenderRecipe {
  return {
    renderer: "image-generator inventory rasteriser", rendererVersion: RENDERER_VERSION, view: view.key, viewLabel: view.label, mode,
    camera: { projection: "orthographic", toCamera: view.toCamera.map(r4), up: view.up, axisNote: view.axisNote, fit: "all-vertices", padding: 0.06 },
    size, supersample: 2, lighting: { model: "lambert+blinn", key: KEY.map(r4), fill: FILL.map(r4), ambient: 0.3 }, background: "#ffffff", floor: "none", outlines: true,
  };
}

/** The recipes rendered for one model: three neutral views, plus one base-colour view when the materials allow it. */
export function recipesFor(inspection: Pick<GlbInspection, "materialsSupported">, size = RENDER_SIZE): RenderRecipe[] {
  const out = RENDER_VIEWS.map((v) => recipeFor(v, "neutral", size));
  if (inspection.materialsSupported) out.push(recipeFor(RENDER_VIEWS[2], "material", size));
  return out;
}

/** Renders one view to raw RGB (size × size × 3, already downsampled from the supersampled buffer by the caller). */
export function renderRaw(meshes: Mesh[], materials: GlbInspection["materials"], recipe: RenderRecipe, deadline = Infinity): { data: Uint8Array; width: number; height: number } {
  const S = recipe.size * recipe.supersample;
  const f = norm(recipe.camera.toCamera as [number, number, number]);
  let r = cross(recipe.camera.up as [number, number, number], f);
  if (Math.hypot(...r) < 1e-6) r = cross([0, 0, 1], f);
  r = norm(r);
  const u = cross(f, r);

  // Fit: projected extent of every vertex.
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const m of meshes) {
    const p = m.positions;
    for (let i = 0; i < p.length; i += 3) {
      const sx = p[i] * r[0] + p[i + 1] * r[1] + p[i + 2] * r[2], sy = p[i] * u[0] + p[i + 1] * u[1] + p[i + 2] * u[2], sz = p[i] * f[0] + p[i + 1] * f[1] + p[i + 2] * f[2];
      if (sx < x0) x0 = sx; if (sx > x1) x1 = sx; if (sy < y0) y0 = sy; if (sy > y1) y1 = sy; if (sz < z0) z0 = sz; if (sz > z1) z1 = sz;
    }
  }
  const extent = Math.max(x1 - x0, y1 - y0) || 1;
  const scale = (S * (1 - 2 * recipe.camera.padding)) / extent;
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const depthTol = Math.max(z1 - z0, extent) * 0.015;

  const zbuf = new Float32Array(S * S).fill(-Infinity);
  const piece = new Int32Array(S * S).fill(-1);
  const mat = new Int16Array(S * S).fill(-1);
  const nbuf = new Float32Array(S * S * 3);
  let checked = 0;

  for (const m of meshes) {
    const p = m.positions, nn = m.normals;
    for (let t = 0; t < p.length; t += 9) {
      if (++checked % 65536 === 0 && Date.now() > deadline) throw new Error("Rendering took longer than allowed.");
      const ax = p[t], ay = p[t + 1], az = p[t + 2], bx = p[t + 3], by = p[t + 4], bz = p[t + 5], qx = p[t + 6], qy = p[t + 7], qz = p[t + 8];
      const X0 = (ax * r[0] + ay * r[1] + az * r[2] - cx) * scale + S / 2, Y0 = S / 2 - (ax * u[0] + ay * u[1] + az * u[2] - cy) * scale, Z0 = ax * f[0] + ay * f[1] + az * f[2];
      const X1 = (bx * r[0] + by * r[1] + bz * r[2] - cx) * scale + S / 2, Y1 = S / 2 - (bx * u[0] + by * u[1] + bz * u[2] - cy) * scale, Z1 = bx * f[0] + by * f[1] + bz * f[2];
      const X2 = (qx * r[0] + qy * r[1] + qz * r[2] - cx) * scale + S / 2, Y2 = S / 2 - (qx * u[0] + qy * u[1] + qz * u[2] - cy) * scale, Z2 = qx * f[0] + qy * f[1] + qz * f[2];
      const area = (X1 - X0) * (Y2 - Y0) - (X2 - X0) * (Y1 - Y0);
      if (area === 0 || !Number.isFinite(area)) continue;
      const minX = Math.max(0, Math.floor(Math.min(X0, X1, X2))), maxX = Math.min(S - 1, Math.ceil(Math.max(X0, X1, X2)));
      const minY = Math.max(0, Math.floor(Math.min(Y0, Y1, Y2))), maxY = Math.min(S - 1, Math.ceil(Math.max(Y0, Y1, Y2)));
      if (minX > maxX || minY > maxY) continue;
      // Face normal (world), used when the primitive has no normals.
      const e1x = bx - ax, e1y = by - ay, e1z = bz - az, e2x = qx - ax, e2y = qy - ay, e2z = qz - az;
      let fnx = e1y * e2z - e1z * e2y, fny = e1z * e2x - e1x * e2z, fnz = e1x * e2y - e1y * e2x;
      const fl = Math.hypot(fnx, fny, fnz) || 1;
      fnx /= fl; fny /= fl; fnz /= fl;
      const inv = 1 / area;
      for (let y = minY; y <= maxY; y++) {
        const py = y + 0.5;
        for (let x = minX; x <= maxX; x++) {
          const px = x + 0.5;
          const w0 = ((X1 - px) * (Y2 - py) - (X2 - px) * (Y1 - py)) * inv;
          const w1 = ((X2 - px) * (Y0 - py) - (X0 - px) * (Y2 - py)) * inv;
          const w2 = 1 - w0 - w1;
          if (w0 < 0 || w1 < 0 || w2 < 0) continue;
          const z = w0 * Z0 + w1 * Z1 + w2 * Z2;
          const i = y * S + x;
          if (z <= zbuf[i]) continue;
          zbuf[i] = z; piece[i] = m.piece; mat[i] = m.material;
          let nx = fnx, ny = fny, nz = fnz;
          if (nn) {
            nx = w0 * nn[t] + w1 * nn[t + 3] + w2 * nn[t + 6];
            ny = w0 * nn[t + 1] + w1 * nn[t + 4] + w2 * nn[t + 7];
            nz = w0 * nn[t + 2] + w1 * nn[t + 5] + w2 * nn[t + 8];
          }
          nbuf[i * 3] = nx; nbuf[i * 3 + 1] = ny; nbuf[i * 3 + 2] = nz;
        }
      }
    }
  }

  // Shading (camera space), two-sided.
  const out = new Uint8Array(S * S * 3).fill(255);
  const H1 = norm([KEY[0], KEY[1], KEY[2] + 1]);
  const amb = recipe.lighting.ambient;
  const colours = materials.map((m) => {
    const c = m.baseColor ?? [1, 1, 1, 1];
    return { rgb: [c[0], c[1], c[2]].map((v) => Math.min(1, Math.max(0, Number(v) || 0))), metal: Math.min(1, Math.max(0, m.metallic ?? 1)), rough: Math.min(1, Math.max(0, m.roughness ?? 1)) };
  });
  for (let i = 0; i < S * S; i++) {
    if (piece[i] < 0) continue;
    const wx = nbuf[i * 3], wy = nbuf[i * 3 + 1], wz = nbuf[i * 3 + 2];
    let nx = wx * r[0] + wy * r[1] + wz * r[2], ny = wx * u[0] + wy * u[1] + wz * u[2], nz = wx * f[0] + wy * f[1] + wz * f[2];
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    if (nz < 0) { nx = -nx; ny = -ny; nz = -nz; }
    const dk = Math.max(0, nx * KEY[0] + ny * KEY[1] + nz * KEY[2]);
    const df = Math.max(0, nx * FILL[0] + ny * FILL[1] + nz * FILL[2]);
    const hs = Math.max(0, nx * H1[0] + ny * H1[1] + nz * H1[2]);
    let R: number, G: number, B: number;
    if (recipe.mode === "material" && mat[i] >= 0 && colours[mat[i]]) {
      const c = colours[mat[i]];
      const diffuse = (amb + 0.6 * dk + 0.25 * df) * (1 - 0.6 * c.metal);
      const spec = (0.08 + 0.5 * c.metal) * Math.pow(hs, 8 + 56 * (1 - c.rough));
      const tint = (k: number) => toSrgb(c.rgb[k] * diffuse + spec * (c.metal ? c.rgb[k] : 1) + 0.35 * c.metal * c.rgb[k] * nz);
      R = tint(0); G = tint(1); B = tint(2);
    } else {
      // Matte clay: never brighter than 236 so the silhouette stays visible on white.
      const v = 0.78 * (amb + 0.55 * dk + 0.22 * df + 0.1 * nz) + 0.1 * Math.pow(hs, 24);
      R = G = B = Math.min(236, Math.round(255 * Math.min(1, v)));
    }
    out[i * 3] = R; out[i * 3 + 1] = G; out[i * 3 + 2] = B;
  }

  // Outlines: silhouette, borders between separate pieces, and depth steps inside one piece.
  if (recipe.outlines) {
    const edge = new Uint8Array(S * S);
    for (let y = 0; y < S - 1; y++) for (let x = 0; x < S - 1; x++) {
      const i = y * S + x;
      for (const j of [i + 1, i + S]) {
        const a = piece[i], b = piece[j];
        if (a < 0 && b < 0) continue;
        // Two pieces drawn over each other at the same depth (coincident surfaces) get no line: it would only stripe.
        if (a !== b && (a < 0 || b < 0 || Math.abs(zbuf[i] - zbuf[j]) > depthTol * 0.25)) { if (a >= 0) edge[i] = 2; if (b >= 0) edge[j] = 2; }
        else if (a !== b) continue;
        else if (Math.abs(zbuf[i] - zbuf[j]) * scale > depthTol * scale) { edge[zbuf[i] < zbuf[j] ? j : i] = Math.max(edge[zbuf[i] < zbuf[j] ? j : i], 1); }
      }
    }
    for (let i = 0; i < S * S; i++) if (edge[i]) {
      const k = edge[i] === 2 ? 0.42 : 0.62;
      out[i * 3] = Math.round(out[i * 3] * k); out[i * 3 + 1] = Math.round(out[i * 3 + 1] * k); out[i * 3 + 2] = Math.round(out[i * 3 + 2] * k);
    }
  }
  return { data: out, width: S, height: S };
}

function toSrgb(v: number): number { return Math.round(255 * Math.pow(Math.min(1, Math.max(0, v)), 1 / 2.2)); }
function norm(v: [number, number, number] | number[]): [number, number, number] { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; }
function cross(a: number[], b: number[]): [number, number, number] { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function r4(v: number) { return Math.round(v * 1e4) / 1e4; }
