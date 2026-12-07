// GLB inspection for the inventory library. Pure functions over bytes already in memory: nothing is fetched,
// nothing is executed, external URIs are never resolved. Runs inside the inventory worker (bounded, killable).
//
// What is recorded is what the file encodes. Names ("gold", "Diamond_Round", "Prong") are hints, not proof of what
// a part is; disconnected geometry is not proof of correctly separated components; model units are not millimetres.
import { Logger, NodeIO, type Document, type Node as GNode } from "@gltf-transform/core";

/** Required extensions this reader can honour (none: a file that *requires* anything else is not parsed). */
const SUPPORTED_REQUIRED = new Set<string>();
/** Material extensions that do not change how the neutral/base-colour renderer may treat a material. */
const HARMLESS_MATERIAL_EXT = new Set<string>(["KHR_materials_emissive_strength"]);

export interface InspectLimits { maxJsonBytes: number; maxNodes: number; maxTriangles: number; maxIslandVertices: number }
export const DEFAULT_LIMITS: InspectLimits = { maxJsonBytes: 64 * 1024 * 1024, maxNodes: 200_000, maxTriangles: 8_000_000, maxIslandVertices: 4_000_000 };

export interface GlbInspection {
  ok: boolean;
  /** Why the model cannot be rendered (malformed, external resources, unsupported required extension, too complex). */
  problems: string[];
  generator: string | null;
  version: string | null;
  extensionsUsed: string[];
  extensionsRequired: string[];
  scenes: number;
  nodes: number;
  meshes: number;
  primitives: number;
  /** Primitive modes other than triangles (points, lines) are counted, not rendered. */
  nonTrianglePrimitives: number;
  triangles: number;
  vertices: number;
  materials: { index: number; name: string | null; baseColor: number[] | null; metallic: number | null; roughness: number | null; extensions: string[]; primitives: number; hintUrl: boolean }[];
  /** True only when every used material is plain metallic-roughness with no texture and no unsupported extension. */
  materialsSupported: boolean;
  materialNote: string;
  textures: number;
  images: { embedded: number; external: number };
  animations: number;
  hierarchy: { depth: number; roots: string[]; namedNodes: number; sampleNames: string[] };
  /** Axis-aligned bounds in model units (scene space). Units are NOT verified: no physical size is inferred. */
  bounds: { min: number[]; max: number[]; size: number[] } | null;
  unitsNote: string;
  /** Geometric islands (welded by position). Null when the model was too large to count. Not component identity. */
  islands: number | null;
  islandsNote: string;
  /** Names found in the file that mention a product-style code, e.g. "/NLR 11140-2.84-6.5 $1.3dm". Hints only. */
  codeNames: string[];
  /** URLs present in metadata (never fetched). */
  externalUrlsInMetadata: number;
  componentIdentity: "uncertain";
}

export interface Mesh {
  /** World-space triangle corners: 9 floats per triangle. */
  positions: Float32Array;
  /** Per-corner normals (9 floats per triangle) or null when the primitive had none. */
  normals: Float32Array | null;
  material: number;
  /** One id per node-primitive instance, for outlines. */
  piece: number;
}

export class GlbError extends Error {}

interface RawGlb { json: any; bin: Uint8Array | null }

/** Validates the GLB container by hand before any parser sees it. Throws GlbError on anything malformed. */
export function readContainer(buf: Uint8Array, limits: InspectLimits = DEFAULT_LIMITS): RawGlb {
  if (buf.byteLength < 20) throw new GlbError("File is too short to be a GLB.");
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new GlbError("Not a GLB file (missing glTF header).");
  if (dv.getUint32(4, true) !== 2) throw new GlbError(`Unsupported GLB version ${dv.getUint32(4, true)} (only glTF 2.0).`);
  const total = dv.getUint32(8, true);
  if (total !== buf.byteLength) throw new GlbError(`GLB length field (${total}) does not match the file size (${buf.byteLength}).`);
  let off = 12, json: any = null, bin: Uint8Array | null = null;
  while (off + 8 <= total) {
    const len = dv.getUint32(off, true), type = dv.getUint32(off + 4, true);
    if (off + 8 + len > total) throw new GlbError("A GLB chunk runs past the end of the file.");
    const body = buf.subarray(off + 8, off + 8 + len);
    if (type === 0x4e4f534a) {
      if (json) throw new GlbError("GLB has two JSON chunks.");
      if (len > limits.maxJsonBytes) throw new GlbError("GLB JSON chunk is larger than allowed.");
      try { json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); } catch { throw new GlbError("GLB JSON chunk is not valid JSON."); }
    } else if (type === 0x004e4942 && !bin) bin = body;
    off += 8 + len + ((4 - (len % 4)) % 4);
  }
  if (!json || typeof json !== "object") throw new GlbError("GLB has no JSON chunk.");
  return { json, bin };
}

const isData = (u: unknown) => typeof u === "string" && /^data:/i.test(u);
/** Looks like a product code ("NLR 11140", "NER 2368", "SP 0014"). */
export const CODE_RE = /\b[A-Z]{2,5}\s?-?\d{3,6}/i;

/** Facts from the JSON alone (works even when the model cannot be parsed further). */
function jsonFacts(json: any) {
  const arr = (v: unknown) => (Array.isArray(v) ? v : []);
  const nodes = arr(json.nodes), meshes = arr(json.meshes), mats = arr(json.materials), images = arr(json.images), buffers = arr(json.buffers);
  const problems: string[] = [];
  const req = arr(json.extensionsRequired).map(String);
  for (const r of req) if (!SUPPORTED_REQUIRED.has(r)) problems.push(`Requires extension ${r}, which this reader does not support.`);
  const extBuffers = buffers.filter((b: any) => b?.uri !== undefined && !isData(b.uri)).length;
  if (extBuffers) problems.push(`${extBuffers} buffer(s) point to external files; external resources are never loaded.`);
  const extImages = images.filter((i: any) => i?.uri !== undefined && !isData(i.uri)).length;
  if (extImages) problems.push(`${extImages} texture image(s) point to external files; they were not loaded.`);
  const text = JSON.stringify(json);
  const urls = (text.match(/https?:\/\/[^"\s]+/g) ?? []).length;
  const names = nodes.map((n: any) => (typeof n?.name === "string" ? n.name : "")).filter(Boolean) as string[];
  const codeNames = [...new Set(names.filter((n) => CODE_RE.test(n)).map((n) => n.slice(0, 120)))].slice(0, 10);
  const materials = mats.map((m: any, index: number) => {
    const pbr = m?.pbrMetallicRoughness ?? {};
    const textured = ["baseColorTexture", "metallicRoughnessTexture"].some((k) => pbr[k]) || ["normalTexture", "occlusionTexture", "emissiveTexture"].some((k) => m?.[k]);
    return {
      index, name: typeof m?.name === "string" ? m.name.slice(0, 80) : null,
      baseColor: Array.isArray(pbr.baseColorFactor) ? pbr.baseColorFactor.map(Number) : null,
      metallic: typeof pbr.metallicFactor === "number" ? pbr.metallicFactor : null,
      roughness: typeof pbr.roughnessFactor === "number" ? pbr.roughnessFactor : null,
      extensions: Object.keys(m?.extensions ?? {}), primitives: 0, hintUrl: /https?:\/\//.test(JSON.stringify(m?.extras ?? {})), textured,
    };
  });
  for (const mesh of meshes) for (const p of arr(mesh?.primitives)) if (typeof p?.material === "number" && materials[p.material]) materials[p.material].primitives++;
  const unsupported = materials.filter((m: any) => m.primitives && (m.textured || m.extensions.some((e: string) => !HARMLESS_MATERIAL_EXT.has(e))));
  const materialsSupported = materials.length > 0 && unsupported.length === 0;
  const extList = [...new Set(unsupported.flatMap((m: any) => m.extensions.filter((e: string) => !HARMLESS_MATERIAL_EXT.has(e))))];
  const materialNote = !materials.length ? "No materials: rendered as neutral geometry."
    : materialsSupported ? "Plain base-colour materials only: a base-colour preview can be rendered (still not a verified appearance)."
      : `Materials use features this renderer does not reproduce (${[...(unsupported.some((m: any) => m.textured) ? ["textures"] : []), ...extList].join(", ")}): renders are neutral geometry references, not appearance references.`;
  return {
    problems, req, urls, codeNames, nodes: nodes.length, meshes: meshes.length,
    primitives: meshes.reduce((a: number, m: any) => a + arr(m?.primitives).length, 0),
    materials: materials.map(({ textured, ...m }: any) => m), materialsSupported, materialNote,
    textures: arr(json.textures).length, images: { embedded: images.length - extImages, external: extImages },
    animations: arr(json.animations).length, generator: typeof json.asset?.generator === "string" ? json.asset.generator.slice(0, 120) : null,
    version: typeof json.asset?.version === "string" ? json.asset.version : null, extensionsUsed: arr(json.extensionsUsed).map(String),
  };
}

/** Inspects a GLB and, when it can be rendered, returns its triangles in world space. */
export async function inspectGlb(buf: Uint8Array, limits: InspectLimits = DEFAULT_LIMITS): Promise<{ inspection: GlbInspection; meshes: Mesh[] | null }> {
  const raw = readContainer(buf, limits);
  const f = jsonFacts(raw.json);
  const base: GlbInspection = {
    ok: false, problems: [...f.problems], generator: f.generator, version: f.version, extensionsUsed: f.extensionsUsed, extensionsRequired: f.req,
    scenes: Array.isArray(raw.json.scenes) ? raw.json.scenes.length : 0, nodes: f.nodes, meshes: f.meshes, primitives: f.primitives, nonTrianglePrimitives: 0,
    triangles: 0, vertices: 0, materials: f.materials, materialsSupported: f.materialsSupported, materialNote: f.materialNote, textures: f.textures, images: f.images,
    animations: f.animations, hierarchy: { depth: 0, roots: [], namedNodes: 0, sampleNames: [] }, bounds: null,
    unitsNote: "Bounds are in the file's own units. No physical size (millimetres) is inferred: the file carries no verified scale.",
    islands: null, islandsNote: "", codeNames: f.codeNames, externalUrlsInMetadata: f.urls, componentIdentity: "uncertain",
  };
  if (f.nodes > limits.maxNodes) base.problems.push(`Has ${f.nodes} nodes (limit ${limits.maxNodes}).`);
  if (base.problems.length) return { inspection: base, meshes: null };

  let doc: Document;
  try {
    const io = new NodeIO().setLogger(new Logger(Logger.Verbosity.SILENT));
    doc = await io.readBinary(buf);
  } catch (e) {
    base.problems.push(`The glTF reader could not parse it: ${String((e as Error).message).slice(0, 200)}`);
    return { inspection: base, meshes: null };
  }
  const root = doc.getRoot();
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  if (!scene) { base.problems.push("The file has no scene."); return { inspection: base, meshes: null }; }

  // Hierarchy
  let depth = 0, named = 0;
  const sample: string[] = [];
  const walk = (n: GNode, d: number) => {
    depth = Math.max(depth, d);
    const name = n.getName();
    if (name) { named++; if (sample.length < 12 && !sample.includes(name)) sample.push(name.slice(0, 80)); }
    for (const c of n.listChildren()) walk(c, d + 1);
  };
  for (const r of scene.listChildren()) walk(r, 1);
  base.hierarchy = { depth, roots: scene.listChildren().map((n) => (n.getName() || "(unnamed)").slice(0, 120)).slice(0, 10), namedNodes: named, sampleNames: sample };

  // Count triangles first so an over-complex model is refused before arrays are built.
  const matIndex = new Map(root.listMaterials().map((m, i) => [m, i]));
  const instances: { node: GNode; prim: ReturnType<NonNullable<ReturnType<GNode["getMesh"]>>["listPrimitives"]>[number] }[] = [];
  scene.traverse((n) => { const m = n.getMesh(); if (m) for (const p of m.listPrimitives()) instances.push({ node: n, prim: p }); });
  let tris = 0, verts = 0, nonTri = 0;
  for (const { prim } of instances) {
    const pos = prim.getAttribute("POSITION");
    if (!pos) continue;
    const mode = prim.getMode();
    const count = prim.getIndices()?.getCount() ?? pos.getCount();
    if (mode === 4) tris += Math.floor(count / 3); else if (mode === 5 || mode === 6) tris += Math.max(0, count - 2); else { nonTri++; continue; }
    verts += pos.getCount();
  }
  base.triangles = tris; base.vertices = verts; base.nonTrianglePrimitives = nonTri;
  if (tris === 0) { base.problems.push("No triangle geometry to render."); return { inspection: base, meshes: null }; }
  if (tris > limits.maxTriangles) { base.problems.push(`Has ${tris.toLocaleString("en")} triangles (limit ${limits.maxTriangles.toLocaleString("en")}).`); return { inspection: base, meshes: null }; }

  const meshes: Mesh[] = [];
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  const tmp = [0, 0, 0];
  let islands = 0;
  const countIslands = verts <= limits.maxIslandVertices;
  for (const [piece, { node, prim }] of instances.entries()) {
    const pos = prim.getAttribute("POSITION");
    const mode = prim.getMode();
    if (!pos || (mode !== 4 && mode !== 5 && mode !== 6)) continue;
    const nrm = prim.getAttribute("NORMAL");
    const m = node.getWorldMatrix();
    const nm = normalMatrix(m);
    const n = pos.getCount();
    const P = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      pos.getElement(i, tmp);
      const x = tmp[0], y = tmp[1], z = tmp[2];
      const wx = m[0] * x + m[4] * y + m[8] * z + m[12], wy = m[1] * x + m[5] * y + m[9] * z + m[13], wz = m[2] * x + m[6] * y + m[10] * z + m[14];
      if (!Number.isFinite(wx + wy + wz)) { base.problems.push("Vertex positions contain invalid numbers."); return { inspection: base, meshes: null }; }
      P[i * 3] = wx; P[i * 3 + 1] = wy; P[i * 3 + 2] = wz;
      if (wx < min[0]) min[0] = wx; if (wy < min[1]) min[1] = wy; if (wz < min[2]) min[2] = wz;
      if (wx > max[0]) max[0] = wx; if (wy > max[1]) max[1] = wy; if (wz > max[2]) max[2] = wz;
    }
    let N: Float32Array | null = null;
    if (nrm && nrm.getCount() === n) {
      N = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        nrm.getElement(i, tmp);
        const x = nm[0] * tmp[0] + nm[3] * tmp[1] + nm[6] * tmp[2], y = nm[1] * tmp[0] + nm[4] * tmp[1] + nm[7] * tmp[2], z = nm[2] * tmp[0] + nm[5] * tmp[1] + nm[8] * tmp[2];
        const l = Math.hypot(x, y, z) || 1;
        N[i * 3] = x / l; N[i * 3 + 1] = y / l; N[i * 3 + 2] = z / l;
      }
    }
    const idx = triangleIndices(prim.getIndices()?.getArray() ?? null, n, mode);
    for (let i = 0; i < idx.length; i++) if (idx[i] >= n) { base.problems.push("Triangle indices point past the vertex list."); return { inspection: base, meshes: null }; }
    const t = idx.length / 3;
    const positions = new Float32Array(t * 9);
    const normals = N ? new Float32Array(t * 9) : null;
    for (let k = 0; k < idx.length; k++) {
      const v = idx[k] * 3;
      positions[k * 3] = P[v]; positions[k * 3 + 1] = P[v + 1]; positions[k * 3 + 2] = P[v + 2];
      if (normals && N) { normals[k * 3] = N[v]; normals[k * 3 + 1] = N[v + 1]; normals[k * 3 + 2] = N[v + 2]; }
    }
    const mat = prim.getMaterial();
    meshes.push({ positions, normals, material: mat ? matIndex.get(mat) ?? -1 : -1, piece });
    if (countIslands) islands += islandCount(P, idx);
  }
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  base.bounds = { min: min.map(round), max: max.map(round), size: size.map(round) };
  base.islands = countIslands ? islands : null;
  base.islandsNote = countIslands
    ? "Separate pieces of geometry (vertices welded by position). This does not show which jewelry components they are, or that the model is correctly separated."
    : `Not counted: more than ${limits.maxIslandVertices.toLocaleString("en")} vertices.`;
  if (!size.every((s) => Number.isFinite(s)) || Math.max(...size) <= 0) { base.problems.push("The model has no extent."); return { inspection: base, meshes: null }; }
  base.ok = true;
  return { inspection: base, meshes };
}

const round = (v: number) => Math.round(v * 1e5) / 1e5;

function triangleIndices(src: ArrayLike<number> | null, n: number, mode: number): Uint32Array {
  const get = (i: number) => (src ? src[i] : i);
  const count = src ? src.length : n;
  if (mode === 4) { const out = new Uint32Array(count - (count % 3)); for (let i = 0; i < out.length; i++) out[i] = get(i); return out; }
  const t = Math.max(0, count - 2), out = new Uint32Array(t * 3);
  for (let i = 0; i < t; i++) {
    if (mode === 5) { const a = get(i), b = get(i + 1), c = get(i + 2); if (i % 2) { out[i * 3] = b; out[i * 3 + 1] = a; } else { out[i * 3] = a; out[i * 3 + 1] = b; } out[i * 3 + 2] = c; }
    else { out[i * 3] = get(0); out[i * 3 + 1] = get(i + 1); out[i * 3 + 2] = get(i + 2); }
  }
  return out;
}

/** Inverse-transpose of the upper 3×3 of a column-major 4×4 matrix. */
function normalMatrix(m: ArrayLike<number>): number[] {
  const a = m[0], b = m[1], c = m[2], d = m[4], e = m[5], f = m[6], g = m[8], h = m[9], i = m[10];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C || 1;
  return [A / det, B / det, C / det, -(b * i - c * h) / det, (a * i - c * g) / det, -(a * h - b * g) / det, (b * f - c * e) / det, -(a * f - c * d) / det, (a * e - b * d) / det];
}

/** Connected components of one primitive, with vertices welded by quantised position. */
function islandCount(P: Float32Array, idx: Uint32Array): number {
  const n = P.length / 3;
  if (!n || !idx.length) return 0;
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < P.length; i++) { if (P[i] < lo) lo = P[i]; if (P[i] > hi) hi = P[i]; }
  const q = (hi - lo) / 1e6 || 1e-9;
  const key = new Map<string, number>();
  const weld = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const k = `${Math.round(P[i * 3] / q)},${Math.round(P[i * 3 + 1] / q)},${Math.round(P[i * 3 + 2] / q)}`;
    let w = key.get(k);
    if (w === undefined) { w = key.size; key.set(k, w); }
    weld[i] = w;
  }
  const parent = new Uint32Array(key.size);
  for (let i = 0; i < parent.length; i++) parent[i] = i;
  const find = (x: number) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const used = new Uint8Array(key.size);
  for (let t = 0; t < idx.length; t += 3) {
    const a = find(weld[idx[t]]), b = find(weld[idx[t + 1]]), c = find(weld[idx[t + 2]]);
    used[weld[idx[t]]] = used[weld[idx[t + 1]]] = used[weld[idx[t + 2]]] = 1;
    if (a !== b) parent[a] = b;
    const b2 = find(b);
    if (find(c) !== b2) parent[find(c)] = b2;
  }
  let roots = 0;
  for (let i = 0; i < parent.length; i++) if (used[i] && find(i) === i) roots++;
  return roots;
}

// ---- hints from names (never proof) ---------------------------------------------------------------------

export const COMPONENT_TAGS = [
  "clasp", "lock", "safety-catch", "hinge", "chain-link", "connector", "repeating-pattern", "bail", "pendant-body",
  "prong", "bezel", "basket", "gallery", "post", "earring-backing", "ring-shank", "shoulders", "stone-arrangement", "enamel", "decorative-finish",
] as const;
export type ComponentTag = (typeof COMPONENT_TAGS)[number];

const NAME_HINTS: [RegExp, ComponentTag][] = [
  [/\bprongs?\b|prong[_ ]/i, "prong"], [/\bbezel/i, "bezel"], [/\bbasket/i, "basket"], [/\bgallery/i, "gallery"],
  [/\bclasp/i, "clasp"], [/\block\b|lobster/i, "lock"], [/safety/i, "safety-catch"], [/\bhinge/i, "hinge"],
  [/\blinks?\b|chain/i, "chain-link"], [/connector|jump ?ring/i, "connector"], [/\bbail\b/i, "bail"],
  [/\bposts?\b|\bpin\b/i, "post"], [/butterfly|push ?back|earring ?back|\bbacking\b/i, "earring-backing"],
  [/\bshank\b/i, "ring-shank"], [/shoulder/i, "shoulders"], [/diamond|\bgem\b|gem[_ \d]|\bstone/i, "stone-arrangement"], [/enamel/i, "enamel"],
  [/milgrain|engrav|filigree|texture/i, "decorative-finish"],
];

/** Tags suggested by node and material names, with how many names matched. Source: "model-naming". */
export function nameHints(names: string[]): { tag: ComponentTag; detail: string }[] {
  const hits = new Map<ComponentTag, { n: number; example: string }>();
  for (const name of names) {
    if (/created with|octonus|https?:/i.test(name)) continue;
    for (const [re, tag] of NAME_HINTS) if (re.test(name)) {
      const h = hits.get(tag) ?? { n: 0, example: name.slice(0, 60) };
      h.n++; hits.set(tag, h);
    }
  }
  return [...hits].map(([tag, h]) => ({ tag, detail: `${h.n} node/material name(s) such as "${h.example}"` }));
}

/** Every node and material name in the JSON (for hints), capped. */
export function allNames(json: any): string[] {
  const out: string[] = [];
  for (const n of Array.isArray(json?.nodes) ? json.nodes : []) if (typeof n?.name === "string" && n.name) out.push(n.name);
  for (const m of Array.isArray(json?.materials) ? json.materials : []) if (typeof m?.name === "string" && m.name) out.push(m.name);
  for (const m of Array.isArray(json?.meshes) ? json.meshes : []) if (typeof m?.name === "string" && m.name) out.push(m.name);
  return out.slice(0, 50_000);
}
