// Region crops of a generated result for Stage C inspection. Crops are cut from the stored full-resolution file at
// its native pixels: never enlarged, never sharpened, losslessly encoded (PNG). They only help the model look at fine
// detail; the whole generated image is always sent as well, for context.
import sharp from "sharp";

export interface CropBox { x: number; y: number; width: number; height: number }

export const INSPECTION_MAX_CROPS = 4;

/** Where the jewelry is on the (white) result, from a small greyscale copy. Used only to place inspection crops:
 *  a reflection remnant inside these bounds is something the inspection should see. It is never used for framing. */
export async function contentBounds(buf: Buffer): Promise<{ box: CropBox | null; width: number; height: number }> {
  const meta = await sharp(buf).metadata();
  const W = meta.width ?? 0, H = meta.height ?? 0;
  const S = 256;
  const { data, info } = await sharp(buf).flatten({ background: "#ffffff" }).greyscale().resize(S, S, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
  let x0 = info.width, y0 = info.height, x1 = -1, y1 = -1;
  for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
    if (data[y * info.width + x] < 235) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  }
  if (x1 < 0) return { box: null, width: W, height: H };
  const sx = W / info.width, sy = H / info.height;
  return { box: { x: Math.floor(x0 * sx), y: Math.floor(y0 * sy), width: Math.ceil((x1 - x0 + 1) * sx), height: Math.ceil((y1 - y0 + 1) * sy) }, width: W, height: H };
}

/** Up to `max` overlapping tiles covering the content: three along a long, narrow product (a bracelet seen from the
 *  front), otherwise a 2 × 2 grid (or two halves if only two fit). All coordinates are inside the image. */
export function planCrops(content: CropBox | null, W: number, H: number, max: number): CropBox[] {
  if (max <= 0 || !W || !H) return [];
  const pad = Math.round(Math.max(W, H) * 0.02);
  let b = content && content.width * content.height > W * H * 0.0004 ? content : { x: 0, y: 0, width: W, height: H };
  const x = Math.max(0, b.x - pad), y = Math.max(0, b.y - pad);
  b = { x, y, width: Math.min(W, b.x + b.width + pad) - x, height: Math.min(H, b.y + b.height + pad) - y };
  const wide = b.width >= b.height;
  const ratio = Math.max(b.width, b.height) / Math.max(1, Math.min(b.width, b.height));
  const strips = (n: number): CropBox[] => {
    const along = wide ? b.width : b.height;
    const step = along / n, overlap = Math.round(step * 0.08);
    return Array.from({ length: n }, (_, i) => {
      const a0 = Math.max(0, Math.round(i * step) - overlap), a1 = Math.min(along, Math.round((i + 1) * step) + overlap);
      return wide ? { x: b.x + a0, y: b.y, width: a1 - a0, height: b.height } : { x: b.x, y: b.y + a0, width: b.width, height: a1 - a0 };
    });
  };
  if (ratio >= 1.8) return strips(Math.min(3, max));
  if (max >= 4) {
    const hw = Math.round(b.width / 2), hh = Math.round(b.height / 2), ox = Math.round(hw * 0.08), oy = Math.round(hh * 0.08);
    return [[0, 0], [1, 0], [0, 1], [1, 1]].map(([i, j]) => {
      const cx = Math.max(b.x, b.x + i * hw - ox), cy = Math.max(b.y, b.y + j * hh - oy);
      return { x: cx, y: cy, width: Math.min(b.x + b.width, b.x + (i + 1) * hw + ox) - cx, height: Math.min(b.y + b.height, b.y + (j + 1) * hh + oy) - cy };
    });
  }
  return strips(Math.min(2, max));
}

/** Cuts the boxes from the full-resolution image: extract only (no resize, no sharpening), lossless PNG. */
export async function cutCrops(buf: Buffer, boxes: CropBox[]): Promise<Buffer[]> {
  return Promise.all(boxes.map((c) => sharp(buf).extract({ left: c.x, top: c.y, width: c.width, height: c.height }).png().toBuffer()));
}

export const cropLabel = (n: number, of: number, c: CropBox, W: number, H: number) =>
  `IMAGE G${n} - CROP ${n} of ${of} OF THE SAME GENERATED IMAGE (IMAGE G): pixels x ${c.x}–${c.x + c.width}, y ${c.y}–${c.y + c.height} of ${W} × ${H}, cut out at native resolution (not enlarged, not sharpened). It is part of IMAGE G, not additional jewelry and not evidence about the physical piece.`;
