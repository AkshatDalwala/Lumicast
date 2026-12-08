import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import sharp from "sharp";
import { migrate, pool } from "../src/db.ts";
import { inventory, IMAGE_EXT } from "../src/inventory-config.ts";
import { dHash, invPath, sha256 } from "../src/inventory-import.ts";

const root = process.argv[2];
if (!root) throw new Error("Supply the read-only Jewelry & Diamond folder.");
const categories: Record<string, string> = {
  bangle: "bracelet", bc: "bracelet", bracelats: "bracelet", er2000: "earring", hoops: "earring",
  "hoops earrings": "earring", "huggie earrings": "earring", huggies: "earring", nk: "necklace",
  pendant: "pendant", pendent: "pendant", rings: "ring", "stud earrings": "earring", "wedding band": "ring",
};
const cuts: Record<string, string> = {
  "01": "Round", "02": "Rectangular step cut", "03": "Round", "04": "Round", "05": "Oval",
  "06": "Oval", "07": "Oval", "08": "Rectangular", "09": "Rectangular", "10": "Pear",
  "11": "Pear", "12": "Pear", "13": "Pear", "14": "Marquise", "15": "Cushion", "16": "Square", "17": "Oval",
};

async function* images(folder: string): AsyncGenerator<string> {
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) yield* images(file);
    else if (entry.isFile() && IMAGE_EXT.has(path.extname(file).toLowerCase())) yield file;
  }
}

async function cache(relative: string, data: Buffer) {
  const file = invPath(relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  try { await fs.access(file); } catch {
    const tmp = file + "." + crypto.randomUUID() + ".tmp";
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, file);
  }
}

async function stage() {
  const rows = [];
  for (const collection of ["Randaring IMG", "Aazoo Diamonds", "00 IMAGE/03-01-2025 (Screen Shot)"]) {
    const begin = rows.length;
    for await (const src of images(path.join(root, collection))) {
      const relative = path.relative(root, src);
      const pieces = relative.split(path.sep);
      const name = path.basename(src);
      const stem = path.parse(name).name;
      const diamond = collection === "Aazoo Diamonds";
      const capture = collection.startsWith("00 IMAGE");
      const sku = /^(EB|RG|ER|PD)\d+/i.exec(stem)?.[0].toUpperCase();
      if (capture && !sku) continue;
      const captureCategory = sku?.startsWith("ER") ? "earring" : sku?.startsWith("PD") ? "pendant" : "ring";
      const category = capture ? captureCategory : diamond ? "other" : categories[pieces[1].toLowerCase().replace(/\s+/g, " ")] ?? "unknown";
      const style = capture ? "Product video still" : diamond ? (cuts[stem] ?? "Loose diamond") : pieces[1];
      const group = diamond ? stem : pieces.length > 3 ? pieces.slice(2,-1).join("/") : stem;
      const code = capture ? sku! : diamond ? "Aazoo " + stem + " · " + style : pieces[1] + " / " + group;
      const raw = await fs.readFile(src);
      const data = await sharp(raw, {limitInputPixels: inventory.maxImagePixels}).rotate()
        .resize({width: 1536, height: 1536, fit: "inside", withoutEnlargement: true})
        .flatten({background: "white"}).jpeg({quality: 94, chromaSubsampling: "4:4:4"}).toBuffer({resolveWithObject:true});
      const hash = sha256(data.data);
      const file = `marketing/${hash.slice(0,2)}/${hash}.jpg`;
      const thumb = `marketing/${hash.slice(0,2)}/${hash}-thumb.webp`;
      await cache(file, data.data);
      await cache(thumb, await sharp(data.data).resize(320,320,{fit:"inside"}).webp().toBuffer());
      rows.push({relative, name, diamond, category, style, code, hash, file, thumb, width:data.info.width,
        height:data.info.height, bytes:data.data.length, sourceBytes:raw.length, dhash:await dHash(data.data)});
    }
    if (rows.length === begin) throw new Error("Empty reference collection: " + collection);
    console.log(collection, rows.length - begin, "images staged locally");
  }
  return rows;
}

try {
  const rows = await stage();
  await migrate();
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT pg_advisory_xact_lock(71605426)");
    await c.query("UPDATE inventory_products SET archived=true WHERE NOT archived");
    await c.query("UPDATE inventory_assets SET archived=true WHERE NOT archived");
    const run = crypto.randomUUID();
    const key = sha256(Buffer.from(path.resolve(root).toLowerCase()));
    await c.query(`INSERT INTO inventory_imports(id,archive_key,archive_path,archive_size,archive_mtime,status,counts,finished_at)
      VALUES($1,$2,$3,$4,now(),'finished',$5,now())`,[run,key,root,rows.reduce((n,r)=>n+r.sourceBytes,0),{images:rows.length}]);
    for (const r of rows) {
      const meta = r.diamond ? {diamondCut:r.style} : {};
      const {rows:[p]} = await c.query(`INSERT INTO inventory_products(id,product_code,category,style,category_source,metadata)
        VALUES($1,$2,$3,$4,'archive-folder',$5) ON CONFLICT(product_code) DO UPDATE SET archived=false RETURNING id`,
        [crypto.randomUUID(),r.code,r.category,r.style,meta]);
      const {rows:[a]} = await c.query(`INSERT INTO inventory_assets(id,sha256,kind,mime,bytes,width,height,storage,file,thumb,original_name,reference_status,analysis)
        VALUES($1,$2,'image','image/jpeg',$3,$4,$5,'app',$6,$7,$8,'approved',$9)
        ON CONFLICT(sha256) DO UPDATE SET archived=false RETURNING id`,
        [crypto.randomUUID(),r.hash,r.bytes,r.width,r.height,r.file,r.thumb,r.name,{dhash:r.dhash}]);
      await c.query(`INSERT INTO inventory_links(product_id,asset_id,status,evidence) VALUES($1,$2,'suggested',$3) ON CONFLICT DO NOTHING`,
        [p.id,a.id,JSON.stringify([{source:"archive-folder",detail:r.relative}])]);
      await c.query(`INSERT INTO inventory_asset_sources(archive_key,entry_path,asset_id,archive_path,entry_size,entry_crc32,import_id)
        VALUES($1,$2,$3,$4,$5,0,$6) ON CONFLICT(archive_key,entry_path) DO UPDATE SET asset_id=excluded.asset_id,entry_size=excluded.entry_size,import_id=excluded.import_id`,
        [key,r.relative,a.id,root,r.sourceBytes,run]);
    }
    await c.query("COMMIT");
  } catch(e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
} finally { await pool.end(); }
