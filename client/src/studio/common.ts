import { ApiError } from "../api.ts";
import { VIDEO_ACCEPT } from "../videoFrames.ts";
import type { Category } from "./types.ts";

export const CATEGORY: [Category, string][] = [["ring", "Ring"], ["earrings", "Earrings"], ["pendant", "Pendant"], ["necklace", "Necklace"], ["bracelet", "Bracelet"], ["other", "Other"]];
export const PHOTO_ACCEPT = ["image/jpeg", "image/png", "image/webp"];
export const VIDEO_PICKER = [...VIDEO_ACCEPT, ".mp4", ".webm"].join(",");
export const MAX_BYTES = 40 * 1024 * 1024;
// crypto.randomUUID needs HTTPS or localhost; the app is also opened over plain http on the local network.
export const newKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

export async function sendFiles<T>(url: string, picks: { blob: Blob; name: string; label: string; time: number | null }[], fields: Record<string, string> = {}): Promise<T> {
  const form = new FormData();
  for (const p of picks) form.append("images", p.blob, p.name);
  form.append("meta", JSON.stringify(picks.map((p) => ({ label: p.label, ...(p.time !== null ? { time: p.time } : {}) }))));
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  let res: Response;
  try { res = await fetch(url, { method: "POST", body: form }); } catch { throw new ApiError("Can't reach the server. Check that it is running, then try again.", 0); }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(data?.error ?? `Upload failed (${res.status}).`, res.status);
  return data as T;
}
