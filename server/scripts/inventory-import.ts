// Import an inventory archive into the local reference library. Local only: no network, no paid calls.
//
//   npm run inventory:import -- "D:\Stock.zip"                     curated: ~6 unique concepts per category (default)
//   npm run inventory:import -- "D:\Stock.zip" --per-category 4
//   npm run inventory:import -- "D:\Stock.zip" --product "NLR 11140" also add one exact product in full
//   npm run inventory:import -- "D:\Stock.zip" --all                everything (large: about 39 GB of GLB data to read)
//   options: --plan (show the selection only)  --no-render  --copy-models  --limit N
//   npm run inventory:import -- --render-missing                   re-render after a recipe change
// Interrupted? Run the same command again: finished entries are skipped. Repeating it never duplicates records.
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { migrate, pool } from "../src/db.ts";
import { inventory } from "../src/inventory-config.ts";
import { importArchive, invPath, planSelection, renderMissing } from "../src/inventory-import.ts";

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const opt = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const many = (n: string) => args.flatMap((a, i) => (a === n && args[i + 1] ? [args[i + 1]] : []));
const log = (s: string) => console.log(`[inventory] ${s}`);

try {
  if (flag("--render-missing")) {
    await migrate();
    log(JSON.stringify(await renderMissing(log)));
  } else {
    const archive = args.find((a, i) => !a.startsWith("--") && !["--per-category", "--product", "--limit"].includes(args[i - 1] ?? ""));
    if (!archive || !fs.existsSync(archive)) throw new Error(`Give the archive path, e.g. npm run inventory:import -- "D:\\Stock.zip"`);
    let select: Set<string> | undefined;
    if (!flag("--all")) {
      const per = Math.max(1, Math.min(50, Number(opt("--per-category") ?? 6) || 6));
      const plan = await planSelection(archive, per, many("--product"));
      select = plan.entries;
      log(`Curated selection: ${plan.concepts.length} concept(s), ${plan.entries.size} file(s) (up to ${per} per category, one per style; no metal/size repeats)`);
      for (const c of plan.concepts) log(`  ${c.category.padEnd(14)} ${String(c.style ?? "-").padEnd(26)} ${c.product.padEnd(28)} ${c.images} image(s), ${c.models} GLB`);
      if (flag("--plan")) { await pool.end(); process.exit(0); }
    }
    await migrate();
    const limit = opt("--limit") ? Number(opt("--limit")) : undefined;
    const r = await importArchive(archive, { render: !flag("--no-render"), copyModels: flag("--copy-models"), limit, log, select });
    log(`${r.resumed ? "Resumed" : "New"} import ${r.importId}`);
    log(`Results: ${JSON.stringify(r.counts)}`);
    await contactSheets();
  }
} finally {
  await pool.end();
}

/** Local contact sheets of what is in the library (photos, and GLB renders), for a quick look. */
async function contactSheets() {
  const out = path.join(inventory.dir, "reports");
  fs.mkdirSync(out, { recursive: true });
  const sheets: [string, string][] = [
    ["photos", "SELECT a.thumb AS f FROM inventory_assets a WHERE a.kind = 'image' AND a.thumb IS NOT NULL ORDER BY a.created_at LIMIT 48"],
    ["glb-renders", "SELECT thumb AS f FROM inventory_renders WHERE mode = 'neutral' AND view = 'C' ORDER BY created_at LIMIT 48"],
  ];
  for (const [name, sql] of sheets) {
    const { rows } = await pool.query<{ f: string }>(sql);
    const files = rows.map((r) => invPath(r.f)).filter((f) => fs.existsSync(f));
    if (!files.length) continue;
    const cell = 256, cols = 8, rowsN = Math.ceil(files.length / cols);
    const tiles = await Promise.all(files.map(async (f, i) => ({ input: await sharp(f).resize(cell, cell, { fit: "contain", background: "#ffffff" }).toBuffer(), left: (i % cols) * cell, top: Math.floor(i / cols) * cell })));
    const file = path.join(out, `contact-sheet-${name}.jpg`);
    await sharp({ create: { width: cols * cell, height: rowsN * cell, channels: 3, background: "#dddddd" } }).composite(tiles).jpeg({ quality: 85 }).toFile(file);
    log(`Contact sheet: ${file}`);
  }
}
