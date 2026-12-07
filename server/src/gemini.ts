// Gemini image generation over REST (generateContent). The key stays on the server; provider messages are
// redacted before they are logged or stored.
export interface RefImage { mime: string; data: Buffer; label: string }

export type GeminiOutcome =
  | { kind: "image"; data: Buffer; mime: string; usage: unknown; note: string | null; images: number; responseId?: string | null; modelVersion?: string | null }
  | { kind: "rejected"; message: string; note: string | null; usage: unknown }
  | { kind: "no-image"; message: string; note: string | null; usage: unknown }
  | { kind: "failed"; message: string }
  /** The request may have reached Google (timeout, dropped connection): it may have been processed and charged. */
  | { kind: "unknown"; message: string };

export interface GeminiCall {
  apiKey: string;
  model: string;
  prompt: string;
  /** Sent as generateContent's systemInstruction. */
  system?: string;
  refs: RefImage[];
  imageSize: string;
  /** "1:1" by default; null keeps the input photo's shape (cleanup). */
  aspectRatio?: string | null;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";

export const redact = (t: string) => t.replace(/AIza[\w-]{20,}/g, "[key]").replace(/key=[\w-]+/gi, "key=[key]").slice(0, 400);

/** generateContent request. Deliberately absent: `tools` (no Google Search grounding: the supplied product is the only
 *  source) and `thinkingConfig` (Google documents no thinking level for gemini-3-pro-image; it always thinks). */
export function buildBody(prompt: string, refs: RefImage[], imageSize: string, aspectRatio: string | null = "1:1", system?: string, textOnly = false) {
  const parts: unknown[] = [];
  for (const r of refs) {
    parts.push({ text: r.label });
    parts.push({ inlineData: { mimeType: r.mime, data: r.data.toString("base64") } });
  }
  parts.push({ text: prompt });
  return {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents: [{ role: "user", parts }],
    // Text answers (analysis, inspection): text output only and no imageConfig. Google lists the model's outputs as
    // "Image and Text"; it does not document a text-only modality for it explicitly (checked 2026-12-04).
    generationConfig: textOnly ? { responseModalities: ["TEXT"] } : {
      responseModalities: ["TEXT", "IMAGE"],
      imageConfig: { ...(aspectRatio ? { aspectRatio } : {}), ...(imageSize ? { imageSize } : {}) },
    },
  };
}

const SAFETY = /SAFETY|PROHIBITED|BLOCKLIST|SPII|RECITATION|IMAGE_OTHER/i;

/** Reads a generateContent JSON response. HTTP 200 does not mean an image was made. */
export function parseResponse(json: any): Exclude<GeminiOutcome, { kind: "failed" } | { kind: "unknown" }> {
  const usage = json?.usageMetadata ?? null;
  const block = json?.promptFeedback?.blockReason;
  if (block) return { kind: "rejected", message: `Gemini declined the request (${String(block)}).`, note: null, usage };
  const cand = Array.isArray(json?.candidates) ? json.candidates[0] : undefined;
  const parts: any[] = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
  const finals = parts.filter((p) => !p?.thought); // Gemini 3 may return interim "thought" images: skip them
  const images = finals.filter((p) => typeof p?.inlineData?.data === "string" && /^image\//.test(p.inlineData.mimeType ?? ""));
  const text = finals.map((p) => (typeof p?.text === "string" ? p.text : "")).join(" ").replace(/\s+/g, " ").trim();
  const note = text ? redact(text).slice(0, 300) : null;
  if (images.length) {
    return { kind: "image", data: Buffer.from(images[0].inlineData.data, "base64"), mime: images[0].inlineData.mimeType, usage, note, images: images.length,
      responseId: typeof json?.responseId === "string" ? json.responseId : null, modelVersion: typeof json?.modelVersion === "string" ? json.modelVersion : null };
  }
  const reason = String(cand?.finishReason ?? "");
  if (SAFETY.test(reason)) return { kind: "rejected", message: `Gemini declined to make this image (${reason}).`, note, usage };
  const why = reason && reason !== "STOP" ? ` (${reason})` : "";
  return { kind: "no-image", message: text ? `Gemini returned text only, no image${why}. Nothing was saved as an edit.` : `Gemini answered without an image${why}. Nothing was saved as an edit.`, note, usage };
}

function httpMessage(status: number, body: any): string {
  const s = String(body?.error?.status ?? "");
  const m = String(body?.error?.message ?? "");
  if (status === 401 || status === 403 || /API key|PERMISSION_DENIED|UNAUTHENTICATED/i.test(s + m)) return "Gemini refused the API key. Check GEMINI_API_KEY in server/.env.";
  if (/billing|FAILED_PRECONDITION/i.test(s + m)) return "Gemini needs billing enabled for this key/model (Google AI Studio → billing).";
  if (status === 404 || /not found|not supported/i.test(m)) return "The configured GEMINI_IMAGE_MODEL is unknown or cannot make images.";
  if (status === 429) return /quota/i.test(m) ? "Gemini quota is used up for now. Try later or raise the quota." : "Gemini rate limit reached. Wait a minute, then retry this view.";
  if (status === 400) return /system.?instruction/i.test(m) ? "Gemini rejected the system instruction for this model. Nothing was generated." : /image.?size|aspect/i.test(m) ? "Gemini rejected the requested image size or aspect ratio for this model. Check GEMINI_IMAGE_SIZE and GEMINI_IMAGE_ASPECT_RATIO." : "Gemini rejected the request as invalid.";
  if (status >= 500) return "Gemini had a server error. Retry this view later.";
  return `Gemini request failed (HTTP ${status}).`;
}

export async function generateImage(c: GeminiCall): Promise<GeminiOutcome> {
  const doFetch = c.fetchImpl ?? fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), c.timeoutMs);
  let res: Response;
  try {
    res = await doFetch(`${ENDPOINT}/${encodeURIComponent(c.model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": c.apiKey },
      body: JSON.stringify(buildBody(c.prompt, c.refs, c.imageSize, c.aspectRatio === undefined ? "1:1" : c.aspectRatio, c.system)),
      signal: ctrl.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    const timedOut = ctrl.signal.aborted;
    console.warn(`[gemini] ${timedOut ? "timed out" : "connection error"}: ${redact((e as Error).message)}`);
    // DNS / refused connections never reached Google; anything else might have.
    if (!timedOut && /ENOTFOUND|ECONNREFUSED|EAI_AGAIN/.test(String((e as any)?.cause?.code ?? (e as Error).message))) {
      return { kind: "failed", message: "Can't reach Gemini from the server (network). Nothing was sent." };
    }
    return { kind: "unknown", message: timedOut
      ? "No answer from Gemini in time. Google may still have made (and charged) this image; it was not retried."
      : "The connection to Gemini dropped. Google may have made (and charged) this image; it was not retried." };
  }
  let text = "";
  try {
    text = await res.text();
  } catch {
    clearTimeout(timer);
    return { kind: "unknown", message: "The answer from Gemini was cut off. Google may have charged this image; it was not retried." };
  }
  clearTimeout(timer);
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok) {
    console.warn(`[gemini] HTTP ${res.status}: ${redact(String(json?.error?.message ?? text))}`);
    return { kind: "failed", message: httpMessage(res.status, json) };
  }
  if (!json) return { kind: "no-image", message: "Gemini sent an unreadable answer.", note: null, usage: null };
  return parseResponse(json);
}

export type TextOutcome =
  | { kind: "text"; text: string; usage: unknown; responseId: string | null; modelVersion: string | null; images: number }
  | { kind: "rejected"; message: string; usage: unknown }
  | { kind: "no-text"; message: string; usage: unknown }
  | { kind: "failed"; message: string }
  | { kind: "unknown"; message: string };

/** Reads a text answer. Interim "thought" parts are skipped; an image part is ignored but counted. */
export function parseTextResponse(json: any): Exclude<TextOutcome, { kind: "failed" } | { kind: "unknown" }> {
  const usage = json?.usageMetadata ?? null;
  const block = json?.promptFeedback?.blockReason;
  if (block) return { kind: "rejected", message: `Gemini declined the request (${String(block)}).`, usage };
  const cand = Array.isArray(json?.candidates) ? json.candidates[0] : undefined;
  const parts: any[] = (Array.isArray(cand?.content?.parts) ? cand.content.parts : []).filter((p: any) => !p?.thought);
  const text = parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join("\n").trim();
  const images = parts.filter((p) => typeof p?.inlineData?.data === "string").length;
  if (text) return { kind: "text", text: text.slice(0, 40_000), usage, images, responseId: typeof json?.responseId === "string" ? json.responseId : null, modelVersion: typeof json?.modelVersion === "string" ? json.modelVersion : null };
  const reason = String(cand?.finishReason ?? "");
  if (SAFETY.test(reason)) return { kind: "rejected", message: `Gemini declined to answer (${reason}).`, usage };
  return { kind: "no-text", message: `Gemini answered without text${reason && reason !== "STOP" ? ` (${reason})` : ""}.`, usage };
}

export interface TextCall { apiKey: string; model: string; system: string; prompt: string; refs: RefImage[]; timeoutMs: number; fetchImpl?: typeof fetch }

/** One text request (Stage A analysis or Stage C inspection) to the same configured model. No retry. */
export async function generateText(c: TextCall): Promise<TextOutcome> {
  const doFetch = c.fetchImpl ?? fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), c.timeoutMs);
  let res: Response;
  try {
    res = await doFetch(`${ENDPOINT}/${encodeURIComponent(c.model)}:generateContent`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": c.apiKey },
      body: JSON.stringify(buildBody(c.prompt, c.refs, "", null, c.system, true)), signal: ctrl.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    const timedOut = ctrl.signal.aborted;
    console.warn(`[gemini] text ${timedOut ? "timed out" : "connection error"}: ${redact((e as Error).message)}`);
    if (!timedOut && /ENOTFOUND|ECONNREFUSED|EAI_AGAIN/.test(String((e as any)?.cause?.code ?? (e as Error).message))) return { kind: "failed", message: "Can't reach Gemini from the server (network). Nothing was sent." };
    return { kind: "unknown", message: timedOut ? "No answer from Gemini in time. Google may still have processed (and charged) this request; it was not retried." : "The connection to Gemini dropped. Google may have processed (and charged) this request; it was not retried." };
  }
  let text = "";
  try { text = await res.text(); } catch { clearTimeout(timer); return { kind: "unknown", message: "The answer from Gemini was cut off. Google may have charged this request; it was not retried." }; }
  clearTimeout(timer);
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok) {
    console.warn(`[gemini] text HTTP ${res.status}: ${redact(String(json?.error?.message ?? text))}`);
    const m = String(json?.error?.message ?? "");
    if (res.status === 400 && /modalit/i.test(m)) return { kind: "failed", message: "Gemini refused a text-only answer from this model (response modalities). Nothing was analysed." };
    return { kind: "failed", message: httpMessage(res.status, json) };
  }
  if (!json) return { kind: "no-text", message: "Gemini sent an unreadable answer.", usage: null };
  return parseTextResponse(json);
}
