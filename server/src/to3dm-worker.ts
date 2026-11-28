// Worker thread for glbTo3dm (see to3dm.ts): converts one file and reports back.
import { parentPort, workerData } from "node:worker_threads";
import { glbTo3dm } from "./to3dm.ts";

const { src, dest } = workerData as { src: string; dest: string };
try {
  await glbTo3dm(src, dest);
  parentPort?.postMessage({ lumicast3dm: true, ok: true });
} catch (e) {
  parentPort?.postMessage({ lumicast3dm: true, ok: false, error: (e as Error).message });
}
