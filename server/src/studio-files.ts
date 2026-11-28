// Image checks, JPG conversion and a small ZIP writer for AI studio images.
import fs from "node:fs";
import zlib from "node:zlib";
import sharp from "sharp";

export const MAX_OUTPUT_BYTES = 25 * 1024 * 1024;

export interface CheckedImage { buffer: Buffer; mime: string; ext: "png" | "jpg" | "webp"; width: number; height: number; background: { white: boolean; mean: number } }

/** Fully decodes the bytes; throws a readable error for anything that is not a usable image. */
export async function checkImage(buf: Buffer): Promise<CheckedImage> {
  if (!buf.length) throw new Error("Gemini returned an empty image.");
  if (buf.length > MAX_OUTPUT_BYTES) throw new Error("Gemini returned an image larger than 25 MB.");
  let meta: sharp.Metadata;
  let raw: { data: Buffer; info: sharp.OutputInfo };
  try {
    meta = await sharp(buf).metadata();
    raw = await sharp(buf).removeAlpha().resize(64, 64, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
  } catch {
    throw new Error("Gemini returned image data that could not be decoded.");
  }
  const fmt = meta.format;
  const ext = fmt === "png" ? "png" : fmt === "jpeg" ? "jpg" : fmt === "webp" ? "webp" : null;
  if (!ext || !meta.width || !meta.height) throw new Error(`Gemini returned an unsupported image format (${fmt ?? "unknown"}).`);
  if (meta.width < 256 || meta.height < 256 || meta.width > 8192 || meta.height > 8192) throw new Error(`Gemini returned an image of unusable size (${meta.width}×${meta.height}).`);
  // Border check for review only: mean brightness of the outer ring of a 64×64 thumbnail. Nothing is whitened.
  const { data, info } = raw;
  let sum = 0, n = 0, minPx = 255;
  for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
    if (x > 2 && y > 2 && x < info.width - 3 && y < info.height - 3) continue;
    const i = (y * info.width + x) * info.channels;
    const v = (data[i] + data[i + 1] + data[i + 2]) / 3;
    sum += v; n++; minPx = Math.min(minPx, v);
  }
  const mean = Math.round((sum / n) * 10) / 10;
  return { buffer: buf, mime: ext === "jpg" ? "image/jpeg" : `image/${ext}`, ext, width: meta.width, height: meta.height, background: { white: mean >= 247 && minPx >= 235, mean } };
}

export function writeAtomic(file: string, data: Buffer): void {
  fs.writeFileSync(`${file}.part`, data);
  fs.renameSync(`${file}.part`, file);
}

/** Real re-encode (white behind any transparency), not an extension rename. */
export const toJpeg = (file: string) => sharp(file).flatten({ background: "#ffffff" }).jpeg({ quality: 92, chromaSubsampling: "4:4:4" }).toBuffer();

/** Minimal ZIP (deflate) writer. */
export function zip(entries: { name: string; data: Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const comp = zlib.deflateRawSync(e.data);
    const crc = zlib.crc32(e.data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8);
    h.writeUInt16LE(dosTime, 10); h.writeUInt16LE(dosDate, 12); h.writeUInt32LE(crc, 14);
    h.writeUInt32LE(comp.length, 18); h.writeUInt32LE(e.data.length, 22); h.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
    c.writeUInt16LE(dosTime, 12); c.writeUInt16LE(dosDate, 14); c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(e.data.length, 24); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42);
    locals.push(h, name, comp);
    centrals.push(c, name);
    offset += h.length + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** Looks for a horizontal line about which the photograph is mirror-symmetric: on a glossy surface, that is where
 *  the jewelry meets its own reflection. Returns the line's height (0 = top, 1 = bottom), how strong the match is,
 *  and how tall the mirrored band is. Null when there is no clear horizontal mirror (matte surface, tilted close-up).
 *  A measurement to guide the editor, not a mask: nothing is erased with it. */
export async function findMirrorLine(image: Buffer): Promise<{ y: number; score: number; span: number } | null> {
  const W = 160, H = 160;
  let px: Buffer;
  try {
    px = await sharp(image).rotate().resize(W, H, { fit: "fill" }).greyscale().raw().toBuffer();
  } catch {
    return null;
  }
  // Only a dark, glossy surface is considered: the commonest brightness must be dark.
  const hist = new Array<number>(16).fill(0);
  for (let i = 0; i < px.length; i++) hist[px[i] >> 4]++;
  const bg = hist.indexOf(Math.max(...hist)) * 16 + 8;
  if (bg > 70) return null;
  const v = new Float32Array(W * H);
  let total = 0;
  for (let i = 0; i < px.length; i++) { v[i] = Math.max(0, px[i] - bg - 12); total += v[i]; }
  if (total / (W * H) < 1.5) return null; // nearly empty picture
  // Row brightness, to know where the subject is.
  const row = new Float32Array(H);
  for (let y = 0; y < H; y++) { let r = 0; for (let x = 0; x < W; x++) r += v[y * W + x]; row[y] = r; }
  let best: { y: number; score: number; span: number } | null = null;
  for (let line = Math.round(H * 0.15); line <= Math.round(H * 0.9); line++) {
    // Compare the rows just above the line with the rows just below it, flipped; grow the band while both hold light.
    const maxK = Math.min(line, H - line, Math.round(H * 0.45));
    let ab = 0, aa = 0, bb = 0, used = 0;
    for (let k = 0; k < maxK; k++) {
      const up = line - 1 - k, down = line + k;
      if (row[up] + row[down] < total * 0.002) { if (used > 3) break; continue; }
      for (let x = 0; x < W; x++) { const a = v[up * W + x], b = v[down * W + x]; ab += a * b; aa += a * a; bb += b * b; }
      used++;
    }
    if (used < 4 || aa === 0 || bb === 0) continue;
    const score = ab / Math.sqrt(aa * bb);
    // Both halves must carry a real share of the picture's light, or a thin sliver would match by accident.
    const share = Math.min(aa, bb) / Math.max(aa, bb);
    const weight = (aa + bb) / (total * 255);
    if (share < 0.12 || weight < 0.02) continue;
    if (!best || score > best.score) best = { y: line / H, score, span: (used * 2) / H };
  }
  return best && best.score >= 0.72 ? best : null;
}
