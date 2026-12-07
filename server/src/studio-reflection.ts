// Floor-reflection map of an original frame, computed locally (no model, no network).
//
// On a glossy surface the floor reflection is a vertically flipped, DIMMER copy of the jewelry directly below the
// line where the piece meets the surface (the contact line). For each candidate line the rows below are compared
// with the rows the same distance above, as mirror images; the line where the area below is best explained as a
// dimmer mirror of the area above is the contact line. Below it, pixels that have a brighter mirrored partner above
// are marked as reflection.
//
// Self-symmetric jewelry (a cushion stone, the front and back rows of a bracelet, a shank running off the frame) can
// also look mirrored, but it is not dimmer than its partner, which is why the light ratio is part of the test. Even
// so, this is a heuristic: the map is only ever used when the analysis model, judging the frame independently, places
// the contact line in the same place (see contactAgreement). Otherwise the model receives no map.
import sharp from "sharp";

export const REFLECTION_MAP_VERSION = "mirror-map-v5";
/** Working width (the map is scaled back to the frame's own size). */
const WORK = 384;
/** A frame whose edges are brighter than this is not a dark glossy surface: no map. */
const MAX_BG = 90;
/** Pixels brighter than the surface by more than this count as something (jewelry or reflection). */
const FG = 14;
/** Minimum mirror score (0..1) for a map to be produced. */
export const MIN_SCORE = 0.55;
/** The mirrored area may carry at most this share of the light of its partner above (a reflection is dimmer). */
export const MAX_DIM = 0.75;
/** A pixel is marked only when it is at most this bright relative to its mirror partner (never a bright real part). */
const PIXEL_DIM = 0.9;
/** A reflection has the colours of what it mirrors. Largest difference (sum over R, G, B shares) between the marked area
 *  and its partner above: real reflections measured 0.002-0.03; a blue stone under a gold and diamond brooch, wrongly
 *  matched and painted out, 0.13-0.17. */
export const MAX_COLOUR_DIFF = 0.08;
/** Horizontal slack (px at working size) when matching a row with its mirror (perspective, slight tilt). */
const SLACK = 2;
/** Candidate lines scoring at least this share of the best are "nearly as good"; the lowest of them is used. */
const NEAR_BEST = 0.9;
/** At the contact line the rows just below carry at most this share of the light of the rows just above. */
const LOCAL_DIM = 0.8;
/** How far below the best line (share of the height) a nearly-as-good lower line may be. */
const WINDOW = 0.04;
/** The model's and the detector's contact lines agree when they differ by at most this share of the frame height. */
export const AGREE = 0.08;

export interface ReflectionMap {
  /** Contact line as a fraction of the image height from the top (0..1). */
  contactY: number;
  /** How well the area below the line is explained as a mirror of the area above (0..1). */
  score: number;
  /** Light of the mirrored area relative to its partner above (< MAX_DIM). */
  dim: number;
  /** Share of the frame marked as reflection. */
  share: number;
  width: number; height: number;
  /** Mask at working size: 1 = floor reflection. */
  mask: Uint8Array; mw: number; mh: number;
}

export interface ReflectionResult { map: ReflectionMap | null; reason: string | null; score: number; contactY: number | null }

const r2 = (v: number) => Math.round(v * 100) / 100;

export async function detectReflection(input: Buffer): Promise<ReflectionResult> {
  const meta = await sharp(input).metadata();
  const W0 = meta.width ?? 0, H0 = meta.height ?? 0;
  if (!W0 || !H0) return { map: null, reason: "unreadable frame", score: 0, contactY: null };
  const mw = WORK, mh = Math.max(32, Math.round((H0 / W0) * WORK));
  const data = await sharp(input).removeAlpha().resize(mw, mh, { fit: "fill" }).greyscale().raw().toBuffer();
  const edge: number[] = [];
  for (let x = 0; x < mw; x++) edge.push(data[x], data[(mh - 1) * mw + x]);
  for (let y = 0; y < mh; y++) edge.push(data[y * mw], data[y * mw + mw - 1]);
  edge.sort((a, b) => a - b);
  const bg = edge[edge.length >> 1];
  if (bg > MAX_BG) return { map: null, reason: "not a dark glossy surface", score: 0, contactY: null };
  const f = new Float32Array(mw * mh);
  for (let p = 0; p < f.length; p++) f[p] = Math.max(0, data[p] - bg - FG);
  const rowE = new Float32Array(mh);
  for (let y = 0; y < mh; y++) { let e = 0; for (let x = 0; x < mw; x++) e += f[y * mw + x]; rowE[y] = e; }
  const totalE = rowE.reduce((a, b) => a + b, 0);
  if (totalE <= 0) return { map: null, reason: "nothing visible", score: 0, contactY: null };

  // Normalised correlation of row a with row b (best of small horizontal shifts).
  const ncc = (a: number, b: number) => {
    let best = 0;
    for (let s = -SLACK; s <= SLACK; s++) {
      let ab = 0, aa = 0, bb = 0;
      for (let x = SLACK; x < mw - SLACK; x++) { const u = f[a * mw + x], v = f[b * mw + x + s]; ab += u * v; aa += u * u; bb += v * v; }
      if (aa > 0 && bb > 0) best = Math.max(best, ab / Math.sqrt(aa * bb));
    }
    return best;
  };
  const cands: { y0: number; score: number; dim: number; local: number }[] = [];
  const band = Math.max(2, Math.round(mh * 0.03));
  for (let y0 = Math.round(mh * 0.15); y0 <= Math.round(mh * 0.95); y0++) {
    // Something must be above and below the line.
    let above = 0, below = 0;
    for (let y = 0; y < y0; y++) above += rowE[y];
    for (let y = y0 + 1; y < mh; y++) below += rowE[y];
    if (above < totalE * 0.25 || below < totalE * 0.05) continue;
    // Every visible row below should be the mirror of the row the same distance above, and dimmer than it.
    let num = 0, den = 0, eBelow = 0, eAbove = 0;
    for (let y = y0 + 1; y < mh; y++) {
      if (rowE[y] <= 0) continue;
      const m = 2 * y0 - y;
      den += rowE[y];
      if (m >= 0 && rowE[m] > 0) { num += ncc(m, y) * rowE[y]; eBelow += rowE[y]; eAbove += rowE[m]; }
    }
    if (eAbove <= 0) continue;
    const dim = eBelow / eAbove;
    if (dim > MAX_DIM) continue;
    const score = den > 0 ? num / den : 0;
    // Local contrast at the line: just below vs just above. At the true contact line the reflection starts below a
    // real part, so it is clearly dimmer; across the middle of a real stone, or of a reflected one, both sides match.
    let lb = 0, la = 0;
    for (let i = 1; i <= band; i++) { lb += rowE[y0 + i] ?? 0; la += rowE[y0 - i + 1] ?? 0; }
    cands.push({ y0, score, dim, local: la > 0 ? lb / la : 9 });
  }
  // Several neighbouring lines can match almost equally well: a row of stones mirrors itself about its own middle,
  // and so does the reflected row. Only a line where the side below is clearly dimmer than the side above can be the
  // contact line; among those that match nearly as well as the best, the lowest is used (cutting too high would paint
  // out the bottom of real stones; slightly too low only leaves a sliver of reflection).
  const ok = cands.filter((c) => c.local <= LOCAL_DIM);
  const top = ok.reduce((b, c) => (c.score > b.score ? c : b), { y0: -1, score: 0, dim: 0, local: 9 });
  // Within a small window below the best line, the lowest that matches nearly as well (never as far as the bottom
  // edge of the reflected row, where the rows below are black and the local test would pass again).
  const pick = ok.filter((c) => c.score >= top.score * NEAR_BEST && c.y0 >= top.y0 && c.y0 - top.y0 <= mh * WINDOW).reduce((b, c) => (c.y0 > b.y0 ? c : b), top);
  const bestY = pick.y0, bestScore = pick.score, bestDim = pick.dim;
  const contactY = bestY >= 0 ? Math.round((bestY / mh) * 1000) / 1000 : null;
  if (bestY < 0 || bestScore < MIN_SCORE) return { map: null, reason: bestY < 0 ? "no dimmer mirror image found" : "mirror match too weak", score: r2(bestScore), contactY };

  // Mask: below the line, visible pixels whose mirror partner above is visible AND clearly brighter, closed by 1 px.
  const raw = new Uint8Array(mw * mh);
  for (let y = bestY + 1; y < mh; y++) {
    const m = 2 * bestY - y;
    if (m < 0) break;
    for (let x = 0; x < mw; x++) {
      if (f[y * mw + x] <= 0) continue;
      let partner = 0;
      for (let s = -SLACK; s <= SLACK; s++) { const xx = x + s; if (xx >= 0 && xx < mw) partner = Math.max(partner, f[m * mw + xx]); }
      if (partner > 0 && f[y * mw + x] <= partner * PIXEL_DIM) raw[y * mw + x] = 1;
    }
  }
  const mask = new Uint8Array(mw * mh);
  let marked = 0;
  for (let y = bestY + 1; y < mh; y++) for (let x = 0; x < mw; x++) {
    let on = 0;
    for (let dy = -1; dy <= 1 && !on; dy++) for (let dx = -1; dx <= 1 && !on; dx++) {
      const yy = y + dy, xx = x + dx;
      if (yy > bestY && yy < mh && xx >= 0 && xx < mw && raw[yy * mw + xx]) on = 1;
    }
    if (on) { mask[y * mw + x] = 1; marked++; }
  }
  if (!marked) return { map: null, reason: "nothing dimmer than its mirror partner", score: r2(bestScore), contactY };
  if ((await colourDiff(input, mask, mw, mh, bestY)) > MAX_COLOUR_DIFF) return { map: null, reason: "different colour from the part above: a real part, not its reflection", score: r2(bestScore), contactY };
  return { map: { contactY: contactY!, score: r2(bestScore), dim: r2(bestDim), share: marked / (mw * mh), width: W0, height: H0, mask, mw, mh }, reason: null, score: r2(bestScore), contactY };
}

/** How far the average colour of the marked pixels is from that of their mirror partners, brightness left out. */
async function colourDiff(input: Buffer, mask: Uint8Array, mw: number, mh: number, line: number): Promise<number> {
  const px = await sharp(input).removeAlpha().resize(mw, mh, { fit: "fill" }).toColourspace("srgb").raw().toBuffer();
  const below = [0, 0, 0], above = [0, 0, 0];
  for (let y = line + 1; y < mh && 2 * line - y >= 0; y++) for (let x = 0; x < mw; x++) {
    if (!mask[y * mw + x]) continue;
    for (let c = 0; c < 3; c++) { below[c] += px[(y * mw + x) * 3 + c]; above[c] += px[((2 * line - y) * mw + x) * 3 + c]; }
  }
  const share = (v: number[]) => { const s = v[0] + v[1] + v[2] || 1; return v.map((k) => k / s); };
  const a = share(above), b = share(below);
  return a.reduce((n, v, c) => n + Math.abs(v - b[c]), 0);
}

export type ContactAgreement = "agree" | "disagree" | "model_none" | "no_map";

/**
 * Two independent judgements of where the jewelry meets the floor: the analysis model's CONTACT LINE (percent of the
 * height from the top, or null for NONE) and the detector's map. The removal mask is only used on "agree".
 */
export function contactAgreement(modelPercent: number | null, map: ReflectionMap | null): ContactAgreement {
  if (!map) return "no_map";
  if (modelPercent == null) return "model_none";
  return Math.abs(modelPercent / 100 - map.contactY) <= AGREE ? "agree" : "disagree";
}

/** The working-size mask grown by `r` px (the map's borders are approximate; faint fringes sit just outside it).
 *  Never grows above the contact line. */
function grow(m: ReflectionMap, r: number): Uint8Array {
  const out = new Uint8Array(m.mw * m.mh), line = Math.round(m.contactY * m.mh);
  for (let y = line + 1; y < m.mh; y++) for (let x = 0; x < m.mw; x++) {
    let on = 0;
    for (let dy = -r; dy <= r && !on; dy++) for (let dx = -r; dx <= r && !on; dx++) {
      const yy = y + dy, xx = x + dx;
      if (yy > line && yy < m.mh && xx >= 0 && xx < m.mw && m.mask[yy * m.mw + xx]) on = 1;
    }
    out[y * m.mw + x] = on;
  }
  return out;
}

/**
 * IMAGE T with the mapped floor reflection painted out in the surface's own colour (taken from the nearest unmarked
 * surface below it in the same column, else the frame's border colour). Removes only; adds no detail. Lossless PNG at
 * the frame's own size. The stored original is not changed.
 */
export async function removeReflection(frame: Buffer, m: ReflectionMap): Promise<{ buffer: Buffer; painted: number }> {
  const { data, info } = await sharp(frame).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height, C = info.channels;
  const g = grow(m, 2);
  const on = (x: number, y: number) => g[Math.min(m.mh - 1, Math.floor((y / H) * m.mh)) * m.mw + Math.min(m.mw - 1, Math.floor((x / W) * m.mw))] === 1;
  // Border colour per channel (median), the fallback.
  const border: number[][] = Array.from({ length: C }, () => []);
  for (let x = 0; x < W; x += 2) for (const y of [0, H - 1]) for (let c = 0; c < C; c++) border[c].push(data[(y * W + x) * C + c]);
  for (let y = 0; y < H; y += 2) for (const x of [0, W - 1]) for (let c = 0; c < C; c++) border[c].push(data[(y * W + x) * C + c]);
  const bg = border.map((v) => v.sort((a, b) => a - b)[v.length >> 1]);
  const out = Buffer.from(data);
  let painted = 0;
  for (let x = 0; x < W; x++) {
    let y = 0;
    while (y < H) {
      if (!on(x, y)) { y++; continue; }
      let end = y;
      while (end < H && on(x, end)) end++;
      // Surface just below the run (a few pixels averaged), else the border colour.
      const fill = bg.slice();
      // Only a dark sample is surface; a bright one is a reflection fragment and would leave a streak.
      if (end + 3 < H) {
        const sample = bg.map((_, c) => Math.round((data[(end * W + x) * C + c] + data[((end + 1) * W + x) * C + c] + data[((end + 2) * W + x) * C + c]) / 3));
        if (sample.every((v, c) => v <= bg[c] + 12)) for (let c = 0; c < C; c++) fill[c] = sample[c];
      }
      for (let yy = y; yy < end; yy++) { for (let c = 0; c < C; c++) out[(yy * W + x) * C + c] = fill[c]; painted++; }
      y = end;
    }
  }
  return { buffer: await sharp(out, { raw: { width: W, height: H, channels: C } }).png().toBuffer(), painted };
}

/** The removal mask at the frame's own size: white = floor reflection to remove, black = keep. PNG. */
export async function maskImage(m: ReflectionMap): Promise<Buffer> {
  const small = Buffer.alloc(m.mw * m.mh);
  for (let i = 0; i < small.length; i++) small[i] = m.mask[i] ? 255 : 0;
  return sharp(small, { raw: { width: m.mw, height: m.mh, channels: 1 } }).resize(m.width, m.height, { kernel: "nearest" }).png().toBuffer();
}

/** A preview for people: the frame with the reflection tinted and the contact line drawn. PNG. */
export async function overlayImage(frame: Buffer, m: ReflectionMap, width = 640): Promise<Buffer> {
  const h = Math.round((m.height / m.width) * width);
  const base = await sharp(frame).removeAlpha().resize(width, h, { fit: "fill" }).raw().toBuffer();
  const out = Buffer.from(base);
  const ly = Math.round(m.contactY * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 3;
    const mx = Math.min(m.mw - 1, Math.floor((x / width) * m.mw)), my = Math.min(m.mh - 1, Math.floor((y / h) * m.mh));
    if (m.mask[my * m.mw + mx]) { out[i] = Math.min(255, out[i] * 0.5 + 140); out[i + 1] = out[i + 1] * 0.5; out[i + 2] = Math.min(255, out[i + 2] * 0.5 + 140); }
    if (Math.abs(y - ly) <= 1 && (x >> 3) % 2 === 0) { out[i] = 0; out[i + 1] = 255; out[i + 2] = 255; }
  }
  return sharp(out, { raw: { width, height: h, channels: 3 } }).png().toBuffer();
}
