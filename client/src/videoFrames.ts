// Frame extraction from a jewelry video, entirely in the browser: the video is decoded by the browser and drawn
// to a canvas, so frames are the video's own pixels (not screenshots of the page) and the video never leaves
// this device. Candidates are ranked with simple local measures (sharpness, exposure, visual difference). Those
// measures only suggest useful frames: they do not recognise jewelry parts and do not know camera angles.
export const VIDEO_ACCEPT = ["video/mp4", "video/webm"];
export const isVideo = (f: File) => VIDEO_ACCEPT.includes(f.type) || /\.(mp4|webm|m4v)$/i.test(f.name);

export interface Candidate {
  /** Seconds into the video. A time is not an angle: equal time steps are not equal rotation steps. */
  time: number;
  /** Small JPEG preview (data URL) for the contact sheet. */
  thumb: string;
  /** Edge strength: low for motion blur or missed focus. Only comparable within one video. */
  sharp: number;
  /** Mean brightness 0–255 and the share of pixels that are fully black or fully white. */
  luma: number;
  clipped: number;
  /** Tiny grey fingerprint, used to avoid suggesting near-identical frames. */
  sig: Float32Array;
  /** Share of the picture's border that is not background: high when the subject runs off the edge (a close-up). */
  touch: number;
}
export interface Scan { duration: number; width: number; height: number; candidates: Candidate[]; topSharp: number }
export interface Captured { blob: Blob; width: number; height: number; sharp: number; touch: number }

/** Above this, something other than background reaches the picture's edge. */
export const CUT_OFF = 0.06;

const SIG = 24;
export const codecError = (name: string) => new Error(`This browser cannot decode “${name}”. Use an MP4 (H.264) or WebM file; phone videos saved as HEVC/H.265 or MOV usually need converting first.`);
const cancelled = () => new DOMException("Cancelled", "AbortError");

/** Opens a video for decoding. Call release() when done so its memory is freed. */
export async function openVideo(file: File, signal?: AbortSignal): Promise<{ video: HTMLVideoElement; release: () => void }> {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = url;
  const release = () => { video.removeAttribute("src"); video.load(); URL.revokeObjectURL(url); };
  try {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(codecError(file.name)), 20000);
      video.onloadeddata = () => { clearTimeout(t); resolve(); };
      video.onerror = () => { clearTimeout(t); reject(codecError(file.name)); };
      signal?.addEventListener("abort", () => { clearTimeout(t); reject(cancelled()); }, { once: true });
    });
    if (!Number.isFinite(video.duration) || video.duration <= 0 || !video.videoWidth || !video.videoHeight) throw codecError(file.name);
    return { video, release };
  } catch (e) {
    release();
    throw e;
  }
}

/** Seeks, then waits until the frame at that time is actually presented (a seek alone can still show the old one). */
export function seekTo(video: HTMLVideoElement, time: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled());
    if (!Number.isFinite(video.duration) || !Number.isFinite(time)) return reject(new Error("The video is not ready yet. Wait a moment and try again."));
    const target = Math.min(Math.max(0, time), Math.max(0, video.duration - 0.04));
    const t = setTimeout(() => reject(new Error("The video stopped responding while seeking.")), 10000);
    const presented = () => {
      const done = () => { clearTimeout(t); resolve(); };
      const v = video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };
      let fired = false;
      const once = () => { if (!fired) { fired = true; done(); } };
      const hasCallback = typeof v.requestVideoFrameCallback === "function";
      if (hasCallback) v.requestVideoFrameCallback!(once);
      // Fallback (and safety net when no new frame callback arrives for a paused video).
      requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(once, hasCallback ? 120 : 0)));
    };
    if (Math.abs(video.currentTime - target) < 0.001 && video.readyState >= 2) return presented();
    video.addEventListener("seeked", presented, { once: true });
    video.currentTime = target;
  });
}

function measure(video: HTMLVideoElement, small: HTMLCanvasElement, tiny: HTMLCanvasElement) {
  const sctx = small.getContext("2d", { willReadFrequently: true })!;
  sctx.drawImage(video, 0, 0, small.width, small.height);
  const { data, width, height } = sctx.getImageData(0, 0, small.width, small.height);
  let edges = 0, sum = 0, clip = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const l = (data[i] + data[i + 1] + data[i + 2]) / 3;
      sum += l;
      if (l < 4 || l > 251) clip++;
      if (x < width - 1) edges += Math.abs(data[i] + data[i + 1] + data[i + 2] - data[i + 4] - data[i + 5] - data[i + 6]);
    }
  }
  const tctx = tiny.getContext("2d", { willReadFrequently: true })!;
  tctx.drawImage(video, 0, 0, SIG, SIG);
  const t = tctx.getImageData(0, 0, SIG, SIG).data;
  const sig = new Float32Array(SIG * SIG);
  for (let i = 0; i < sig.length; i++) sig[i] = (t[i * 4] + t[i * 4 + 1] + t[i * 4 + 2]) / 3;
  // Border check: the commonest brightness along the border is taken as the background; border pixels far from it
  // mean the subject (or a strong reflection) reaches the edge of the picture.
  const bins = new Array<number>(16).fill(0);
  const border: number[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x > 1 && y > 1 && x < width - 2 && y < height - 2) continue;
      const i = (y * width + x) * 4;
      const l = (data[i] + data[i + 1] + data[i + 2]) / 3;
      border.push(l);
      bins[Math.min(15, l >> 4)]++;
    }
  }
  const bg = bins.indexOf(Math.max(...bins)) * 16 + 8;
  const touch = border.filter((l) => Math.abs(l - bg) > 40).length / border.length;
  return { sharp: edges / (width * height), luma: sum / (width * height), clipped: clip / (width * height), sig, touch };
}

function workCanvases(video: HTMLVideoElement) {
  const small = document.createElement("canvas");
  small.width = 192;
  small.height = Math.max(8, Math.round((192 * video.videoHeight) / video.videoWidth));
  const tiny = document.createElement("canvas");
  tiny.width = SIG;
  tiny.height = SIG;
  return { small, tiny };
}

/** Looks at a bounded number of moments across the video. Only small previews and numbers are kept in memory. */
export async function scanVideo(file: File, o: { count?: number; signal?: AbortSignal; onProgress?: (done: number, total: number, found: Candidate) => void } = {}): Promise<Scan> {
  const { video, release } = await openVideo(file, o.signal);
  try {
    const duration = video.duration;
    const n = Math.max(1, Math.min(o.count ?? 24, Math.floor(duration / 0.1) || 1));
    const { small, tiny } = workCanvases(video);
    const thumb = document.createElement("canvas");
    thumb.width = 200;
    thumb.height = Math.max(8, Math.round((200 * video.videoHeight) / video.videoWidth));
    const candidates: Candidate[] = [];
    for (let k = 0; k < n; k++) {
      const time = Math.round(duration * (0.02 + (0.96 * (k + 0.5)) / n) * 100) / 100;
      await seekTo(video, time, o.signal);
      thumb.getContext("2d")!.drawImage(video, 0, 0, thumb.width, thumb.height);
      candidates.push({ time, thumb: thumb.toDataURL("image/jpeg", 0.7), ...measure(video, small, tiny) });
      o.onProgress?.(k + 1, n, candidates[k]);
    }
    return { duration, width: video.videoWidth, height: video.videoHeight, candidates, topSharp: Math.max(...candidates.map((c) => c.sharp)) || 1 };
  } finally {
    release();
  }
}

const differ = (a: Float32Array, b: Float32Array) => { let d = 0; for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]); return d / a.length; };

/** Sharpness is only comparable between frames of the same kind: a close-up always has stronger edges than a
 *  frame showing the whole piece. This is the sharpest candidate of the same kind (whole / cut off). */
const sharpestLike = (scan: Scan, touch: number) => {
  const same = scan.candidates.filter((c) => (c.touch > CUT_OFF) === (touch > CUT_OFF));
  return Math.max(...(same.length ? same : scan.candidates).map((c) => c.sharp)) || 1;
};
export const looksBlurred = (scan: Scan, f: { sharp: number; touch: number }) => f.sharp < sharpestLike(scan, f.touch) * 0.6;

/** Up to n suggestions. Frames where the subject stays inside the picture are preferred over close-ups that run
 *  off the edge; among those, sharp frames that look different from each other are picked.
 *  "Different-looking" is not "a different side of the piece": the user confirms what each frame shows. */
export function suggest(scan: Scan, n = 3): Candidate[] {
  const whole = scan.candidates.filter((c) => c.touch <= CUT_OFF);
  const group = whole.length >= n ? whole : scan.candidates;
  const top = Math.max(...group.map((c) => c.sharp)) || 1;
  const usable = group.filter((c) => c.sharp >= top * 0.55);
  const pool = usable.length >= n ? usable : group;
  if (!pool.length) return [];
  const quality = (c: Candidate) => (0.5 + 0.5 * Math.min(1, c.sharp / top)) * (c.clipped > 0.97 ? 0.3 : 1) * (c.touch > CUT_OFF ? 0.3 : 1);
  const picked = [pool.reduce((a, b) => (quality(b) * b.sharp > quality(a) * a.sharp ? b : a))];
  while (picked.length < Math.min(n, pool.length)) {
    let best: Candidate | null = null, bestScore = -1;
    for (const c of pool) {
      if (picked.includes(c)) continue;
      const score = Math.min(...picked.map((p) => differ(p.sig, c.sig))) * quality(c);
      if (score > bestScore) { bestScore = score; best = c; }
    }
    if (!best) break;
    picked.push(best);
  }
  return picked.sort((a, b) => a.time - b.time);
}

/** The frame the video element is showing now, at the video's decoded size (videoWidth × videoHeight), as a
 *  lossless PNG. The browser has already applied the video's rotation, so nothing is stretched. */
export async function captureFrame(video: HTMLVideoElement): Promise<Captured> {
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext("2d")!.drawImage(video, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
  const { small, tiny } = workCanvases(video);
  const { sharp, touch } = measure(video, small, tiny);
  canvas.width = canvas.height = 0; // free the pixel buffer now
  if (!blob) throw new Error("The frame could not be saved. The video may be too large for this browser's memory.");
  return { blob, width: video.videoWidth, height: video.videoHeight, sharp, touch };
}

/** Full-size frames at the given times, one after another. */
export async function captureTimes(file: File, times: number[], signal?: AbortSignal): Promise<(Captured & { time: number })[]> {
  const { video, release } = await openVideo(file, signal);
  try {
    const out: (Captured & { time: number })[] = [];
    for (const time of times) {
      await seekTo(video, time, signal);
      out.push({ ...(await captureFrame(video)), time });
    }
    return out;
  } finally {
    release();
  }
}
