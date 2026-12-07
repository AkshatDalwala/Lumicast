// Small file helpers shared by both apps (3D models and studio images). No AI or 3D service code here.
import fs from "node:fs";

/** Writes through a temporary file, so a crash never leaves half a file under the real name. */
export function writeAtomic(file: string, data: Buffer): void {
  fs.writeFileSync(`${file}.part`, data);
  fs.renameSync(`${file}.part`, file);
}

/** JPG, PNG or WebP by content (the file name and the browser's claim are not trusted). */
export function sniffImage(buf: Buffer): string | null {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length > 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}
