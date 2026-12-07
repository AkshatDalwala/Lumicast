// Worker thread: inspects, validates and renders one GLB at a time. The parent stops it after a time limit, so a
// pathological file cannot hang the import. No network access is used: the validator gets no external-resource
// loader, and the reader never resolves URIs.
import { parentPort } from "node:worker_threads";
import sharp from "sharp";
import { allNames, DEFAULT_LIMITS, inspectGlb, nameHints, readContainer } from "./inventory-glb.ts";
import { recipesFor, renderRaw, THUMB_SIZE, type RenderRecipe } from "./inventory-render.ts";

export interface ModelJob { id: number; bytes: Uint8Array; render: boolean; maxTriangles: number; deadline: number; recipes?: RenderRecipe[] }
export interface ModelResult {
  id: number;
  error?: string;
  inspection?: Awaited<ReturnType<typeof inspectGlb>>["inspection"];
  validation?: unknown;
  hints?: { tag: string; detail: string }[];
  renders?: { recipe: RenderRecipe; png: Uint8Array; thumb: Uint8Array; width: number; height: number }[];
}

const VALIDATE_MAX_BYTES = 200 * 1024 * 1024;

async function validate(bytes: Uint8Array): Promise<unknown> {
  if (bytes.byteLength > VALIDATE_MAX_BYTES) return { skipped: `Larger than ${VALIDATE_MAX_BYTES / 1024 / 1024} MB: not run through the validator.` };
  // @ts-expect-error gltf-validator ships no type declarations
  const validator = (await import("gltf-validator")).default ?? (await import("gltf-validator"));
  try {
    const r = await validator.validateBytes(bytes, {
      maxIssues: 30, writeTimestamp: false,
      externalResourceFunction: () => Promise.reject(new Error("External resources are not loaded.")),
    });
    const msgs = (r.issues?.messages ?? []) as { code: string; message: string; severity: number; pointer?: string }[];
    return {
      validator: `${r.validatorVersion ?? "gltf-validator"}`,
      errors: r.issues?.numErrors ?? 0, warnings: r.issues?.numWarnings ?? 0, infos: r.issues?.numInfos ?? 0, hints: r.issues?.numHints ?? 0, truncated: !!r.issues?.truncated,
      messages: msgs.slice(0, 15).map((m) => ({ code: m.code, severity: ["error", "warning", "info", "hint"][m.severity] ?? String(m.severity), message: String(m.message).slice(0, 200), pointer: m.pointer })),
      info: r.info ? { generator: r.info.generator, extensionsUsed: r.info.extensionsUsed, animationCount: r.info.animationCount, materialCount: r.info.materialCount, hasMorphTargets: r.info.hasMorphTargets, hasSkins: r.info.hasSkins, hasTextures: r.info.hasTextures, primitivesCount: r.info.primitivesCount, totalVertexCount: r.info.totalVertexCount, totalTriangleCount: r.info.totalTriangleCount } : null,
    };
  } catch (e) {
    return { failed: `Validator could not read the file: ${String((e as Error).message ?? e).slice(0, 200)}` };
  }
}

export async function processModel(job: ModelJob): Promise<ModelResult> {
  const validation = await validate(job.bytes);
  let names: string[] = [];
  try { names = allNames(readContainer(job.bytes).json); } catch { /* reported by inspectGlb */ }
  const { inspection, meshes } = await inspectGlb(job.bytes, { ...DEFAULT_LIMITS, maxTriangles: job.maxTriangles });
  const out: ModelResult = { id: job.id, inspection, validation, hints: nameHints(names), renders: [] };
  if (!job.render || !meshes) return out;
  for (const recipe of job.recipes ?? recipesFor(inspection)) {
    const raw = renderRaw(meshes, inspection.materials, recipe, job.deadline);
    const img = sharp(Buffer.from(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength), { raw: { width: raw.width, height: raw.height, channels: 3 } });
    const full = await img.resize(recipe.size, recipe.size, { kernel: "lanczos3" }).png({ compressionLevel: 9 }).toBuffer();
    const thumb = await sharp(full).resize(THUMB_SIZE, THUMB_SIZE).webp({ quality: 82 }).toBuffer();
    out.renders!.push({ recipe, png: new Uint8Array(full), thumb: new Uint8Array(thumb), width: recipe.size, height: recipe.size });
  }
  return out;
}

parentPort?.on("message", async (job: ModelJob) => {
  let res: ModelResult;
  try { res = await processModel(job); } catch (e) { res = { id: job.id, error: String((e as Error).message ?? e).slice(0, 300) }; }
  parentPort!.postMessage(res, (res.renders ?? []).flatMap((r) => [r.png.buffer as ArrayBuffer, r.thumb.buffer as ArrayBuffer]));
});
