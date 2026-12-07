// Local, non-blocking checks of an original before it is edited: how soft the frame looks and how much of the frame
// the product occupies. Measurements only: they never block a request, never crop anything, and do not prove which
// details are present or missing. Nothing is sent anywhere.
import fs from "node:fs";
import sharp from "sharp";

export interface SourceQuality {
  /** Fine-detail energy divided by coarse-detail energy (0..1). Sharp sources measured 0.36–0.52; the same frames
   *  blurred with a 1.5 px Gaussian measured below 0.19. */
  detailRatio: number;
  /** Bounding box of pixels that differ clearly from the border colour, as a share of the frame (includes any
   *  floor reflection, so it over- rather than under-states the product). */
  subject: { left: number; top: number; width: number; height: number; areaShare: number; longSideShare: number } | null;
  warnings: string[];
}

export const SOFT_BELOW = 0.28;
const CHECK_MAX = 2048;

function box(src: Float32Array, W: number, H: number, r: number): Float32Array {
  const tmp = new Float32Array(W * H), out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      let s = 0, n = 0;
      for (let k = -r; k <= r; k++) { const xx = x + k; if (xx >= 0 && xx < W) { s += src[row + xx]; n++; } }
      tmp[row + x] = s / n;
    }
  }
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let s = 0, n = 0;
      for (let k = -r; k <= r; k++) { const yy = y + k; if (yy >= 0 && yy < H) { s += tmp[yy * W + x]; n++; } }
      out[y * W + x] = s / n;
    }
  }
  return out;
}

export async function measureSource(input: Buffer | string): Promise<SourceQuality> {
  const { data, info } = await sharp(input).rotate().resize(CHECK_MAX, CHECK_MAX, { fit: "inside", withoutEnlargement: true }).greyscale().raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height, ch = info.channels;
  const g = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) g[i] = data[i * ch];

  // Sharpness: detail lost by a 1 px box blur compared with detail lost by a 4 px box blur, on edge pixels only.
  const b1 = box(g, W, H, 1), b4 = box(g, W, H, 4);
  let fine = 0, coarse = 0;
  for (let i = 0; i < g.length; i++) {
    const d = Math.abs(g[i] - b4[i]);
    if (d < 8) continue;
    fine += Math.abs(g[i] - b1[i]); coarse += d;
  }
  const detailRatio = coarse ? Math.round((fine / coarse) * 1000) / 1000 : 0;

  // Subject extent: robust (1st–99th percentile) box of pixels clearly different from the median border value.
  const border: number[] = [];
  for (let x = 0; x < W; x += 4) border.push(g[x], g[(H - 1) * W + x]);
  for (let y = 0; y < H; y += 4) border.push(g[y * W], g[y * W + W - 1]);
  border.sort((a, b) => a - b);
  const bg = border[border.length >> 1];
  const xs: number[] = [], ys: number[] = [];
  for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) if (Math.abs(g[y * W + x] - bg) > 48) { xs.push(x); ys.push(y); }
  let subject: SourceQuality["subject"] = null;
  if (xs.length > 50) {
    xs.sort((a, b) => a - b); ys.sort((a, b) => a - b);
    const q = (a: number[], p: number) => a[Math.min(a.length - 1, Math.floor(a.length * p))];
    const x0 = q(xs, 0.01), x1 = q(xs, 0.99), y0 = q(ys, 0.01), y1 = q(ys, 0.99);
    const sw = x1 - x0, sh = y1 - y0;
    subject = { left: x0 / W, top: y0 / H, width: sw / W, height: sh / H, areaShare: Math.round(((sw * sh) / (W * H)) * 1000) / 1000, longSideShare: Math.round((Math.max(sw / W, sh / H)) * 1000) / 1000 };
  }

  const warnings: string[] = [];
  if (coarse && detailRatio < SOFT_BELOW) warnings.push(`This original measures soft (detail score ${detailRatio.toFixed(2)}; sharp frames measured about 0.36–0.52). It may be out of focus or motion-blurred. The edit cannot recover detail the frame does not show, and this score does not tell which details are present or missing.`);
  if (subject && (subject.longSideShare < 0.35 || subject.areaShare < 0.04)) warnings.push(`The product seems to fill only about ${Math.round(subject.longSideShare * 100)}% of the frame's width or height (approximate, measured locally). Fine details may be only a few pixels. You can add a closer frame or crop a copy of this original by hand.`);
  return { detailRatio, subject, warnings };
}

const cache = new Map<string, SourceQuality>();
/** Cached by path and modification time. */
export async function sourceQuality(file: string): Promise<SourceQuality | null> {
  try {
    const st = fs.statSync(file);
    const key = `${file}:${st.mtimeMs}:${st.size}`;
    const hit = cache.get(key);
    if (hit) return hit;
    const q = await measureSource(file);
    if (cache.size > 200) cache.clear();
    cache.set(key, q);
    return q;
  } catch { return null; }
}
