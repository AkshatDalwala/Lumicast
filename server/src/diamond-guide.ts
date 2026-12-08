import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import sharp from "sharp";
import { inventory } from "./inventory-config.ts";
import type { RefPick } from "./inventory.ts";

/** One comparison image occupies one inventory slot, even on a mixed-cut piece. */
export async function diamondGuide(examples: RefPick[]): Promise<RefPick | undefined> {
  const tiles = [...new Map(examples.map(example => [example.sha256, example])).values()];
  if (!tiles.length) return;
  const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
  const key = digest(JSON.stringify(["diamond-guide-v2-all-variants", tiles.map(t => [t.sha256, t.description])]));
  const file = `cut-guides/${key}.jpg`;
  const local = path.join(inventory.dir, file);
  const columns = Math.ceil(Math.sqrt(tiles.length));
  let bytes: Buffer;
  try { bytes = await fs.readFile(local); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const side = 384;
    const height = 424;
    const layers = await Promise.all(tiles.map(async (t, i) => {
      const original = await fs.readFile(path.join(inventory.dir, t.file));
      if (digest(original) !== t.sha256) throw new Error("Diamond reference changed since import.");
      const input = await sharp(original).resize(side, side, {fit:"contain", background:"white"}).png().toBuffer();
      const label = Buffer.from(`<svg width="384" height="40"><rect width="384" height="40" fill="white"/><text x="12" y="28" font-family="sans-serif" font-size="22" fill="black">D${i+1}</text></svg>`);
      const tile = await sharp({create:{width:side,height,channels:3,background:"white"}})
        .composite([{input,left:0,top:0},{input:label,left:0,top:side}]).png().toBuffer();
      return { input:tile, left:i % columns * side, top:Math.floor(i / columns)*height };
    }));
    bytes = await sharp({create:{width:columns*side,height:Math.ceil(tiles.length/columns)*height,channels:3,background:"white"}})
      .composite(layers).jpeg({quality:94}).toBuffer();
    await fs.mkdir(path.dirname(local), {recursive:true});
    const tmp = local + "." + randomUUID() + ".tmp";
    try { await fs.writeFile(tmp, bytes); await fs.rename(tmp, local); }
    finally { await fs.rm(tmp, {force:true}); }
  }
  const id = [key.slice(0,8), key.slice(8,12), "5"+key.slice(13,16), "8"+key.slice(17,20), key.slice(20,32)].join("-");
  return { id, kind:"asset", role:"diamond-cut", productCode:null, concept:"diamond-cut-guide",
    file, mime:"image/jpeg", sha256:digest(bytes), thumbUrl:`/api/inventory/cut-guides/${key}`,
    description:`Cut comparison guide. ${columns} columns, left to right by row: ${tiles.map((t,i)=>`D${i+1}: ${t.description} (${t.productCode ?? "inventory example"})`).join("; ")}.` };
}
