export type Status = "submitting" | "queued" | "generating" | "saving" | "ready" | "failed" | "unknown";
export type Detail = "standard" | "high";

export interface Conversion {
  id: string;
  name: string;
  createdAt: number;
  finishedAt: number | null;
  status: Status;
  progress: number;
  queuePosition: number | null;
  imageCount: number;
  options: { detail: Detail };
  credits: number | null;
  error: string | null;
  inputs: string[];
  thumbnail: string | null;
  downloads: Partial<Record<"glb" | "3dm", string>>;
  /** True while the .3dm file is still being made on the server. */
  filesPending: boolean;
  /** Set when the model was generated from a guided product. */
  productId?: string | null;
}

export interface AppConfig {
  ready: boolean;
  highDetail: boolean;
  remainingToday: number;
  dailyLimit: number;
  credits: Record<Detail, number>;
}

export const isActive = (s: Status) => s === "submitting" || s === "queued" || s === "generating" || s === "saving";

export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      credentials: "same-origin",
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError("Can't reach the server. Check that it is running, then try again.", 0);
  }
  const data = await res.json().catch(() => null);
  // The session ended while a page was open: reload, which shows the sign-in form.
  if (res.status === 401 && !url.startsWith("/api/admin/")) window.location.reload();
  if (!res.ok) throw new ApiError(data?.error ?? `Request failed (${res.status}).`, res.status);
  return data as T;
}

export const api = {
  get: <T>(url: string) => request<T>("GET", url),
  send: <T>(method: "POST" | "PUT" | "PATCH" | "DELETE", url: string, body?: unknown) => request<T>(method, url, body),
};

/** Uploads the photos with progress (XMLHttpRequest, because fetch has no upload progress). */
export function uploadConversion(files: File[], detail: Detail, onProgress: (fraction: number) => void): Promise<Conversion> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    for (const f of files) form.append("images", f);
    form.append("detail", detail);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/conversions");
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onerror = () => reject(new ApiError("Can't reach the server. Check that it is running, then try again.", 0));
    xhr.onload = () => {
      let data: unknown = null;
      try { data = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      const d = data as (Conversion & { error?: string }) | null;
      // 502 still returns the conversion record (with its error) so it shows in the stage.
      if (xhr.status === 201 || (xhr.status === 502 && d?.id)) resolve(d as Conversion);
      else reject(new ApiError(d?.error ?? `Upload failed (${xhr.status}).`, xhr.status));
    };
    xhr.send(form);
  });
}

export function timeAgo(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

export const STATUS_LABEL: Record<Status, string> = {
  submitting: "Uploading", queued: "In queue", generating: "Building", saving: "Saving", ready: "Ready", failed: "Failed", unknown: "Check status",
};
