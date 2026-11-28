// Converts a GLB mesh (as Meshy delivers it: uncompressed triangles) into a Rhino .3dm file with rhino3dm
// (McNeel's open-source library). glTF is Y-up and Rhino is Z-up, so the mesh is turned to stand upright.
import fs from "node:fs";
import { Worker } from "node:worker_threads";
import rhino3dm from "rhino3dm";

type Rhino = Awaited<ReturnType<typeof rhino3dm>>;
let rhinoReady: Promise<Rhino> | null = null;
const loadRhino = () => (rhinoReady ??= rhino3dm());

const COMPONENT: Record<number, { bytes: number; read: (v: DataView, o: number) => number }> = {
  5121: { bytes: 1, read: (v, o) => v.getUint8(o) },
  5123: { bytes: 2, read: (v, o) => v.getUint16(o, true) },
  5125: { bytes: 4, read: (v, o) => v.getUint32(o, true) },
  5126: { bytes: 4, read: (v, o) => v.getFloat32(o, true) },
};

interface Gltf {
  accessors: { bufferView?: number; byteOffset?: number; componentType: number; count: number; type: string }[];
  bufferViews: { byteOffset?: number; byteLength: number; byteStride?: number }[];
  meshes: { primitives: { attributes: Record<string, number>; indices?: number; mode?: number }[] }[];
  nodes?: { mesh?: number; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }[];
  extensionsRequired?: string[];
}

/** Reads every triangle mesh in a GLB. Node transforms are not applied (Meshy exports one untransformed mesh). */
function readGlb(buf: Buffer): { positions: Float32Array; indices: Uint32Array }[] {
  if (buf.toString("ascii", 0, 4) !== "glTF") throw new Error("not a GLB file");
  const jsonLen = buf.readUInt32LE(12);
  const json = JSON.parse(buf.toString("utf8", 20, 20 + jsonLen)) as Gltf;
  if (json.extensionsRequired?.length) throw new Error(`compressed GLB not supported (${json.extensionsRequired.join(", ")})`);
  const binStart = 20 + jsonLen + 8;
  const view = new DataView(buf.buffer, buf.byteOffset + binStart, buf.length - binStart);

  const read = (index: number, width: number): number[] | Float32Array | Uint32Array => {
    const a = json.accessors[index];
    const bv = json.bufferViews[a.bufferView ?? 0];
    const c = COMPONENT[a.componentType];
    const stride = bv.byteStride || c.bytes * width;
    const base = (bv.byteOffset ?? 0) + (a.byteOffset ?? 0);
    const out = a.componentType === 5126 ? new Float32Array(a.count * width) : new Uint32Array(a.count * width);
    for (let i = 0; i < a.count; i++) {
      for (let k = 0; k < width; k++) out[i * width + k] = c.read(view, base + i * stride + k * c.bytes);
    }
    return out;
  };

  const meshes: { positions: Float32Array; indices: Uint32Array }[] = [];
  for (const m of json.meshes) {
    for (const p of m.primitives) {
      if ((p.mode ?? 4) !== 4) continue; // triangles only
      const positions = read(p.attributes.POSITION, 3) as Float32Array;
      const indices = p.indices !== undefined
        ? (read(p.indices, 1) as Uint32Array)
        : Uint32Array.from({ length: positions.length / 3 }, (_, i) => i);
      meshes.push({ positions, indices });
    }
  }
  if (!meshes.length) throw new Error("the GLB has no triangle mesh");
  return meshes;
}

/** Converts in a worker thread: a large mesh takes ~20 s, which would otherwise freeze the whole server. */
export function glbTo3dmInWorker(src: string, dest: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // Pass on only warning settings: options like --watch-path belong to the main process, not the worker.
    const execArgv = process.execArgv.filter((a) => a.startsWith("--disable-warning"));
    const w = new Worker(new URL("./to3dm-worker.ts", import.meta.url), { workerData: { src, dest }, execArgv });
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (error) { void w.terminate(); reject(error); } else resolve();
    };
    // Only our tagged result counts: in watch mode Node also posts its own messages from the worker
    // (the files it loaded), which must not be mistaken for the result.
    w.on("message", (m: { lumicast3dm?: boolean; ok?: boolean; error?: string }) => {
      if (m?.lumicast3dm) finish(m.ok ? undefined : new Error(m.error || "3dm conversion failed"));
    });
    w.once("error", (e) => finish(e));
    w.once("exit", (code) => finish(code === 0 ? new Error("3dm conversion ended without a result") : new Error(`3dm conversion stopped (exit ${code})`)));
  });
}

/** Writes `dest` (.3dm) from the GLB at `src`. Units are millimetres; the size is Meshy's (not real-world). */
export async function glbTo3dm(src: string, dest: string): Promise<void> {
  const rhino = await loadRhino();
  const doc = new rhino.File3dm();
  doc.settings().modelUnitSystem = rhino.UnitSystem.Millimeters;
  for (const part of readGlb(fs.readFileSync(src))) {
    const mesh = new rhino.Mesh();
    const verts = mesh.vertices();
    const p = part.positions;
    // glTF (x, y, z) with Y up → Rhino (x, -z, y) with Z up.
    for (let i = 0; i < p.length; i += 3) verts.add(p[i], -p[i + 2], p[i + 1]);
    const faces = mesh.faces();
    const t = part.indices;
    for (let i = 0; i < t.length; i += 3) faces.addTriFace(t[i], t[i + 1], t[i + 2]);
    mesh.normals().computeNormals();
    mesh.compact();
    // rhino3dm's typings omit the optional attributes argument and the WASM delete() methods.
    (doc.objects() as unknown as { add: (g: unknown, a: unknown) => void }).add(mesh, null);
    (mesh as unknown as { delete?: () => void }).delete?.();
  }
  const bytes = doc.toByteArray();
  (doc as unknown as { delete?: () => void }).delete?.();
  fs.writeFileSync(`${dest}.part`, bytes);
  fs.renameSync(`${dest}.part`, dest);
}
