// Pure-white background for generated results: deterministic and lossless (PNG). Three steps:
//
// 1. Edge bands. A strip along an image edge that is uniform along its length and darker than white (for example the
//    old black floor left below a drawn "table edge") is backdrop, not jewelry: it is replaced by the white backdrop
//    level. Line by line from the edge inward, only pixels matching that line's own uniform value are replaced, so
//    jewelry crossing the strip is kept.
// 2. White point. White metal against a near-white backdrop cannot be told apart pixel by pixel, so nothing is
//    "filled". The backdrop's level and colour are measured across the image (a smooth surface fitted to it) and the
//    correction is restricted to pixels consistent with the measured backdrop.
// 3. Snap. Near-white neutral pixels (>= 250) connected to the backdrop are set to 255 (a change of at most 5 levels).
//
// Afterwards all four edges are checked. A result whose edges are still not white is reported, never called white.
// The model's own output is always kept.
import sharp from "sharp";

export const WHITE_STEP = "edge bands replaced; backdrop-matched white point correction; neutral backdrop snapped to white; edges verified; PNG";

export interface WhiteResult {
  applied: boolean;
  /** Share of the image that is exactly #FFFFFF afterwards (0-1). */
  share: number;
  /** Pixels whose value changed. */
  changed: number;
  /** Median of the edge pixels before the step (0-255). */
  edgeBefore: number;
  /** Largest brightening applied (1.00 = none). */
  gain: number;
  /** Backdrop strips removed along edges, e.g. "bottom 246 px". */
  bands: string[];
  /** Edges that are still not white afterwards (bottom, top, left, right); empty = all four edges are white. */
  dirtyEdges: string[];
  reason: string | null;
  buffer: Buffer | null;
}

const MAX_CHROMA = 14, MIN_LIGHT = 200, MAX_STEP = 4, MAX_GAIN = 1.15, SNAP = 250, SNAP_CHROMA = 8, GRID = 16;
/** Edge bands: a line is part of a band when >= BAND_SHARE of it is within BAND_TOL of the line's median, neutral, and
 *  darker than the backdrop level by more than BAND_MARGIN. At most BAND_MAX of the image is treated as a band from any edge. */
const BAND_SHARE = 0.85, BAND_TOL = 16, BAND_CHROMA = 24, BAND_MARGIN = 6, BAND_MAX = 0.35;
/** Edge check on the outer EDGE_RING px of each edge: not white = min channel < EDGE_WHITE. Dirty when one continuous
 *  run is longer than EDGE_RUN of the edge or all runs together exceed EDGE_TOTAL. */
const EDGE_RING = 4, EDGE_WHITE = 245, EDGE_RUN = 0.08, EDGE_TOTAL = 0.3;

type Edge = "bottom" | "top" | "left" | "right";
const EDGES: Edge[] = ["bottom", "top", "left", "right"];
/** Pixel index of position `t` along line `k` counted inward from `edge`. */
const at = (edge: Edge, k: number, t: number, W: number, H: number) =>
  edge === "bottom" ? (H - 1 - k) * W + t : edge === "top" ? k * W + t : edge === "left" ? t * W + k : t * W + (W - 1 - k);

/** Smooth profile of a line: medians of SEGMENTS pieces, linearly interpolated (robust to jewelry crossing a few). */
const SEGMENTS = 32;
function profile(vals: Uint8Array): Float32Array {
  const n = vals.length, seg = n / SEGMENTS, meds: number[] = [];
  for (let s = 0; s < SEGMENTS; s++) {
    const part = [...vals.subarray(Math.floor(s * seg), Math.max(Math.floor(s * seg) + 1, Math.floor((s + 1) * seg)))].sort((a, b) => a - b);
    meds.push(part[part.length >> 1]);
  }
  const out = new Float32Array(n);
  for (let t = 0; t < n; t++) {
    const f = Math.min(SEGMENTS - 1, Math.max(0, t / seg - 0.5)), a = Math.floor(f), b = Math.min(SEGMENTS - 1, a + 1);
    out[t] = meds[a] + (meds[b] - meds[a]) * (f - a);
  }
  return out;
}

/** Replaces dark strips along the edges (in place): lines from the edge inward that are darker than the backdrop and
 *  follow a smooth profile along their length (a floor, a table edge, a vignette band). Pixels that do not follow the
 *  profile (jewelry crossing the strip) are kept. Returns e.g. ["bottom 246 px"]. */
function removeEdgeBands(px: Buffer, W: number, H: number, C: number, level: number): string[] {
  const out: string[] = [];
  const below = level - BAND_MARGIN;
  for (const edge of EDGES) {
    const len = edge === "bottom" || edge === "top" ? W : H, depth = edge === "bottom" || edge === "top" ? H : W;
    const lines: { k: number; prof: Float32Array }[] = [];
    let k = 0;
    for (; k < Math.floor(depth * BAND_MAX); k++) {
      const vals = new Uint8Array(len);
      for (let t = 0; t < len; t++) { const i = at(edge, k, t, W, H) * C; vals[t] = Math.min(px[i], px[i + 1], px[i + 2]); }
      const prof = profile(vals);
      const med = [...prof].sort((a, b) => a - b)[len >> 1];
      if (med >= below) break;
      let match = 0;
      for (let t = 0; t < len; t++) {
        const i = at(edge, k, t, W, H) * C;
        if (Math.abs(vals[t] - prof[t]) <= BAND_TOL && Math.max(px[i], px[i + 1], px[i + 2]) - vals[t] <= BAND_CHROMA) match++;
      }
      if (match < len * BAND_SHARE) break;
      lines.push({ k, prof });
    }
    if (!lines.length || k >= Math.floor(depth * BAND_MAX)) continue; // no band, or no backdrop beyond it to match
    // Fill colour: the backdrop just inside the band, so the next step sees one smooth backdrop.
    const ref = [0, 1, 2].map((c) => {
      const v: number[] = [];
      for (let kk = k; kk < Math.min(depth, k + 6); kk++) for (let t = 0; t < len; t += 2) v.push(px[at(edge, kk, t, W, H) * C + c]);
      v.sort((a, b) => a - b);
      return v[v.length >> 1];
    });
    const fill = Math.min(...ref) >= MIN_LIGHT ? ref : [255, 255, 255];
    for (const { k: kk, prof } of lines) for (let t = 0; t < len; t++) {
      const i = at(edge, kk, t, W, H) * C;
      const mn = Math.min(px[i], px[i + 1], px[i + 2]);
      if (Math.abs(mn - prof[t]) <= BAND_TOL + 4 && Math.max(px[i], px[i + 1], px[i + 2]) - mn <= BAND_CHROMA) { px[i] = fill[0]; px[i + 1] = fill[1]; px[i + 2] = fill[2]; }
    }
    out.push(`${edge} ${lines.length} px`);
  }
  return out;
}

/** Edges whose outer ring is not white. Jewelry may cross an edge (a chain running out of the frame) in narrow runs;
 *  a backdrop remnant is a long continuous run or covers much of the edge. */
export function dirtyEdges(px: Buffer, W: number, H: number, C: number): string[] {
  return EDGES.filter((edge) => {
    const len = edge === "bottom" || edge === "top" ? W : H;
    let run = 0, longest = 0, total = 0;
    for (let t = 0; t < len; t++) {
      let dark = false;
      for (let k = 0; k < EDGE_RING && !dark; k++) { const i = at(edge, k, t, W, H) * C; dark = Math.min(px[i], px[i + 1], px[i + 2]) < EDGE_WHITE; }
      if (dark) { run++; total++; longest = Math.max(longest, run); } else run = 0;
    }
    return longest > len * EDGE_RUN || total > len * EDGE_TOTAL;
  });
}

/** Least-squares fit of z = a + b·x + c·y + d·x² + e·y² + f·x·y (x, y in 0..1). */
function fitSurface(pts: { x: number; y: number; z: number }[]): (x: number, y: number) => number {
  const terms = (x: number, y: number) => [1, x, y, x * x, y * y, x * y];
  const A = Array.from({ length: 6 }, () => new Array(7).fill(0));
  for (const p of pts) {
    const t = terms(p.x, p.y);
    for (let i = 0; i < 6; i++) { for (let j = 0; j < 6; j++) A[i][j] += t[i] * t[j]; A[i][6] += t[i] * p.z; }
  }
  for (let i = 0; i < 6; i++) A[i][i] += 1e-6;
  for (let c = 0; c < 6; c++) {
    let m = c;
    for (let r = c + 1; r < 6; r++) if (Math.abs(A[r][c]) > Math.abs(A[m][c])) m = r;
    [A[c], A[m]] = [A[m], A[c]];
    for (let r = 0; r < 6; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k < 7; k++) A[r][k] -= f * A[c][k]; }
  }
  const k = A.map((row, i) => row[6] / row[i]);
  return (x, y) => terms(x, y).reduce((s, t, i) => s + t * k[i], 0);
}

function flood(N: number, W: number, ok: (p: number) => boolean, step: (p: number, q: number) => boolean, seeds: number[]): Uint8Array {
  const m = new Uint8Array(N), queue = new Int32Array(N);
  let head = 0, tail = 0;
  for (const s of seeds) if (!m[s] && ok(s)) { m[s] = 1; queue[tail++] = s; }
  while (head < tail) {
    const p = queue[head++], x = p % W;
    const go = (q: number) => { if (!m[q] && ok(q) && step(p, q)) { m[q] = 1; queue[tail++] = q; } };
    if (x > 0) go(p - 1);
    if (x < W - 1) go(p + 1);
    if (p >= W) go(p - W);
    if (p < N - W) go(p + W);
  }
  return m;
}

export async function whitenBackground(input: Buffer, preserveEdgeObjects = false): Promise<WhiteResult> {
  const { data, info } = await sharp(input).flatten({ background: "#ffffff" }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height, C = info.channels, N = W * H;
  const seeds: number[] = [];
  for (let x = 0; x < W; x++) seeds.push(x, (H - 1) * W + x);
  for (let y = 0; y < H; y++) seeds.push(y * W, y * W + W - 1);
  const edgeOf = (px: Buffer) => seeds.map((p) => Math.min(px[p * C], px[p * C + 1], px[p * C + 2])).sort((a, b) => a - b)[seeds.length >> 1];
  const edgeBefore = edgeOf(data);

  // 1. Edge bands.
  const work = Buffer.from(data);
  // Backdrop level: median of the light, neutral pixels (the white surface the model drew).
  const light: number[] = [];
  for (let p = 0, i = 0; p < N; p += 7, i = p * C) { const mn = Math.min(data[i], data[i + 1], data[i + 2]); if (mn >= MIN_LIGHT && Math.max(data[i], data[i + 1], data[i + 2]) - mn <= MAX_CHROMA) light.push(mn); }
  light.sort((a, b) => a - b);
  const bands = !preserveEdgeObjects && light.length > N / 70 ? removeEdgeBands(work, W, H, C, light[light.length >> 1]) : [];
  const finish = async (out: Buffer, gain: number, reason: string | null): Promise<WhiteResult> => {
    let changed = 0, white = 0;
    for (let p = 0, i = 0; p < N; p++, i += C) {
      if (out[i] !== data[i] || out[i + 1] !== data[i + 1] || out[i + 2] !== data[i + 2]) changed++;
      if (out[i] === 255 && out[i + 1] === 255 && out[i + 2] === 255) white++;
    }
    const dirty = dirtyEdges(out, W, H, C);
    if (!changed) return { applied: false, share: white / N, changed: 0, edgeBefore, gain: 1, bands, dirtyEdges: dirty, reason: reason ?? "The background was already pure white.", buffer: null };
    const buffer = await sharp(out, { raw: { width: W, height: H, channels: C } }).png().toBuffer();
    return { applied: true, share: white / N, changed, edgeBefore, gain: Math.round(gain * 1000) / 1000, bands, dirtyEdges: dirty, reason, buffer };
  };

  const lo = new Uint8Array(N), chroma = new Uint8Array(N);
  for (let p = 0, i = 0; p < N; p++, i += C) {
    const r = work[i], g = work[i + 1], b = work[i + 2];
    lo[p] = Math.min(r, g, b); chroma[p] = Math.max(r, g, b) - lo[p];
  }
  if (edgeOf(work) < MIN_LIGHT) return finish(work, 1, "The background is not near white, so it was left as the model returned it.");

  // 2. White point. Where the backdrop is: smooth, neutral, light pixels connected to the edges. Only used to measure
  //    its level, so a few metal pixels caught here cannot change the result (block medians, then a robust fit).
  const backdrop = flood(N, W, (p) => chroma[p] <= MAX_CHROMA && lo[p] >= MIN_LIGHT, (p, q) => Math.abs(lo[q] - lo[p]) <= MAX_STEP, seeds);
  const bw = Math.ceil(W / GRID), bh = Math.ceil(H / GRID);
  const samples: { x: number; y: number; z: number[] }[] = [];
  for (let gy = 0; gy < GRID; gy++) for (let gx = 0; gx < GRID; gx++) {
    const ch: number[][] = [[], [], []];
    for (let y = gy * bh; y < Math.min(H, (gy + 1) * bh); y += 2) for (let x = gx * bw; x < Math.min(W, (gx + 1) * bw); x += 2) {
      const p = y * W + x;
      if (!backdrop[p]) continue;
      for (let c = 0; c < 3; c++) ch[c].push(work[p * C + c]);
    }
    if (ch[0].length < (bw * bh) / 4 * 0.5) continue; // at least half the block (sampled every 2nd pixel) is backdrop
    const med = ch.map((v) => { v.sort((a, b) => a - b); return v[v.length >> 1]; });
    samples.push({ x: (gx + 0.5) / GRID, y: (gy + 0.5) / GRID, z: med });
  }
  if (samples.length < 24) return finish(work, 1, "Too little plain background to measure, so it was left as the model returned it.");
  const surfaces = [0, 1, 2].map((c) => {
    let pts = samples.map((s) => ({ x: s.x, y: s.y, z: s.z[c] }));
    let f = fitSurface(pts);
    pts = pts.filter((p) => Math.abs(f(p.x, p.y) - p.z) <= 4); // drop blocks that disagree (metal, shadows)
    if (pts.length >= 12) f = fitSurface(pts);
    return f;
  });
  let gainMax = 1;
  const G = GRID * 2, gains = new Float32Array((G + 1) * (G + 1) * 3);
  for (let j = 0; j <= G; j++) for (let i = 0; i <= G; i++) for (let c = 0; c < 3; c++) {
    const level = surfaces[c](i / G, j / G);
    const g = level >= 255 ? 1 : 255 / Math.max(1, level);
    if (g > MAX_GAIN) return finish(work, 1, `The background is too dark to lift safely (needs ${g.toFixed(2)}x), so only edge strips were changed.`);
    gains[(j * (G + 1) + i) * 3 + c] = g;
    gainMax = Math.max(gainMax, g);
  }
  const out = Buffer.from(work);
  const backgroundPixels = new Uint8Array(N);
  for (let y = 0; y < H; y++) {
    const fy = (y / Math.max(1, H - 1)) * G, j = Math.min(G - 1, Math.floor(fy)), ty = fy - j;
    for (let x = 0; x < W; x++) {
      const fx = (x / Math.max(1, W - 1)) * G, i = Math.min(G - 1, Math.floor(fx)), tx = fx - i;
      const p = (y * W + x) * C;
      if (lo[y * W + x] < MIN_LIGHT || chroma[y * W + x] > MAX_CHROMA) continue;
      // Enclosed openings can match the fitted floor even without an edge connection.
      // Require a smooth neighborhood there so isolated pale facets keep their original RGB.
      if (!backdrop[y * W + x]) {
        const adjacent = [p - C, p + C, p - W * C, p + W * C];
        if (adjacent.some((q) => q < 0 || q + 2 >= work.length ||
          Math.max(...[0, 1, 2].map((c) => Math.abs(work[q+c] - work[p+c]))) > MAX_STEP)) continue;
      }
      for (let c = 0; c < 3; c++) {
        const g00 = gains[(j * (G + 1) + i) * 3 + c], g10 = gains[(j * (G + 1) + i + 1) * 3 + c];
        const g01 = gains[((j + 1) * (G + 1) + i) * 3 + c], g11 = gains[((j + 1) * (G + 1) + i + 1) * 3 + c];
        const g = (g00 * (1 - tx) + g10 * tx) * (1 - ty) + (g01 * (1 - tx) + g11 * tx) * ty;
        if (Math.abs(work[p + c] - 255 / g) > MAX_STEP) {
          work.copy(out, p, p, p + C);
          break;
        }
        out[p + c] = Math.min(255, Math.round(work[p + c] * g));
        if (c === 2) backgroundPixels[y * W + x] = 1;
      }
    }
  }

  // 3. Snap: neutral pixels already >= 250 that are connected to the backdrop -> 255.
  const near = (p: number) => { const i = p * C; const mn = Math.min(out[i], out[i + 1], out[i + 2]); return mn >= SNAP && Math.max(out[i], out[i + 1], out[i + 2]) - mn <= SNAP_CHROMA; };
  const snap = flood(N, W, (p) => !!backgroundPixels[p] && near(p), () => true, seeds);
  for (let p = 0; p < N; p++) if (snap[p]) { const i = p * C; out[i] = out[i + 1] = out[i + 2] = 255; }
  return finish(out, gainMax, null);
}
