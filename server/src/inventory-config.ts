// Inventory library settings (server/.env) and the archive-path conventions of the inventory archive.
import path from "node:path";
import { config, intEnv } from "./config.ts";

const mb = 1024 * 1024;
export const inventory = {
  dir: path.join(config.dataDir, "inventory"),
  /** Reference images sent with one edit, besides the target. Google documents up to 6 high-fidelity object images
   *  for gemini-3-pro-image (checked 2026-12-04), so at most 5 references + the target. 0 = original only. */
  maxReferences: intEnv("JEWELRY_REFERENCE_MAX_IMAGES", 3, 0, 5),
  maxEntries: intEnv("INVENTORY_MAX_ENTRIES", 20_000, 1, 1_000_000),
  maxImageBytes: intEnv("INVENTORY_MAX_IMAGE_MB", 50, 1, 500) * mb,
  maxModelBytes: intEnv("INVENTORY_MAX_MODEL_MB", 400, 1, 2000) * mb,
  maxTotalBytes: intEnv("INVENTORY_MAX_TOTAL_GB", 120, 1, 10_000) * 1024 * mb,
  /** Uncompressed / compressed above this (for entries over 1 MB) is treated as a decompression bomb. */
  maxRatio: intEnv("INVENTORY_MAX_COMPRESSION_RATIO", 200, 2, 100_000),
  maxImagePixels: intEnv("INVENTORY_MAX_IMAGE_MEGAPIXELS", 100, 1, 1000) * 1_000_000,
  maxTriangles: intEnv("INVENTORY_MAX_TRIANGLES", 8_000_000, 1000, 50_000_000),
  /** Per model: inspection + validation + renders, then the worker is stopped. */
  modelTimeoutMs: intEnv("INVENTORY_MODEL_TIMEOUT_MS", 180_000, 5_000, 3_600_000),
  workers: intEnv("INVENTORY_WORKERS", 3, 1, 8),
  /** Address of the separate 3D Model Generator, for the "Generate a new model" link (nothing is sent to it). */
  modelsAppUrl: (process.env.MODELS_APP_URL ?? "http://localhost:5174").trim(),
};

export const INVENTORY_CATEGORIES = ["ring", "earring", "bracelet", "necklace", "pendant", "chain", "other", "unknown"] as const;
export type InventoryCategory = (typeof INVENTORY_CATEGORIES)[number];

/** Category folders of the archive ("1. Ring", "2. Eternity", ...). Eternity bands are rings. */
const CATEGORY_FOLDERS: [RegExp, InventoryCategory][] = [
  [/^\d+\.\s*rings?$/i, "ring"], [/^\d+\.\s*eternity/i, "ring"], [/^\d+\.\s*earrings?$/i, "earring"], [/^\d+\.\s*bracelets?$/i, "bracelet"],
  [/^\d+\.\s*necklaces?$/i, "necklace"], [/^\d+\.\s*pendants?$/i, "pendant"], [/^\d+\.\s*chains?$/i, "chain"],
];
/** Housekeeping folders that are not a style ("0_SAME", "0_NEW", "done", "NEW", "Z"). */
const HOUSEKEEPING = /^(0_.*|0+|done|new|old|z)$/i;
/** A product folder: letters, a number, optional suffixes ("NLR 11140-2.84-6.5", "NER 2368", "SP 0014-2.00"). */
const PRODUCT_FOLDER = /^([A-Z]{2,5})\s*-?\s*(\d{3,6})\b(.*)$/i;

export interface EntryInfo {
  kind: "image" | "model" | "unsupported" | "directory";
  ext: string;
  fileName: string;
  productCode: string | null;
  designCode: string | null;
  category: InventoryCategory;
  categoryFolder: string | null;
  style: string | null;
  productFolder: string | null;
  /** From the file name: W = white, Y = yellow, R = rose, WY = two-tone. A hint, not a verified metal. */
  metalHint: string | null;
  viewHint: string | null;
}

export const IMAGE_EXT = new Set([".jpg", ".jpeg", ".png", ".webp"]);

/** Reads what an archive path suggests. The path is untrusted text: it is only parsed, never used as a file path. */
export function parseEntryPath(entry: string): EntryInfo {
  const parts = entry.split("/").filter(Boolean);
  const fileName = parts[parts.length - 1] ?? "";
  const dir = entry.endsWith("/");
  const ext = dir ? "" : path.extname(fileName).toLowerCase();
  const kind = dir ? "directory" : IMAGE_EXT.has(ext) ? "image" : ext === ".glb" ? "model" : "unsupported";
  const folders = dir ? parts : parts.slice(0, -1);
  let category: InventoryCategory = "unknown", categoryAt = -1;
  for (const [i, f] of folders.entries()) {
    const hit = CATEGORY_FOLDERS.find(([re]) => re.test(f.trim()));
    if (hit) { category = hit[1]; categoryAt = i; break; }
  }
  let productAt = -1;
  for (let i = folders.length - 1; i > categoryAt; i--) if (PRODUCT_FOLDER.test(folders[i].trim())) { productAt = i; break; }
  let productCode: string | null = null, designCode: string | null = null;
  if (productAt >= 0) {
    const m = folders[productAt].trim().match(PRODUCT_FOLDER)!;
    designCode = `${m[1].toUpperCase()} ${m[2]}`;
    productCode = `${designCode}${m[3].replace(/\s+/g, "").toUpperCase()}`.slice(0, 80);
  }
  const styleFolders = categoryAt >= 0 ? folders.slice(categoryAt + 1, productAt >= 0 ? productAt : folders.length).filter((f) => !HOUSEKEEPING.test(f.trim())) : [];
  const style = styleFolders.length ? styleFolders[styleFolders.length - 1].trim().slice(0, 60) : null;
  const base = fileName.replace(/\.[^.]+$/, "");
  const fm = base.match(/^(WY|W|Y|R)\s*(\d+)?/i);
  return {
    kind, ext, fileName: fileName.slice(0, 200), productCode, designCode, category, categoryFolder: categoryAt >= 0 ? folders[categoryAt] : null, style,
    productFolder: productAt >= 0 ? folders.slice(0, productAt + 1).join("/") : null,
    metalHint: kind === "image" && fm ? ({ W: "white", Y: "yellow", R: "rose", WY: "two-tone" } as Record<string, string>)[fm[1].toUpperCase()] : null,
    viewHint: kind === "image" && fm?.[2] ? `image ${fm[2]}` : kind === "model" ? (base.match(/\d+/)?.[0] ? `model ${base.match(/\d+/)![0]}` : null) : null,
  };
}

/** Machine suggestions from the style folder name (source "machine-suggestion"; never treated as verified). */
export function styleHints(style: string | null, category: InventoryCategory): { tag: string; detail: string }[] {
  const out: { tag: string; detail: string }[] = [];
  const s = style ?? "";
  if (/stud|jacket|crawler/i.test(s)) out.push({ tag: "post", detail: `style folder "${s}"` }, { tag: "earring-backing", detail: `style folder "${s}"` });
  if (/tennis|riviera|eternity|station|line|stone/i.test(s)) out.push({ tag: "repeating-pattern", detail: `style folder "${s}"` });
  if (/halo|solitaire|stone|toi et moi/i.test(s)) out.push({ tag: "stone-arrangement", detail: `style folder "${s}"` });
  if (/split shank|shank/i.test(s)) out.push({ tag: "ring-shank", detail: `style folder "${s}"` });
  if (/hoop|huggie/i.test(s)) out.push({ tag: "hinge", detail: `style folder "${s}" (hoops and huggies often hinge; not checked)` });
  if (category === "ring" && !out.some((o) => o.tag === "ring-shank")) out.push({ tag: "ring-shank", detail: "category ring" });
  return out;
}
