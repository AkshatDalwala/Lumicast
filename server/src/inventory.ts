// Inventory reference library: products, assets, links (with status and evidence), renders and tags, and the
// choice of a SMALL set of references for one edit.
//
// Reference rules:
//  - Exact-product references only when a person has linked the image project to an inventory product AND that
//    product's files are verified (a person confirmed them). A folder or a similar name is a suggestion, not proof.
//  - One reference per concept: metal variants of the same view (W 1 / Y 1 / R 1), size/carat variants of one
//    design, and near-identical pictures (local perceptual hash) are never sent twice.
//  - Similar-product and finish examples must be approved by a person; finish examples must have a measured white
//    background (a reflective black-background picture is never offered as the finished look).
//  - Nothing is forced: no suitable reference means the original-only edit, and the reason is recorded.
//  - Only raster images are ever returned (photos and local renders); never a GLB.
import { diamondGuide } from "./diamond-guide.ts";
import crypto from "node:crypto";
import { pool } from "./db.ts";
import { inventory, type InventoryCategory } from "./inventory-config.ts";
import type { Category } from "./studio-prompts.ts";

export type RefRole = "verified-photo" | "verified-glb-render" | "similar-construction" | "finish-example" | "neutral-geometry" | "diamond-cut";

export const ROLE_TITLE: Record<RefRole, string> = {
  "verified-photo": "VERIFIED SAME-PRODUCT PHOTO",
  "verified-glb-render": "VERIFIED SAME-PRODUCT GLB RENDER",
  "similar-construction": "SIMILAR PRODUCT, NOT AN EXACT MATCH - CONSTRUCTION EXAMPLE",
  "finish-example": "STYLE REFERENCE ONLY, NOT THIS PRODUCT - PRESENTATION EXAMPLE",
  "diamond-cut": "LOOSE DIAMOND CUT EXAMPLE",
  "neutral-geometry": "NEUTRAL GEOMETRY REFERENCE",
};
const ROLE_RULE: Record<RefRole, string> = {
  "verified-photo": "Confirms corresponding details of the same product.",
  "verified-glb-render": "Shows geometry from a model whose association with the target product is verified. It may contain modeling or material differences and is supporting evidence, not an automatic override.",
  "similar-construction": "Helps interpret a component type. It must not supply replacement geometry, clasps, links, settings or patterns.",
  "finish-example": "Defines background, lighting and presentation only. It must not supply geometry, clasps, links, settings, patterns, metal color or stone color.",
  "diamond-cut": "Use only to interpret matching cut structure. IMAGE T governs each stone’s hue, saturation, brightness, warmth and colored reflections. Preserve its outline, setting and observed facets. Reference color and exposure must not transfer to the jewelry.",
  "neutral-geometry": "Shows shape and structure. Its neutral material must not transfer to the output.",
};

export interface RefPick {
  kind: "asset" | "render";
  id: string;
  role: RefRole;
  productCode: string | null;
  /** Short description for people (and part of the label sent with the image). */
  description: string;
  /** Path under data/inventory of the raster image that would be sent. */
  file: string;
  mime: string;
  sha256: string;
  thumbUrl: string;
  /** Renders only: the model it came from and how it was rendered. */
  sourceModelId?: string;
  modelSha256?: string;
  recipe?: unknown;
  concept: string;
  dhash?: string | null;
}

export interface ReferenceSet { mode: "original-only" | "reference-assisted"; note: string | null; refs: RefPick[]; max: number }

/** Studio category → inventory category. */
export const toInventoryCategory = (c: Category): InventoryCategory => (c === "earrings" ? "earring" : c);

export interface ProjectInventory { productId: string; productCode: string; confirmedAt: string; metal: "white" | "yellow" | "rose" | "two-tone" | null }

/** Only these roles may call an image the same product; they require a confirmed project link and verified files. */
export const EXACT_ROLES: readonly RefRole[] = ["verified-photo", "verified-glb-render"];

/** Label sent immediately before a reference image. Built from stored fields only. */
export function referenceLabel(r: Pick<RefPick, "role" | "description">, n: number, of: number): string {
  return `IMAGE R${n} - INVENTORY REFERENCE ${n} of ${of} - ${ROLE_TITLE[r.role]}: ${ROLE_RULE[r.role]} (${r.description})`;
}

function hamming(a: string, b: string): number {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`), n = 0;
  while (x) { n += Number(x & 1n); x >>= 1n; }
  return n;
}

interface Row {
  id: string; sha256: string; kind: string; mime: string; file: string | null; thumb: string | null; analysis: any; reference_status: string; presentation_example: boolean;
  view_label: string | null; product_id: string; product_code: string; design_code: string | null; style: string | null; category: string; status: string; metal_hint: string | null; view_hint: string | null;
}

/** All references that could be used for this project (best first), and the chosen set (≤ max, one per concept). */
export async function proposeReferences(project: { name?: string; category: Category; inventory: ProjectInventory | null }, max = inventory.maxReferences): Promise<ReferenceSet & { candidates: RefPick[] }> {
  const cands: RefPick[] = [];
  const reasons: string[] = [];
  const inv = project.inventory;
  const linked = inv?.productId && inv.confirmedAt ? inv.productId : null;
  if (!inv) reasons.push("the project is not linked to an inventory product");
  else if (!inv.confirmedAt) reasons.push("the link to the inventory product is not confirmed");

  if (linked) {
    const { rows } = await pool.query<Row>(`
      SELECT a.*, p.id AS product_id, p.product_code, p.design_code, p.style, p.category, l.status, l.metal_hint, l.view_hint
      FROM inventory_links l JOIN active_inventory_assets a ON a.id = l.asset_id JOIN active_inventory_products p ON p.id = l.product_id
      WHERE NOT (p.metadata ? 'diamondCut') AND l.product_id = $1 AND l.status = 'verified' AND a.reference_status <> 'rejected'
      ORDER BY a.kind, l.view_hint NULLS LAST, a.created_at`, [linked]);
    if (!rows.length) reasons.push("the linked product has no verified inventory files");
    const metalRank = (m: string | null) => (inv!.metal && m === inv!.metal ? 0 : m === "white" ? 1 : 2);
    for (const a of rows.filter((r) => r.kind === "image" && r.file).sort((x, y) => metalRank(x.metal_hint) - metalRank(y.metal_hint) || (x.view_hint ?? "").localeCompare(y.view_hint ?? ""))) {
      cands.push({
        kind: "asset", id: a.id, role: "verified-photo", productCode: a.product_code, file: a.file!, mime: a.mime, sha256: a.sha256, thumbUrl: `/api/inventory/assets/${a.id}/thumb`,
        description: `inventory image of product ${a.product_code}${a.view_hint ? `, ${a.view_hint}` : ""}${a.metal_hint ? `, file name suggests ${a.metal_hint} metal` : ""}; may be a catalogue render rather than a photograph; its viewpoint may differ from the target`,
        concept: `photo:${a.view_label ?? a.view_hint ?? a.id}`, dhash: a.analysis?.dhash ?? null,
      });
    }
    const models = rows.filter((r) => r.kind === "model" && r.status === "verified");
    if (models.length) {
      const { rows: renders } = await pool.query<{ id: string; model_id: string; model_sha256: string; view: string; mode: string; recipe: any; file: string; sha256: string }>(
        "SELECT * FROM inventory_renders WHERE model_id = ANY($1) ORDER BY (view = 'C') DESC, view, mode", [models.map((m) => m.id)]);
      for (const r of renders) {
        const m = models.find((x) => x.id === r.model_id)!;
        const role: RefRole = r.mode === "material" ? "verified-glb-render" : "neutral-geometry";
        cands.push({
          kind: "render", id: r.id, role, productCode: m.product_code, file: r.file, mime: "image/png", sha256: r.sha256, thumbUrl: `/api/inventory/renders/${r.id}/thumb`,
          sourceModelId: r.model_id, modelSha256: r.model_sha256, recipe: r.recipe,
          description: `local render of a GLB verified as product ${m.product_code}, ${r.recipe?.viewLabel ?? `View ${r.view}`} (model-space direction; not a verified front/side), ${r.mode === "neutral" ? "uniform neutral grey material, geometry only" : "the file's own base colours, approximate"}; no floor, no reflection`,
          concept: "glb-render",
        });
      }
    }
  }

  // Similar-product construction examples: approved by a person, same category, a different design.
  const target = toInventoryCategory(project.category);
  const { rows: similar } = await pool.query<Row>(`
    SELECT a.*, p.id AS product_id, p.product_code, p.design_code, p.style, p.category, l.status, l.metal_hint, l.view_hint
    FROM active_inventory_assets a JOIN inventory_links l ON l.asset_id = a.id AND l.status IN ('verified','suggested') JOIN active_inventory_products p ON p.id = l.product_id
    WHERE a.kind = 'image' AND a.reference_status = 'approved' AND NOT a.presentation_example AND NOT (p.metadata ? 'diamondCut') AND (p.category = $1 OR upper(trim($3)) = upper(p.product_code)) AND ($2::uuid IS NULL OR p.id <> $2)
    ORDER BY (upper(trim($3)) = upper(p.product_code)) DESC, (p.style = 'BC' AND $1 = 'bracelet') DESC, p.style NULLS LAST, a.created_at, a.id LIMIT 200`, [target, linked, project.name ?? ""]);
  const linkedDesign = linked ? (await pool.query<{ design_code: string | null }>("SELECT design_code FROM active_inventory_products WHERE id = $1", [linked])).rows[0]?.design_code : null;
  for (const a of similar) {
    if (linkedDesign && a.design_code === linkedDesign) continue; // a size/carat variant of the same design is not "similar"
    cands.push({
      kind: "asset", id: a.id, role: "similar-construction", productCode: a.product_code, file: a.file!, mime: a.mime, sha256: a.sha256, thumbUrl: `/api/inventory/assets/${a.id}/thumb`,
      description: `a DIFFERENT inventory product (${a.product_code}${a.style ? `, style "${a.style}"` : ""}), not the target; for understanding component types only`,
      concept: `design:${a.design_code ?? a.product_code}`, dhash: a.analysis?.dhash ?? null,
    });
  }

  // Finish/presentation examples: approved, flagged by a person, measured white background.
  const { rows: finish } = await pool.query<Row>(`
    SELECT a.*, NULL::uuid AS product_id, NULL AS product_code, NULL AS design_code, NULL AS style, '' AS category, '' AS status, NULL AS metal_hint, NULL AS view_hint
    FROM active_inventory_assets a WHERE a.kind = 'image' AND a.presentation_example AND a.reference_status = 'approved' AND (a.analysis->>'whiteBackground')::boolean IS TRUE
    ORDER BY a.updated_at DESC LIMIT 20`);
  for (const a of finish) {
    cands.push({
      kind: "asset", id: a.id, role: "finish-example", productCode: null, file: a.file!, mime: a.mime, sha256: a.sha256, thumbUrl: `/api/inventory/assets/${a.id}/thumb`,
      description: "approved white-background presentation example of another piece; ignore its product, and add no shadow or floor reflection even if it shows one",
      concept: "finish", dhash: a.analysis?.dhash ?? null,
    });
  }

  const { rows: cuts } = await pool.query<Row>(`
    SELECT DISTINCT ON (a.id) a.*, p.style, p.product_code
    FROM active_inventory_assets a JOIN inventory_links l ON l.asset_id = a.id
    JOIN active_inventory_products p ON p.id = l.product_id
    WHERE p.metadata ? 'diamondCut' AND l.status <> 'rejected' AND a.reference_status = 'approved'
    ORDER BY a.id, p.product_code`);
  for (const a of cuts.sort((a,b) => a.product_code.localeCompare(b.product_code))) cands.push({
    kind: "asset", id: a.id, role: "diamond-cut", productCode: a.product_code, file: a.file!, mime: a.mime,
    sha256: a.sha256, thumbUrl: `/api/inventory/assets/${a.id}/thumb`, description: a.style ?? "Loose diamond",
    concept: `cut:${a.id}`, dhash: a.analysis?.dhash ?? null,
  });
  const guide = max > 0 ? await diamondGuide(cands.filter(c => c.role === "diamond-cut")) : undefined;
  const automatic = cands.filter(c => c.role !== "diamond-cut");
  if (guide) {
    cands.unshift(guide);
    automatic.push(guide);
  }
  const picked = choose(automatic, max, { ...ROLE_CAP, "diamond-cut": 1 });
  if (!picked.length) {
    if (max > 0) {
      const { rows: [lib] } = await pool.query<{ approved: number; examples: number }>(`SELECT
          count(*) FILTER (WHERE a.reference_status = 'approved' AND NOT a.presentation_example AND NOT (p.metadata ? 'diamondCut') AND p.category = $1)::int AS approved,
          count(DISTINCT a.id) FILTER (WHERE a.presentation_example AND a.reference_status = 'approved' AND (a.analysis->>'whiteBackground')::boolean IS TRUE)::int AS examples
        FROM active_inventory_assets a LEFT JOIN inventory_links l ON l.asset_id = a.id LEFT JOIN active_inventory_products p ON p.id = l.product_id WHERE a.kind = 'image'`, [target]);
      if (!lib.approved) reasons.push(`no ${target} image in the inventory is approved as a similar-product reference`);
      if (!lib.examples) reasons.push("no white-background image is approved as a presentation (style) example");
    }
    const why = max === 0 ? "JEWELRY_REFERENCE_MAX_IMAGES is 0" : reasons.length ? reasons.join("; ") : "no approved or verified reference fits this category";
    return { mode: "original-only", note: `No suitable inventory reference: ${why}. The original-only edit is used.`, refs: [], candidates: cands, max };
  }
  return { mode: "reference-assisted", note: null, refs: picked, candidates: cands, max };
}

/** Per-role caps and one-per-concept, in priority order. */
const ROLE_CAP: Record<RefRole, number> = { "verified-photo": 2, "verified-glb-render": 1, "neutral-geometry": 1, "similar-construction": 1, "finish-example": 1, "diamond-cut": 0 };
const PRIORITY: RefRole[] = ["verified-photo", "diamond-cut", "verified-glb-render", "neutral-geometry", "similar-construction", "finish-example"];

export function choose(cands: RefPick[], max: number, cap: Partial<Record<RefRole, number>> = ROLE_CAP): RefPick[] {
  const out: RefPick[] = [];
  const concepts = new Set<string>();
  const perRole = new Map<RefRole, number>();
  const glb = () => out.some((r) => r.role === "verified-glb-render" || r.role === "neutral-geometry");
  for (const role of PRIORITY) {
    for (const c of cands.filter((x) => x.role === role)) {
      if (out.length >= max) return out;
      if ((perRole.get(role) ?? 0) >= (cap[role] ?? 1)) break;
      if (concepts.has(c.concept)) continue;
      if ((role === "verified-glb-render" || role === "neutral-geometry") && glb()) continue; // one model view at most
      if (c.dhash && out.some((o) => o.dhash && hamming(o.dhash, c.dhash!) <= 6)) continue; // near-identical picture
      out.push(c); concepts.add(c.concept); perRole.set(role, (perRole.get(role) ?? 0) + 1);
    }
  }
  return out;
}

/** The user's own choice from the candidates (ids), validated: roles always come from the server. */
export function pickChosen(all: RefPick[], ids: string[], max: number): RefPick[] {
  const byId = new Map(all.map((c) => [c.id, c]));
  const want = [...new Set(ids)].map((id) => byId.get(id)).filter((c): c is RefPick => !!c);
  return choose(want, max, { "verified-photo": max, "verified-glb-render": 1, "neutral-geometry": 1, "similar-construction": max, "finish-example": 1, "diamond-cut": 1 });
}

// ---- library queries ---------------------------------------------------------------------------------------

export async function summary() {
  const [{ rows: [c] }, { rows: imports }] = await Promise.all([
    pool.query(`SELECT (SELECT count(*)::int FROM active_inventory_products) AS products,
      (SELECT count(*)::int FROM active_inventory_assets WHERE kind = 'image') AS images,
      (SELECT count(*)::int FROM active_inventory_assets WHERE kind = 'model') AS models,
      (SELECT count(*)::int FROM active_inventory_assets WHERE kind = 'model' AND status = 'unrenderable') AS unrenderable,
      (SELECT count(*)::int FROM inventory_renders r JOIN active_inventory_assets a ON a.id = r.model_id) AS renders,
      (SELECT count(*)::int FROM inventory_links l JOIN active_inventory_products p ON p.id=l.product_id JOIN active_inventory_assets a ON a.id=l.asset_id WHERE l.status = 'verified') AS verified_links,
      (SELECT count(*)::int FROM inventory_links l JOIN active_inventory_products p ON p.id=l.product_id JOIN active_inventory_assets a ON a.id=l.asset_id WHERE l.status = 'suggested') AS suggested_links,
      (SELECT count(*)::int FROM active_inventory_assets WHERE reference_status = 'approved') AS approved`),
    pool.query("SELECT id, archive_path, status, counts, error, started_at, finished_at FROM inventory_imports ORDER BY started_at DESC LIMIT 5"),
  ]);
  return { ...c, maxReferences: inventory.maxReferences, modelsAppUrl: inventory.modelsAppUrl, imports };
}

export async function listProducts(o: { q?: string; category?: string; limit?: number }) {
  const q = (o.q ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  const { rows } = await pool.query(`
    SELECT p.id, p.product_code, p.design_code, p.category, p.category_source, p.style,
      count(*) FILTER (WHERE a.kind = 'image')::int AS images, count(*) FILTER (WHERE a.kind = 'model')::int AS models,
      count(*) FILTER (WHERE l.status = 'verified')::int AS verified, count(*) FILTER (WHERE l.status = 'suggested')::int AS suggested,
      (array_agg(a.id ORDER BY a.kind DESC, a.created_at) FILTER (WHERE a.thumb IS NOT NULL))[1] AS thumb_asset
    FROM active_inventory_products p LEFT JOIN inventory_links l ON l.product_id = p.id LEFT JOIN active_inventory_assets a ON a.id = l.asset_id
    WHERE ($1 = '' OR replace(p.product_code, ' ', '') ILIKE '%' || replace($1, ' ', '') || '%' OR p.style ILIKE '%' || $1 || '%')
      AND ($2 = '' OR p.category = $2)
    GROUP BY p.id, p.product_code, p.design_code, p.category, p.category_source, p.style ORDER BY p.category, p.style NULLS LAST, p.product_code LIMIT $3`, [q, o.category ?? "", Math.min(500, o.limit ?? 200)]);
  return rows.map((r) => ({ ...r, thumbUrl: r.thumb_asset ? `/api/inventory/assets/${r.thumb_asset}/thumb` : null }));
}

export async function productDetail(id: string) {
  const { rows: [p] } = await pool.query("SELECT * FROM inventory_products WHERE id = $1", [id]);
  if (!p) return null;
  const { rows: assets } = await pool.query(`
    SELECT a.id, a.kind, a.mime, a.bytes, a.width, a.height, a.storage, a.original_name, a.status, a.analysis, a.validation, a.capture_kind, a.reflection,
      a.reference_status, a.presentation_example, a.view_label, a.notes, l.status AS link_status, l.evidence, l.metal_hint, l.view_hint, l.set_by,
      (SELECT json_agg(json_build_object('entry', s.entry_path, 'archive', s.archive_path)) FROM inventory_asset_sources s WHERE s.asset_id = a.id) AS sources
    FROM inventory_links l JOIN inventory_assets a ON a.id = l.asset_id WHERE l.product_id = $1 ORDER BY a.kind, l.view_hint NULLS LAST`, [id]);
  const { rows: renders } = await pool.query("SELECT id, model_id, view, mode, appearance, recipe, renderer_version, width, height, created_at FROM inventory_renders WHERE model_id = ANY($1) ORDER BY view, mode",
    [assets.filter((a) => a.kind === "model").map((a) => a.id)]);
  const { rows: tags } = await pool.query("SELECT id, asset_id, tag, source, detail FROM inventory_tags WHERE product_id = $1 OR asset_id = ANY($2) ORDER BY source, tag", [id, assets.map((a) => a.id)]);
  return {
    ...p,
    assets: assets.map((a) => ({ ...a, thumbUrl: a.kind === "image" || renders.some((r) => r.model_id === a.id) ? `/api/inventory/assets/${a.id}/thumb` : null, fileUrl: a.kind === "image" ? `/api/inventory/assets/${a.id}/file` : null, downloadUrl: a.kind === "model" ? `/api/inventory/assets/${a.id}/download` : null })),
    renders: renders.map((r) => ({ ...r, url: `/api/inventory/renders/${r.id}/file`, thumbUrl: `/api/inventory/renders/${r.id}/thumb` })),
    tags,
    hasVerifiedModel: assets.some((a) => a.kind === "model" && a.link_status === "verified"),
    modelsAppUrl: inventory.modelsAppUrl,
  };
}

/** A person confirms (or rejects) that files belong to a product. Evidence is appended, never replaced. */
export async function setLinkStatus(productId: string, status: "verified" | "suggested" | "rejected", assetIds: string[] | null, why: string): Promise<number> {
  const { rowCount } = await pool.query(`
    UPDATE inventory_links SET status = $2, set_by = 'human', updated_at = now(),
      evidence = evidence || jsonb_build_array(jsonb_build_object('source', 'human', 'detail', $3::text, 'at', now()))
    WHERE product_id = $1 AND ($4::uuid[] IS NULL OR asset_id = ANY($4))`, [productId, status, why.slice(0, 200), assetIds]);
  return rowCount ?? 0;
}

export async function addHumanTag(o: { productId: string | null; assetId: string | null; tag: string; detail: string }) {
  await pool.query(`INSERT INTO inventory_tags (id, product_id, asset_id, tag, source, detail) VALUES ($1,$2,$3,$4,'human',$5)
    ON CONFLICT (coalesce(product_id::text, ''), coalesce(asset_id::text, ''), tag, source) DO NOTHING`, [crypto.randomUUID(), o.productId, o.assetId, o.tag, o.detail.slice(0, 200)]);
}
