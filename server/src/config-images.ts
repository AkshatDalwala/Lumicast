// Image Generator settings (Gemini). Values come from server/.env.
import { intEnv } from "./config.ts";

/** Default for new jewelry edits using selected original photos or video frames. */
export const IMAGE_MODEL = "gemini-nano-banana-2.1";
/**
 * Image models this app knows the list price of. The configured model is used as is: if Google refuses it, the
 * request fails with a message and nothing is substituted. Prices are Google's paid-tier list prices from
 * ai.google.dev/gemini-api/docs/pricing, checked 2026-12-03. They are ESTIMATES: thinking and text output tokens
 * (billed separately) are not included, and your Google bill is the actual cost.
 * Thinking: Google documents Gemini 3 image models as thinking models whose thinking "cannot be disabled", and
 * documents no thinking level for gemini-3-pro-image, so the app sends no thinking setting at all.
 */
export const IMAGE_MODELS: Record<string, { label: string; outputUsd: Record<string, number>; inputImageUsd: number | null; textInUsdPerM: number | null; textOutUsdPerM: number | null }> = {
  [IMAGE_MODEL]: { label: "Gemini Nano Banana 2.1", outputUsd: { "1K": 0.0336, "2K": 0.0504, "4K": 0.113 }, inputImageUsd: null, textInUsdPerM: 1.5, textOutUsdPerM: 7.5 },
  // Text input $2 / 1M tokens; text and thinking output $12 / 1M tokens (pricing page, checked 2026-12-04).
  "gemini-3-pro-image": { label: "Gemini 3 Pro Image", outputUsd: { "1K": 0.134, "2K": 0.134, "4K": 0.24 }, inputImageUsd: 0.0011, textInUsdPerM: 2, textOutUsdPerM: 12 },
  "gemini-3.1-flash-image": { label: "Gemini 3.1 Flash Image", outputUsd: { "1K": 0.067, "2K": 0.101, "4K": 0.151 }, inputImageUsd: null, textInUsdPerM: null, textOutUsdPerM: null },
};
export const PRICES_CHECKED = "2026-12-07";
export const IMAGE_SIZES = ["1K", "2K", "4K"] as const;
export const ASPECT_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"] as const;
/** Longest side Google documents for each size (1:1). Used only to report a mismatch, never to resize. */
export const SIZE_PIXELS: Record<string, number> = { "1K": 1024, "2K": 2048, "4K": 4096 };

const env = (name: string) => (process.env[name] ?? "").trim();
const askedModel = env("GEMINI_IMAGE_MODEL") || IMAGE_MODEL;
const askedSize = (env("GEMINI_IMAGE_SIZE") || "2K").toUpperCase();
const askedAspect = env("GEMINI_IMAGE_ASPECT_RATIO") || "1:1";
/** Settings the server refuses to guess around: image editing stays off until they are corrected. */
const problems: string[] = [];
if (!IMAGE_MODELS[askedModel]) problems.push(`GEMINI_IMAGE_MODEL is "${askedModel}", which this app is not set up for. Use ${Object.keys(IMAGE_MODELS).join(" or ")} in server/.env. No other model is substituted.`);
if (!(IMAGE_SIZES as readonly string[]).includes(askedSize)) problems.push(`GEMINI_IMAGE_SIZE is "${askedSize}". Use 1K, 2K or 4K.`);
if (!(ASPECT_RATIOS as readonly string[]).includes(askedAspect)) problems.push(`GEMINI_IMAGE_ASPECT_RATIO is "${askedAspect}". Use one of ${ASPECT_RATIOS.join(", ")}.`);

/** API port of Image Generator (the page's dev server proxies /api and /files to it). */
export const imagesPort = intEnv("PORT", 4420, 1, 65535);

export const gemini = {
  apiKey: env("GEMINI_API_KEY"),
  /** Exactly what server/.env asks for (default Nano Banana 2.1). Never replaced by another model. */
  model: askedModel,
  /** 1K | 2K | 4K (default 2K). */
  imageSize: askedSize,
  aspectRatio: askedAspect,
  /** Wrong model / size / aspect ratio in server/.env: shown to the user, never silently replaced. */
  problems,
  /** Images one "Generate" click may request. */
  maxOutputs: intEnv("GEMINI_IMAGE_MAX_OUTPUTS_PER_BATCH", 3, 1, 4),
  maxImages: 4,
  timeoutMs: intEnv("GEMINI_TIMEOUT_MS", 240_000, 10_000, 600_000),
  /** Requests sent at the same time (default 1: one view after another). */
  concurrency: intEnv("GEMINI_IMAGE_CONCURRENCY", 1, 1, 4),
  dailyLimit: intEnv("GEMINI_DAILY_IMAGE_LIMIT", 60, 0, 10_000),
  /** Your own price per image, if you want it to replace Google's list price in the estimate. */
  /** Rupees per US dollar, only for showing the spend in ₹ (set USD_INR_RATE to today's rate). */
  usdToInr: /^\d+(\.\d+)?$/.test(env("USD_INR_RATE")) && Number(env("USD_INR_RATE")) > 0 ? Number(env("USD_INR_RATE")) : 88,
  pricePerImageUsd: /^\d+(\.\d+)?$/.test(env("GEMINI_PRICE_PER_IMAGE_USD")) ? Number(env("GEMINI_PRICE_PER_IMAGE_USD")) : null,
};

/** Printed when the images app starts. */
export function warnImagesConfig(): void {
  if (!gemini.apiKey) console.warn("GEMINI_API_KEY is not set in server/.env: studio images stay disabled until it is.");
  for (const p of problems) console.warn(`[gemini] ${p}`);
}
