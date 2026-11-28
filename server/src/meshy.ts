// Meshy API client (https://docs.meshy.ai): Image to 3D (1 photo) and Multi-Image to 3D (2–4 photos).
//   POST /openapi/v1/image-to-3d        { image_url, ... }       → { result: taskId }
//   POST /openapi/v1/multi-image-to-3d  { image_urls: [1..4] }   → { result: taskId }
//   GET  /openapi/v1/{endpoint}/:id     → task { status, progress, model_urls, thumbnail_url, consumed_credits, ... }
//   GET  /openapi/v1/balance            → { balance, monthly_credits, permanent_credits }
// Creating a task spends credits, so a create call is never retried automatically.

// Overridable only so a local stand-in can be used in tests.
const BASE = process.env.MESHY_BASE_URL || "https://api.meshy.ai";

export type Endpoint = "image-to-3d" | "multi-image-to-3d";
export type AiModel = "latest" | "meshy-6" | "meshy-6-lite";
export const AI_MODELS: AiModel[] = ["latest", "meshy-6", "meshy-6-lite"];

/** Lumicast makes plain, untextured CAD meshes only (no colour or material texture). */
export interface ConversionOptions {
  /** high: Meshy's 2K geometry (finer detail, +5 credits; Meshy 7.1 only). */
  detail: "standard" | "high";
  aiModel: AiModel;
}

/** Only GLB is requested from the provider; Lumicast makes the .3dm (Rhino) file from it locally. */
export const FORMATS = ["glb"] as const;
export type Format = (typeof FORMATS)[number];

export interface MeshyTask {
  id: string;
  status: "PENDING" | "IN_PROGRESS" | "SUCCEEDED" | "FAILED" | "CANCELED";
  progress?: number;
  preceding_tasks?: number;
  model_urls?: Partial<Record<string, string>>;
  thumbnail_url?: string;
  consumed_credits?: number;
  task_error?: { message?: string } | null;
}

export class MeshyError extends Error {
  /** HTTP status, or null when Meshy could not be reached. */
  readonly status: number | null;
  /** True when Meshy definitely did not create anything (a 4xx answer). */
  readonly definite: boolean;
  constructor(message: string, status: number | null) {
    super(message);
    this.status = status;
    this.definite = status !== null && status >= 400 && status < 500;
  }
}

export const supportsHighDetail = (m: AiModel) => m === "latest";

/** Credits per untextured request from Meshy's pricing table. */
export function estimateCredits(o: ConversionOptions): number {
  const base = o.aiModel === "meshy-6-lite" ? 5 : 20;
  return base + (o.detail === "high" && supportsHighDetail(o.aiModel) ? 5 : 0);
}

function requestBody(o: ConversionOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    ai_model: o.aiModel,
    should_texture: false,
    target_formats: [...FORMATS],
  };
  if (o.detail === "high" && supportsHighDetail(o.aiModel)) body.geometry_resolution = "2k";
  return body;
}

// These messages are shown on the website, so they never name the provider. The provider's own error text
// goes to the server log only.
function friendly(status: number): string {
  switch (status) {
    case 401: return "The 3D engine rejected the API key. An admin needs to check the key on the server.";
    case 402: return "There are not enough credits left for this model. An admin needs to add credits, then try again.";
    case 403: return "This photo was declined by the content check. Try a different photo.";
    case 404: return "The 3D engine could not find this model.";
    case 429: return "The 3D engine is busy right now. Wait a minute, then try again.";
    default: return status < 500 ? "The 3D engine could not use this request. Try different photos." : `The 3D engine had a problem (${status}). Try again in a few minutes.`;
  }
}

async function call<T>(key: string, method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 60_000): Promise<T> {
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new MeshyError("Could not reach the 3D engine (network problem or timeout).", null);
  }
  const text = await res.text();
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok) {
    const detail = (json as { message?: string } | null)?.message ?? text.slice(0, 200);
    console.warn(`[meshy] ${method} ${path} → ${res.status}: ${detail}`);
    throw new MeshyError(friendly(res.status), res.status);
  }
  return json as T;
}

/** Creates the Meshy task. `images` are data URIs, front view first. */
export async function createTask(key: string, images: string[], o: ConversionOptions): Promise<{ taskId: string; endpoint: Endpoint }> {
  const endpoint: Endpoint = images.length === 1 ? "image-to-3d" : "multi-image-to-3d";
  const body = { ...(images.length === 1 ? { image_url: images[0] } : { image_urls: images }), ...requestBody(o) };
  const r = await call<{ result?: string }>(key, "POST", `/openapi/v1/${endpoint}`, body, 180_000);
  if (!r?.result) throw new MeshyError("The 3D engine answered without a task id.", null);
  return { taskId: r.result, endpoint };
}

export function getTask(key: string, endpoint: Endpoint, id: string): Promise<MeshyTask> {
  return call<MeshyTask>(key, "GET", `/openapi/v1/${endpoint}/${encodeURIComponent(id)}`);
}

export function getBalance(key: string): Promise<{ balance: number; monthly_credits?: number; permanent_credits?: number }> {
  return call(key, "GET", "/openapi/v1/balance", undefined, 15_000);
}
