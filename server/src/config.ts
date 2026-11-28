// All settings and credentials come from server/.env (see .env.example). Restart the server after editing it.
import crypto from "node:crypto";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

// Load server/.env here rather than with --env-file: in watch mode Node would also watch that file's
// folder on Windows, and file writes in server/data would restart the server in a loop.
try { process.loadEnvFile(path.join(root, ".env")); } catch { /* no .env: use defaults */ }

if (!process.env.SESSION_SECRET) {
  console.warn("SESSION_SECRET is not set in server/.env: admin sign-ins will not survive a server restart.");
}

/** The one Gemini model this app calls. It edits photos; nothing else (no video, no text model) is used. */
export const IMAGE_MODEL = "gemini-3.1-flash-image";
export const IMAGE_SIZES = ["1K", "2K", "4K"] as const;
export const ASPECT_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"] as const;
/** Longest side Google documents for each size (1:1). Used only to report a mismatch, never to resize. */
export const SIZE_PIXELS: Record<string, number> = { "1K": 1024, "2K": 2048, "4K": 4096 };
/** Google's list price per output image for IMAGE_MODEL, read from the pricing page on 2026-11-20. */
export const LIST_PRICE_USD: Record<string, number> = { "1K": 0.067, "2K": 0.101, "4K": 0.151 };

const env = (name: string) => (process.env[name] ?? "").trim();
const askedModel = env("GEMINI_IMAGE_MODEL") || IMAGE_MODEL;
const askedSize = (env("GEMINI_IMAGE_SIZE") || "2K").toUpperCase();
const askedAspect = env("GEMINI_IMAGE_ASPECT_RATIO") || "1:1";
/** Settings the server refuses to guess around: image editing stays off until they are corrected. */
const geminiProblems: string[] = [];
if (askedModel !== IMAGE_MODEL) geminiProblems.push(`GEMINI_IMAGE_MODEL is "${askedModel}", but this app only uses ${IMAGE_MODEL}. Set GEMINI_IMAGE_MODEL=${IMAGE_MODEL} in server/.env.`);
if (!(IMAGE_SIZES as readonly string[]).includes(askedSize)) geminiProblems.push(`GEMINI_IMAGE_SIZE is "${askedSize}". Use 1K, 2K or 4K.`);
if (!(ASPECT_RATIOS as readonly string[]).includes(askedAspect)) geminiProblems.push(`GEMINI_IMAGE_ASPECT_RATIO is "${askedAspect}". Use one of ${ASPECT_RATIOS.join(", ")}.`);

export const config = {
  port: Number(process.env.PORT ?? 4420),
  /** Listen on all network interfaces so other devices on the LAN can open the app. */
  lan: process.env.LAN_ACCESS === "true",
  production: process.env.NODE_ENV === "production",
  databaseUrl: (process.env.DATABASE_URL ?? "").trim(),
  /** Uploaded photos and downloaded model files (the database stores only their names). */
  dataDir: path.resolve(root, process.env.DATA_DIR ?? "data"),
  clientDist: path.resolve(root, "../client/dist"),
  adminEmail: (process.env.ADMIN_EMAIL ?? "").trim().toLowerCase(),
  adminPasswordHash: (process.env.ADMIN_PASSWORD_HASH ?? "").trim(),
  sessionSecret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex"),
  meshyApiKey: (process.env.MESHY_API_KEY ?? "").trim(),
  /** latest (Meshy 7.1) | meshy-6 | meshy-6-lite */
  meshyAiModel: (["latest", "meshy-6", "meshy-6-lite"].includes(process.env.MESHY_AI_MODEL?.trim() ?? "") ? process.env.MESHY_AI_MODEL!.trim() : "latest") as "latest" | "meshy-6" | "meshy-6-lite",
  /** Safety cap: models allowed per 24 hours. */
  dailyLimit: /^\d+$/.test(process.env.DAILY_LIMIT?.trim() ?? "") ? Number(process.env.DAILY_LIMIT!.trim()) : 25,
  gemini: {
    apiKey: env("GEMINI_API_KEY"),
    model: IMAGE_MODEL as string,
    /** 1K | 2K | 4K (default 2K). */
    imageSize: askedSize,
    aspectRatio: askedAspect,
    /** Wrong model / size / aspect ratio in server/.env: shown to the user, never silently replaced. */
    problems: geminiProblems,
    /** Images one "Generate" click may request. */
    maxOutputs: intEnv("GEMINI_IMAGE_MAX_OUTPUTS_PER_BATCH", 3, 1, 4),
    maxImages: 4,
    timeoutMs: intEnv("GEMINI_TIMEOUT_MS", 240_000, 10_000, 600_000),
    /** Requests sent at the same time (default 1: one view after another). */
    concurrency: intEnv("GEMINI_IMAGE_CONCURRENCY", 1, 1, 4),
    dailyLimit: intEnv("GEMINI_DAILY_IMAGE_LIMIT", 60, 0, 10_000),
    /** Your own price per image, if you want it to replace Google's list price in the estimate. */
    pricePerImageUsd: /^\d+(\.\d+)?$/.test(env("GEMINI_PRICE_PER_IMAGE_USD")) ? Number(env("GEMINI_PRICE_PER_IMAGE_USD")) : null,
  },
};

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const v = (process.env[name] ?? "").trim();
  return /^\d+$/.test(v) ? Math.min(max, Math.max(min, Number(v))) : fallback;
}

if (process.env.MESHY_AI_MODEL && config.meshyAiModel !== process.env.MESHY_AI_MODEL.trim()) {
  console.warn(`MESHY_AI_MODEL "${process.env.MESHY_AI_MODEL}" is not latest, meshy-6 or meshy-6-lite: using latest.`);
}
if (!config.meshyApiKey) console.warn("MESHY_API_KEY is not set in server/.env: the converter stays disabled until it is.");
if (!config.gemini.apiKey) console.warn("GEMINI_API_KEY is not set in server/.env: studio images stay disabled until it is.");
for (const p of geminiProblems) console.warn(`[gemini] ${p}`);
