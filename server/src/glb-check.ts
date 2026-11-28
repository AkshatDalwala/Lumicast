// Checks a downloaded GLB before a model is marked ready: real GLB container, intact length, at least one
// mesh with vertices, and no resources that would be fetched from elsewhere.
import fs from "node:fs";

export interface GlbInfo { bytes: number; meshes: number; vertices: number; triangles: number; embeddedImages: number }

export function checkGlb(file: string): GlbInfo {
  const bytes = fs.statSync(file).size;
  if (bytes < 20) throw new Error("the model file is empty");
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(20);
    fs.readSync(fd, head, 0, 20, 0);
    if (head.toString("ascii", 0, 4) !== "glTF") throw new Error("the file is not a GLB model");
    if (head.readUInt32LE(4) !== 2) throw new Error(`unsupported GLB version ${head.readUInt32LE(4)}`);
    if (head.readUInt32LE(8) !== bytes) throw new Error(`the model file is incomplete (${bytes} of ${head.readUInt32LE(8)} bytes)`);
    const jsonLen = head.readUInt32LE(12);
    if (head.readUInt32LE(16) !== 0x4e4f534a || jsonLen > 64 * 1024 * 1024 || 20 + jsonLen > bytes) throw new Error("the GLB structure is damaged");
    const jsonBuf = Buffer.alloc(jsonLen);
    fs.readSync(fd, jsonBuf, 0, jsonLen, 20);
    let json: any;
    try { json = JSON.parse(jsonBuf.toString("utf8")); } catch { throw new Error("the GLB description is unreadable"); }
    const external = [...(json.buffers ?? []), ...(json.images ?? [])].filter((x: any) => typeof x?.uri === "string" && !x.uri.startsWith("data:"));
    if (external.length) throw new Error("the model refers to external files");
    let meshes = 0, vertices = 0, triangles = 0;
    for (const m of json.meshes ?? []) {
      for (const p of m.primitives ?? []) {
        const pos = json.accessors?.[p.attributes?.POSITION];
        if (!pos?.count) continue;
        meshes++;
        vertices += pos.count;
        if ((p.mode ?? 4) === 4) triangles += Math.floor((p.indices !== undefined ? json.accessors?.[p.indices]?.count ?? 0 : pos.count) / 3);
      }
    }
    if (!meshes || vertices < 3) throw new Error("the model contains no mesh geometry");
    const bin = Buffer.alloc(8);
    if (20 + jsonLen + 8 > bytes || (fs.readSync(fd, bin, 0, 8, 20 + jsonLen), bin.readUInt32LE(4) !== 0x004e4942)) throw new Error("the GLB has no geometry data");
    return { bytes, meshes, vertices, triangles, embeddedImages: (json.images ?? []).length };
  } finally {
    fs.closeSync(fd);
  }
}
