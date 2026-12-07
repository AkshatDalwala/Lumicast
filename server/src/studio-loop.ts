// Floor reflection of a loop lying on a dark glossy surface (a tennis or line bracelet), computed locally and free.
//
// A loop does not meet the floor along one straight line. Its front row touches the floor along a curve low in the
// picture, its rear row along a second curve higher up, and each row has its own reflection: the front one is a second
// row beneath the piece, the rear one lies inside the loop, between the rear row and the front row. The single-line
// map of studio-reflection.ts leaves most of both in the picture, and an image model then draws them as jewelry.
//
// A mirror image lies straight below what it mirrors, so in every column the picture just below the contact point is
// the flipped, dimmer picture just above it. Both curves are found from that, as smooth paths through the columns.
// Returns null unless the evidence is clear; the caller then keeps its earlier handling.
import sharp from "sharp";

export const LOOP_MAP_VERSION = "loop-map-v2";
/** Working width; the curves are scaled back to the frame's own size. */
const WORK = 1080;
/** Brighter than the backdrop by more than this = jewelry or reflection. */
const FG = 22;
const MAX_BG = 60;
/** Column step and half-width of the compared strips. */
const STEP = 4, HALF = 14;
/** At the contact curve the reflection carries less light than the row above it. Across the middle of a stone (which
 *  also looks mirrored) both sides are about equal: measured 0.94-1.02 there, 0.47-0.87 at true contact curves. */
const MAX_DIM = 0.9;
/** Mean correlation along the fitted curve needed to accept it. */
export const MIN_FRONT = 0.4, MIN_REAR = 0.5;
/** A single rear arc matching at least this well needs no second one. */
const ONE_ARC_IS_ENOUGH = 0.6;
/** Two-arc fit: mean over both sides, and of the weaker side; and the light on the line against the row above it.
 *  Measured on real frames: 0.07-0.54 on true contact lines, 2.5 and more on lines that ran through stones. */
const MIN_TWO = 0.35, MIN_TWO_SIDE = 0.25, MAX_GAP = 0.9;
const CLEARLY_DIM = 0.7, MIN_FRONT_DIM = 0.2;
/** Share of the matching columns that must lie on the fitted arc. An open clasp at the front breaks the front arc
 *  (0.77 measured, against 0.88 and more for a clean one): then nothing is painted. */
const MIN_USED_FRONT = 0.85, MIN_USED = 0.5;

export interface LoopMap {
  width: number; height: number;
  /** Per column of the frame (in frame pixels): floor contact of the front row; top of the front row. */
  front: Float32Array; frontTop: Float32Array;
  /** Floor contact of the rear row, or null when no reflection was found inside the loop. */
  rear: Float32Array | null;
  x0: number; x1: number;
  frontScore: number; rearScore: number; dim: number; rowHeight: number;
}

const r2 = (v: number) => Math.round(v * 100) / 100;

export async function detectLoop(frame: Buffer): Promise<{ map: LoopMap | null; reason: string | null; debug?: unknown }> {
  const none = (reason: string, debug?: unknown) => ({ map: null, reason, debug });
  const meta = await sharp(frame).metadata();
  const W0 = meta.width ?? 0, H0 = meta.height ?? 0;
  if (!W0 || !H0) return none("unreadable frame");
  const W = Math.min(WORK, W0), H = Math.round((H0 / W0) * W);
  const g = await sharp(frame).removeAlpha().resize(W, H, { fit: "fill" }).greyscale().blur(0.8).toColourspace("b-w").raw().toBuffer();
  const edge: number[] = [];
  for (let x = 0; x < W; x += 3) edge.push(g[x], g[(H - 1) * W + x]);
  for (let y = 0; y < H; y += 3) edge.push(g[y * W], g[y * W + W - 1]);
  edge.sort((a, b) => a - b);
  const bg = edge[edge.length >> 1], th = bg + FG;
  if (bg > MAX_BG) return none("not a dark glossy surface");

  // Highest and lowest visible pixel of every column.
  const top = new Int32Array(W).fill(-1), bot = new Int32Array(W).fill(-1);
  const on = (x: number, y: number) => g[y * W + x] > th;
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H - 2; y++) if (on(x, y) && on(x, y + 1) && on(x, y + 2)) { top[x] = y; break; }
    if (top[x] >= 0) for (let y = H - 1; y >= 2; y--) if (on(x, y) && on(x, y - 1) && on(x, y - 2)) { bot[x] = y; break; }
  }
  let x0 = 0, x1 = W - 1;
  while (x0 < W && top[x0] < 0) x0++;
  while (x1 > x0 && top[x1] < 0) x1--;
  const span = x1 - x0;
  let y0 = H, y1 = 0, filled = 0;
  for (let x = x0; x <= x1; x++) if (top[x] >= 0) { filled++; y0 = Math.min(y0, top[x]); y1 = Math.max(y1, bot[x]); }
  // The whole loop, seen low across the floor: wide, in one piece, and not running off the frame.
  if (span < W * 0.3 || x0 < 3 || x1 > W - 4 || y1 > H - 4) return none("the piece is not completely in the frame");
  if (span / Math.max(1, y1 - y0) < 2.2 || filled < span * 0.97) return none("not a wide loop");

  const pct = (a: Int32Array, x: number, w: number, p: number) => {
    const v: number[] = [];
    for (let k = Math.max(x0, x - w); k <= Math.min(x1, x + w); k++) if (a[k] >= 0) v.push(a[k]);
    v.sort((m, n) => m - n);
    return v.length ? v[Math.min(v.length - 1, Math.floor(p * v.length))] : -1;
  };
  /** The strip around xc, rows 1..L above line y against rows 1..L below it, flipped. */
  const mirror = (xc: number, y: number, L: number) => {
    let sa = 0, sb = 0, aa = 0, bb = 0, ab = 0, n = 0;
    for (let x = Math.max(0, xc - HALF); x <= Math.min(W - 1, xc + HALF); x++) for (let d = 1; d <= L; d++) {
      if (y - d < 0 || y + d >= H) continue;
      const a = g[(y - d) * W + x], b = g[(y + d) * W + x];
      sa += a; sb += b; aa += a * a; bb += b * b; ab += a * b; n++;
    }
    const va = aa - (sa * sa) / n, vb = bb - (sb * sb) / n;
    return { s: n && va > n && vb > n ? (ab - (sa * sb) / n) / Math.sqrt(va * vb) : 0, a: sa, b: sb };
  };
  /** Smoothest best-scoring path: cost(k, j) for column k and offset j; neighbouring columns differ by at most 2. */
  const path = (cols: number, n: number, score: (k: number, j: number) => number): number[] => {
    const acc = Array.from({ length: cols }, () => new Float32Array(n)), from = Array.from({ length: cols }, () => new Int16Array(n));
    for (let k = 0; k < cols; k++) for (let j = 0; j < n; j++) {
      let best = k ? -1e9 : 0, at = j;
      if (k) for (let d = -2; d <= 2; d++) { const q = j + d; if (q >= 0 && q < n) { const v = acc[k - 1][q] - Math.abs(d) * 0.12; if (v > best) { best = v; at = q; } } }
      acc[k][j] = best + score(k, j); from[k][j] = at;
    }
    let j = acc[cols - 1].reduce((b, v, i, a) => (v > a[b] ? i : b), 0);
    const out = new Array<number>(cols);
    for (let k = cols - 1; k >= 0; k--) { out[k] = j; j = from[k][j]; }
    return out;
  };
  const median = (v: number[], k: number, w: number) => { const s = v.slice(Math.max(0, k - w), k + w + 1).sort((a, b) => a - b); return s[s.length >> 1]; };

  const cols: number[] = [];
  for (let x = x0 + Math.round(span * 0.04); x <= x1 - span * 0.04; x += STEP) cols.push(x);
  const inner = cols.map((x, k) => ({ x, k })).filter(({ x }) => x > x0 + span * 0.12 && x < x1 - span * 0.12);

  // The floor is flat, so each contact curve is one smooth arc of an oval. Fitted to the path with outliers (a clasp, a
  // gap, an end of the loop) left out; it also carries the curve to both ends, where a strip shows too little.
  const arc = (ys: number[], w: number[], terms: number, ends: [number, number][] = [], pull = 0): { at: (x: number) => number; used: number } | null => {
    const basis = (x: number) => { const u = Math.max(-1, Math.min(1, ((x - x0) / span) * 2 - 1)), s = Math.sqrt(1 - u * u); return [1, s, u, u * s, s * s].slice(0, terms); };
    let keep = w.slice(), c: number[] | null = null;
    for (let round = 0; round < 8; round++) {
      c = solve([...cols, ...ends.map((e) => e[0])].map(basis), [...ys, ...ends.map((e) => e[1])], [...keep, ...ends.map(() => pull)]);
      if (!c) return null;
      const tol = Math.max(1.5, 6 - round);
      keep = w.map((v, k) => (Math.abs(basis(cols[k]).reduce((n, q, i) => n + q * c![i], 0) - ys[k]) <= tol ? v : 0));
    }
    const all = w.filter((v) => v > 0).length;
    return { at: (x) => basis(x).reduce((n, q, i) => n + q * c![i], 0), used: all ? keep.filter((v) => v > 0).length / all : 0 };
  };

  // ---- front row: one row height for the whole piece first, then the exact curve -------------------------------
  const B = cols.map((x) => pct(bot, x, 18, 0.85));
  // A jump in the lowest visible pixel (a clasp) must not bend the path: it is relative to a smooth baseline.
  const base = B.map((_, k) => Math.round(median(B, k, 12)));
  const tried: { c: number; s: number; dim: number }[] = [];
  for (let c = Math.max(12, Math.round(span * 0.02)); c <= span * 0.2; c++) {
    let s = 0, a = 0, b = 0, n = 0;
    for (let i = 0; i < inner.length; i += 2, n++) { const m = mirror(inner[i].x, B[inner[i].k] - c, c); s += m.s; a += m.a; b += m.b; }
    tried.push({ c, s: s / n, dim: a ? b / a : 9 });
  }
  const peaks = tried.filter((p, i) => p.dim < MAX_DIM && p.s >= 0.12 && p.s >= (tried[i - 1]?.s ?? 0) && p.s >= (tried[i + 1]?.s ?? 0)).sort((p, q) => q.s - p.s).slice(0, 4);
  let best: { h: number; at: (x: number) => number; score: number; dim: number; used: number } | null = null;
  for (const { c: h } of peaks) {
    const R = Math.max(4, Math.round(h * 0.22)), n = 2 * R + 1;
    const sc = cols.map((x, k) => Array.from({ length: n }, (_, j) => mirror(x, base[k] - h + j - R, h - 2).s));
    const p = path(cols.length, n, (k, j) => sc[k][j]);
    const fit = arc(cols.map((_, k) => base[k] - h + p[k] - R), cols.map((_, k) => Math.max(0, sc[k][p[k]] - 0.1)), 5);
    if (!fit) continue;
    let s = 0, a = 0, b = 0;
    for (const { x } of inner) { const m = mirror(x, Math.round(fit.at(x)), h - 2); s += m.s; a += m.a; b += m.b; }
    s /= inner.length;
    if (b / a < MAX_DIM && s > (best?.score ?? 0)) best = { h, at: fit.at, score: s, dim: b / a, used: fit.used };
  }
  if (!best) return none("no mirrored front row");
  const front = best, { h } = best, debug: Record<string, number> = { h, front: r2(best.score), dim: r2(best.dim), used: r2(best.used) };
  // A clearly dimmer reflection (other facets light up in it) may match less closely.
  if (best.score < (best.dim <= CLEARLY_DIM ? MIN_FRONT_DIM : MIN_FRONT) || best.used < MIN_USED_FRONT) return none("front row mirror match too weak", debug);

  // ---- rear row: its reflection shows between its own contact curve and the top of the front row ---------------
  const ft = cols.map((x) => best!.at(x) - h);
  const T = cols.map((x) => pct(top, x, Math.round(span * 0.06), 0.6));
  const L = (k: number, y: number, c: number) => Math.round(Math.min(c, ft[k] - y - 2));
  // Both arcs belong to one oval and meet near its ends, but real bracelets are not exact ovals and a clasp can lift the
  // rear row. Several fits are tried (how strongly the ends are joined; the rear row's top as seen or as a smooth arc)
  // and the one that mirrors best is used.
  const smooth = arc(T, T.map(() => 1), 4);
  const twoArcs = () => {
    const lo = Math.round(Math.min(...ft) - 4 * h), n = Math.round(Math.max(...ft)) - lo;
    const len = (k: number, y: number) => Math.round(Math.min(2.2 * h, ft[k] - y - 2));
    const least = Math.max(8, Math.round(h * 0.5));
    // Light of a column strip from the top of the picture down to each row, so the light of any stretch is a difference.
    const sum = cols.map((xc) => {
      const s = new Float64Array(H + 1);
      for (let y = 0; y < H; y++) { let v = 0; for (let x = Math.max(0, xc - HALF); x <= Math.min(W - 1, xc + HALF); x++) v += Math.max(0, g[y * W + x] - bg - 10); s[y + 1] = s[y] + v; }
      return s;
    });
    /** How well a line explains the light inside the loop: the part below it must be the flipped part above it, and must
     *  hold its share of the light. A line through an empty area, or near the front row, explains nothing. */
    const explains = (k: number, y: number) => {
      const l = len(k, y);
      if (l < least || y < 1) return 0;
      const end = Math.round(ft[k]) - 2, all = sum[k][end], below = all - sum[k][y + 1], above = all - below;
      if (all <= 0 || below > above * 1.15) return 0;
      return Math.max(0, mirror(cols[k], y, l).s) * Math.min(1, (3 * below) / all);
    };
    const sc = cols.map((_, k) => Float32Array.from({ length: n }, (_, j) => explains(k, lo + j)));
    let most = 0;
    let found: { at: (x: number) => number; h: number; score: number; used: number; weaker: number } | null = null;
    // Best smooth path through a range of columns, then its arc.
    const side = (from: number, to: number) => {
      const acc: Float32Array[] = [], back: Int16Array[] = [];
      for (let k = from; k < to; k++) {
        const a = new Float32Array(n), b = new Int16Array(n), prev = acc[acc.length - 1];
        for (let j = 0; j < n; j++) {
          let best = prev ? -1e9 : 0, at = j;
          if (prev) for (let d = -3; d <= 3; d++) { const q = j + d; if (q >= 0 && q < n && prev[q] - Math.abs(d) * 0.05 > best) { best = prev[q] - Math.abs(d) * 0.05; at = q; } }
          a[j] = best + sc[k][j]; b[j] = at;
        }
        acc.push(a); back.push(b);
      }
      const p = new Array<number>(to - from);
      let j = acc[acc.length - 1].reduce((b, v, i, a) => (v > a[b] ? i : b), 0);
      for (let i = to - from - 1; i >= 0; i--) { p[i] = j; j = back[i][j]; }
      const w = cols.map((_, k) => (k >= from && k < to ? Math.max(0, sc[k][p[k - from]] - 0.15) : 0)), ys = cols.map((_, k) => (k >= from && k < to ? lo + p[k - from] : 0));
      const end = from === 0 ? x0 : x1;
      let best: { at: (x: number) => number; sum: number; n: number; used: number } | null = null;
      for (const pull of [0.5, 2, 6]) {
        const fit = arc(ys, w, 3, [[end, front.at(end)]], pull);
        if (!fit) continue;
        let s = 0, m = 0;
        for (let k = from; k < to; k++) { const y = Math.round(fit.at(cols[k])); if (len(k, y) < least) continue; s += explains(k, y); m++; }
        if (m && (!best || s > best.sum)) best = { at: fit.at, sum: s, n: m, used: fit.used };
      }
      return best;
    };
    for (let c = Math.round(cols.length * 0.2); c <= cols.length * 0.8; c += 4) {
      const a = side(0, c), b = side(c, cols.length);
      if (!a || !b || a.n + b.n < inner.length * 0.4) continue;
      const score = (a.sum + b.sum) / (a.n + b.n);
      if (a.sum + b.sum > most) { most = a.sum + b.sum; found = { at: (x) => (x < cols[c] - STEP / 2 ? a.at(x) : b.at(x)), h: Math.round(h * 0.9), score, used: 1, weaker: Math.min(a.sum / a.n, b.sum / b.n) }; }
    }
    if (!found) return null;
    // A contact line runs through the gap between the row and its reflection, not through the stones: the light on the
    // line against the light of the row above it.
    let on = 0, row = 0;
    const tall = Math.round(h * 0.8);
    for (let k = 0; k < cols.length; k++) {
      const y = Math.round(found.at(cols[k]));
      if (len(k, y) < least || y - tall < 1) continue;
      on += (sum[k][y + 2] - sum[k][y - 1]) / 3; row += (sum[k][y - 1] - sum[k][y - tall]) / (tall - 1);
    }
    return { ...found, gap: row ? on / row : 9 };
  };
  let rear: { at: (x: number) => number; h: number; score: number; used: number } | null = null;
  for (const top of [T, ...(smooth ? [cols.map((x) => Math.round(smooth.at(x)))] : [])]) {
    // Further away, so a little smaller than the front row.
    let hr = 0, rs = 0;
    for (let c = Math.round(h * 0.7); c <= h * 1.05; c++) {
      let s = 0, n = 0, a = 0, b = 0;
      for (const { x, k } of inner) { const l = L(k, top[k] + c, c); if (l < 7) continue; const m = mirror(x, top[k] + c, l); s += m.s; a += m.a; b += m.b; n++; }
      if (n >= inner.length * 0.3 && b < a && s / n > rs) { rs = s / n; hr = c; }
    }
    if (!hr) continue;
    const Q = Math.max(4, Math.round(hr * 0.35)), n = 2 * Q + 1;
    const sc = cols.map((x, k) => Array.from({ length: n }, (_, j) => { const y = top[k] + hr + j - Q, l = L(k, y, hr); return l < 6 ? 0 : mirror(x, y, l).s * Math.min(1, l / 12); }));
    const p = path(cols.length, n, (k, j) => sc[k][j]);
    const ys = cols.map((_, k) => top[k] + hr + p[k] - Q), w = cols.map((_, k) => Math.max(0, sc[k][p[k]] - 0.2));
    for (const pull of [0, cols.length / 100, cols.length / 30, cols.length / 8]) {
      const fit = arc(ys, w, 4, [[x0, best.at(x0)], [x1, best.at(x1)]], pull);
      if (!fit) continue;
      let s = 0, m = 0;
      for (const { x, k } of inner) { const y = Math.round(fit.at(x)), l = L(k, y, hr); if (l < 7) continue; s += mirror(x, y, l).s; m++; }
      const score = m >= inner.length * 0.3 ? s / m : 0;
      if (score > (rear?.score ?? 0)) rear = { at: fit.at, h: hr, score, used: fit.used };
    }
  }
  // A crossed or overlapping clasp: the two ends of the rear row lie at different depths, so the rear contact curve is two
  // arcs with a step between them. Searched directly, without assuming where the rear row's top is.
  if (!rear || rear.score < ONE_ARC_IS_ENOUGH || rear.used < MIN_USED) {
    const two = twoArcs();
    if (two) Object.assign(debug, { two: r2(two.score), weaker: r2(two.weaker), gap: r2(two.gap) });
    // Its score also counts how much light is explained, so it is judged by its own limit and only where one arc fails.
    const one = rear && rear.score >= MIN_REAR && rear.used >= MIN_USED;
    if (!one) rear = two && two.score >= MIN_TWO && two.weaker >= MIN_TWO_SIDE && two.gap <= MAX_GAP ? { ...two, score: Math.max(two.score, MIN_REAR) } : null;
  }
  if (rear) Object.assign(debug, { hr: rear.h, rear: r2(rear.score), rearUsed: r2(rear.used) });
  const rScore = rear?.score ?? 0;
  if (rear && (rear.score < MIN_REAR || rear.used < MIN_USED)) rear = null;

  // Curves for every column of the frame itself. The row gets smaller towards the ends, which are further away.
  const sx = W0 / W, sy = H0 / H, mid = (x0 + x1) / 2, back = rear;
  const depth = back ? front.at(mid) - back.at(mid) : 0;
  const rowAt = (x: number) => (back && depth > 8 ? h - (h - back.h) * Math.max(0, Math.min(1, (front.at(mid) - front.at(x)) / depth)) : h);
  const each = (fn: (x: number) => number) => Float32Array.from({ length: W0 }, (_, X) => fn(Math.max(x0, Math.min(x1, X / sx))) * sy);
  return {
    map: { width: W0, height: H0, front: each(front.at), frontTop: each((x) => front.at(x) - rowAt(x)),
      rear: back ? each(back.at) : null, x0: x0 * sx, x1: x1 * sx,
      frontScore: r2(front.score), rearScore: r2(rScore), dim: r2(front.dim), rowHeight: h * sy },
    reason: null, debug,
  };
}

/** Weighted least squares by normal equations; null when the points do not determine the curve. */
function solve(A: number[][], y: number[], w: number[]): number[] | null {
  const n = A[0].length, M = Array.from({ length: n }, () => new Array<number>(n + 1).fill(0));
  A.forEach((r, k) => { if (w[k] > 0) for (let i = 0; i < n; i++) { for (let j = 0; j < n; j++) M[i][j] += w[k] * r[i] * r[j]; M[i][n] += w[k] * r[i] * y[k]; } });
  for (let i = 0; i < n; i++) M[i][i] += 1e-3;
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(M[r][i]) > Math.abs(M[p][i])) p = r;
    if (Math.abs(M[p][i]) < 1e-9) return null;
    [M[i], M[p]] = [M[p], M[i]];
    for (let r = 0; r < n; r++) if (r !== i) { const q = M[r][i] / M[i][i]; for (let c = i; c <= n; c++) M[r][c] -= q * M[i][c]; }
  }
  return M.map((r, i) => r[n] / r[i]);
}

/** The analysis's contact line (percent of the height) lies where this piece meets the floor, front or rear, give or take. */
export function loopAgrees(modelPercent: number | null, m: LoopMap, slack = 0.08): boolean {
  if (modelPercent == null) return false;
  const inside = Array.from(m.front.subarray(Math.ceil(m.x0), Math.floor(m.x1)), (v) => v / m.height);
  const low = Math.max(...inside), high = m.rear ? m.rear[Math.round((m.x0 + m.x1) / 2)] / m.height : Math.min(...inside);
  return modelPercent / 100 >= Math.min(high, low) - slack && modelPercent / 100 <= low + slack;
}

/** The frame with both reflections painted out in the backdrop's colour. Lossless PNG at the frame's own size. */
export async function removeLoopReflection(frame: Buffer, m: LoopMap): Promise<{ buffer: Buffer; painted: number }> {
  const { data, info } = await sharp(frame).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height, C = info.channels;
  const bg = Array.from({ length: C }, (_, c) => {
    const v: number[] = [];
    for (let x = 0; x < W; x += 2) v.push(data[x * C + c], data[((H - 1) * W + x) * C + c]);
    return v.sort((a, b) => a - b)[v.length >> 1];
  });
  let painted = 0;
  const wipe = (x: number, from: number, to: number) => {
    for (let y = Math.max(0, Math.ceil(from)); y < Math.min(H, to); y++) {
      const i = (y * W + x) * C;
      let lit = false;
      for (let c = 0; c < C; c++) { if (data[i + c] > bg[c] + 8) lit = true; data[i + c] = bg[c]; }
      if (lit) painted++;
    }
  };
  for (let x = 0; x < W; x++) {
    wipe(x, m.front[x] + 1, H);
    // The front row's top is derived from its reflection and can be a few pixels off: a margin keeps its prong tips.
    const tip = m.frontTop[x] - 1 - m.rowHeight * 0.07;
    if (m.rear && tip - m.rear[x] > 2) wipe(x, m.rear[x] + 1, tip);
  }
  return { buffer: await sharp(data, { raw: { width: W, height: H, channels: C } }).png().toBuffer(), painted };
}
