// Outline check of a generated result against its target frame, computed locally (no model, no network, free).
//
// The result must show the piece in the frame's pose, scaled uniformly. So the width-to-height ratio of the piece's
// outline (in the frame: only above the floor contact line, the reflection excluded) must be about the same in the
// result. Real failures change it a lot: a reflection kept as a second row or band makes the result taller (ratio well
// below 1), a re-posed or different product changes it either way. This is a warning for the person, never a
// decision: frames with a reflection the system did not locate can raise a false alarm.
import sharp from "sharp";

export const OUTLINE_CHECK_VERSION = "outline-v1";
const N = 256;
/** Ratio of result aspect to frame aspect outside [LOW, HIGH] is reported. */
export const LOW = 0.8, HIGH = 1.25;

export interface OutlineCheck {
  version: string;
  /** Width / height of the piece in the frame (above the contact line) and in the result. */
  frameAspect: number; resultAspect: number;
  /** resultAspect / frameAspect: 1 = same outline proportions. */
  ratio: number;
  /** Contact line used to leave out the floor reflection in the frame (0..1 from the top), null = none. */
  cutY: number | null;
  ok: boolean;
  /** What a mismatch usually means, for the person. */
  hint: string | null;
}

async function box(buf: Buffer, kind: "frame" | "result", cutY: number | null) {
  const data = await sharp(buf).removeAlpha().resize(N, N, { fit: "fill" }).greyscale().raw().toBuffer();
  const edge: number[] = [];
  for (let i = 0; i < N; i++) edge.push(data[i], data[(N - 1) * N + i], data[i * N], data[i * N + N - 1]);
  edge.sort((a, b) => a - b);
  const bg = edge[edge.length >> 1];
  let x0 = N, y0 = N, x1 = -1, y1 = -1;
  for (let y = 0; y < N; y++) {
    if (cutY != null && y > cutY * N) break;
    for (let x = 0; x < N; x++) {
      const v = data[y * N + x];
      // Frame: the piece is brighter than a dark backdrop (or darker than a light one). Result: darker than white.
      const on = kind === "result" || bg > 128 ? v < bg - 18 : v > bg + 40;
      if (on) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    }
  }
  return x1 < 0 ? null : (x1 - x0 + 1) / (y1 - y0 + 1);
}

/** Width / height in real pixels of the piece in a frame, above the contact line. Null when nothing stands out. */
export async function pieceAspect(frame: Buffer, cutY: number | null): Promise<number | null> {
  const [a, m] = await Promise.all([box(frame, "frame", cutY), sharp(frame).metadata()]);
  return a == null || !m.width || !m.height ? null : Math.round(a * (m.width / m.height) * 100) / 100;
}

export async function compareOutline(frame: Buffer, result: Buffer, cutY: number | null): Promise<OutlineCheck | null> {
  const [fa, ra] = await Promise.all([box(frame, "frame", cutY), box(result, "result", null)]);
  if (fa == null || ra == null) return null;
  const ratio = Math.round((ra / fa) * 100) / 100;
  const ok = ratio >= LOW && ratio <= HIGH;
  const hint = ok ? null : ratio < LOW
    ? "The result is taller for its width than the piece in the frame: a floor reflection may have been drawn as an extra row or band, or the pose changed."
    : "The result is wider for its height than the piece in the frame: the pose or the product may have changed.";
  return { version: OUTLINE_CHECK_VERSION, frameAspect: Math.round(fa * 100) / 100, resultAspect: Math.round(ra * 100) / 100, ratio, cutY, ok, hint };
}
