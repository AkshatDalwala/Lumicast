// Studio images: Upload → Select views → White-background images → Review / download → Optional 3D model.
// Frames come from the real video or photos; Gemini only replaces the background of each approved original.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, ApiError, type AppConfig, type Conversion } from "../api.ts";
import { SiteHeader } from "../components/SiteHeader.tsx";
import { captureFrame, captureTimes, CUT_OFF, isVideo, looksBlurred, scanVideo, seekTo, suggest, VIDEO_ACCEPT, type Scan } from "../videoFrames.ts";

type Category = "ring" | "earrings" | "pendant" | "necklace" | "bracelet" | "other";
type Review = "needs_review" | "approved" | "rejected";

interface StudioConfig {
  ready: boolean; reason: string | null; provider: string; model: string; imageSize: string; aspectRatio: string; maxOutputs: number; maxSources: number;
  pricePerImageUsd: number | null; priceIsListPrice: boolean; remainingToday: number; dailyLimit: number;
}
interface Img {
  id: string; view: string; viewLabel: string; attempt: number; status: "waiting" | "generating" | "saving" | "ready" | "failed" | "rejected" | "unknown";
  stage: string; error: string | null; note: string | null; review: Review; sourceId: string | null; url: string | null; width: number | null; height: number | null;
  requested: { size: string; aspect: string } | null; sizeMismatch: string | null; background: { white: boolean; mean: number } | null; model: string;
}
interface BatchView { view: string; viewLabel: string; sourceId: string | null; current: Img; earlier: Img[] }
interface Batch { id: string; createdAt: number; status: string; model: string; settings: { mode?: string; size?: string; aspect?: string }; views: BatchView[] }
interface Source { id: string; url: string; width: number | null; height: number | null; origin: string; videoTime: number | null; label: string | null }
interface Project { facts?: string; id: string; name: string; category: Category; conversionId: string | null; sources: Source[]; active: boolean; batches: Batch[] }

/** A frame or photo chosen locally, before anything is uploaded. */
interface Pick { key: string; label: string; blob: Blob; url: string; width: number; height: number; time: number | null; blurry: boolean; cut: boolean }

const CATEGORY: [Category, string][] = [["ring", "Ring"], ["earrings", "Earrings"], ["pendant", "Pendant"], ["necklace", "Necklace"], ["bracelet", "Bracelet"], ["other", "Other"]];
const ROLES = ["Front / hero view", "Side / three-quarter view", "Rear / underside view"];
const ROLE_HINT = ["Main stones and face", "Setting depth, prongs, posts or shank", "Backing, gallery, clasp or other construction"];
const COVERAGE: Record<Category, string[]> = {
  earrings: ["Stone face", "Prongs", "Basket / gallery", "Post", "Backing or fastening"],
  ring: ["Stone face", "Prongs or bezel", "Gallery", "Shoulders", "Shank", "Underside"],
  bracelet: ["Stone arrangement", "Links", "Inner surface", "Clasp", "Safety catch"],
  necklace: ["Face", "Setting", "Bail", "Chain", "Reverse", "Clasp and connectors"],
  pendant: ["Face", "Setting", "Bail", "Chain", "Reverse", "Clasp and connectors"],
  other: [],
};
const REVIEW_CHECKS = ["Product shape and number of pieces match.", "Stones, prongs and settings match.", "Posts, backing, clasp or chain remain intact where visible.", "No reflected duplicate remains.", "No product part was erased or invented."];
const PHOTO_ACCEPT = ["image/jpeg", "image/png", "image/webp"];
const PICKER = [...PHOTO_ACCEPT, ...VIDEO_ACCEPT, ".mp4", ".webm"].join(",");
const BATCH_STATUS: Record<string, string> = { running: "In progress", completed: "Completed", partial: "Partially completed", failed: "Failed", unknown: "Outcome unknown" };
const REVIEW_LABEL: Record<Review, string> = { needs_review: "Needs review", approved: "Approved", rejected: "Rejected" };

const msg = (e: unknown, fallback: string) => (e instanceof ApiError || e instanceof Error ? e.message : fallback);
// crypto.randomUUID needs HTTPS or localhost; the app is also opened over plain http on the local network.
const newKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
const clock = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
const money = (n: number) => `$${n.toFixed(n < 1 ? 3 : 2).replace(/0$/, "")}`;

async function sendFiles<T>(url: string, picks: { blob: Blob; name: string; label: string; time: number | null }[], fields: Record<string, string> = {}): Promise<T> {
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

export function StudioImages() {
  const [cfg, setCfg] = useState<StudioConfig | null>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [files, setFiles] = useState<File[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const loadConfig = useCallback(() => api.get<StudioConfig>("/api/studio/config").then(setCfg).catch(() => setCfg(null)), []);
  const open = useCallback((p: Project | null) => {
    setProject(p);
    setFiles(null);
    const url = new URL(location.href);
    url.searchParams.delete("from");
    url.searchParams.delete("auto");
    if (p) url.searchParams.set("project", p.id); else url.searchParams.delete("project");
    history.replaceState(null, "", url);
  }, []);

  useEffect(() => {
    void loadConfig();
    const q = new URLSearchParams(location.search);
    const from = q.get("from"), id = q.get("project");
    const done = () => setLoading(false);
    if (from) api.send<Project>("POST", `/api/studio/projects/from-conversion/${from}`).then(open).catch((e) => setError(msg(e, "Could not use that model's photos."))).finally(done);
    else if (id) api.get<Project>(`/api/studio/projects/${id}`).then(setProject).catch((e) => setError(msg(e, "Could not open that project."))).finally(done);
    else done();
  }, [loadConfig, open]);

  // Follow the project while images are being made.
  const activeId = project?.active ? project.id : null;
  useEffect(() => {
    if (!activeId) return;
    const t = setInterval(() => {
      api.get<Project>(`/api/studio/projects/${activeId}`).then((p) => { setProject((cur) => (cur?.id === p.id ? p : cur)); if (!p.active) void loadConfig(); }).catch(() => {});
    }, 2000);
    return () => clearInterval(t);
  }, [activeId, loadConfig]);

  const step = project ? (project.batches.length ? 3 : 2) : files ? 1 : 0;
  return (
    <div className="page si-page">
      <SiteHeader active="images">
        {(project || files) && <button type="button" className="btn ghost xs" onClick={() => { setError(null); open(null); }}>New images</button>}
      </SiteHeader>
      <main className="si-main">
        <ol className="si-steps" aria-label="Steps">
          {["Upload", "Select views", "White-background images", "Review and download", "Optional 3D model"].map((s, i) => (
            <li key={s} className={i === step || (step === 3 && i === 4) ? "on" : i < step ? "done" : ""} aria-current={i === step ? "step" : undefined}>{s}</li>
          ))}
        </ol>
        {cfg && !cfg.ready && <p className="si-notice warn" role="status">{cfg.reason}</p>}
        {error && <p className="si-notice err" role="alert">{error}</p>}
        {loading ? <p className="si-muted">Loading…</p>
          : project ? <Workspace key={project.id} project={project} cfg={cfg} onProject={setProject} onError={setError} reloadConfig={loadConfig} />
          : files ? <Selector files={files} cfg={cfg} onCancel={() => setFiles(null)} onError={setError} onSaved={open} />
          : <Start onFiles={(f) => { setError(null); setFiles(f); }} onError={setError} />}
      </main>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------- 1. Upload

function Start({ onFiles, onError }: { onFiles: (f: File[]) => void; onError: (m: string | null) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false);
  const take = (list: FileList) => {
    const all = Array.from(list);
    const video = all.find(isVideo);
    const photos = all.filter((f) => PHOTO_ACCEPT.includes(f.type) && f.size <= 40 * 1024 * 1024);
    if (video) return onFiles([video]);
    if (photos.length) return onFiles(photos.slice(0, 8));
    onError("Use one MP4 or WebM video, or JPG, PNG or WebP photos. Other video types (for example MOV / HEVC from some phones) cannot be decoded by the browser.");
  };
  return (
    <>
      <div className="si-intro">
        <h1>Studio images</h1>
        <p>Add a video or photos of one piece of jewelry. You choose three views that show it from different sides, check the original frames, and only then are those originals edited onto a white background.</p>
      </div>
      <button
        type="button" className={`si-drop ${drag ? "drag" : ""}`} onClick={() => input.current?.click()}
        onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
        onDrop={(e) => { e.preventDefault(); setDrag(false); if (e.dataTransfer.files.length) take(e.dataTransfer.files); }}
      >
        <b>Add a jewelry video or photos</b>
        <span>Drop one MP4 or WebM video, or up to 8 photos, or click to choose. A video stays on this device: only the frames you approve are uploaded.</span>
      </button>
      <input ref={input} type="file" accept={PICKER} multiple hidden onChange={(e) => { if (e.target.files?.length) take(e.target.files); e.target.value = ""; }} />
      <p className="si-muted">Images you made earlier are in the Gallery under <a href="/gallery?tab=images">Images</a>.</p>
    </>
  );
}

// ---------------------------------------------------------------------------------------- 2. Select views

function Selector({ files, cfg, onCancel, onError, onSaved }: { files: File[]; cfg: StudioConfig | null; onCancel: () => void; onError: (m: string | null) => void; onSaved: (p: Project) => void }) {
  const video = isVideo(files[0]) ? files[0] : null;
  const [picks, setPicks] = useState<(Pick | null)[]>([null, null, null]);
  const [labels, setLabels] = useState<string[]>(ROLES);
  const [active, setActive] = useState(0);
  const [scan, setScan] = useState<Scan | null>(null);
  const [progress, setProgress] = useState<string | null>(video ? "Opening the video…" : null);
  const [category, setCategory] = useState<Category>("other");
  const [saving, setSaving] = useState(false);
  const player = useRef<HTMLVideoElement>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!video) return;
    const u = URL.createObjectURL(video);
    setVideoUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [video]);
  const picksRef = useRef(picks);
  picksRef.current = picks;

  const put = (i: number, p: Pick) => setPicks((cur) => { const next = [...cur]; if (next[i]) URL.revokeObjectURL(next[i]!.url); next[i] = p; return next; });

  // Video: scan a bounded number of moments, suggest three, capture them at full size. Photos: use them as they are.
  useEffect(() => {
    const ctrl = new AbortController();
    (async () => {
      if (!video) {
        const made = await Promise.all(files.map(async (f, i): Promise<Pick> => {
          const bmp = await createImageBitmap(f);
          const p = { key: newKey(), label: "", blob: f, url: URL.createObjectURL(f), width: bmp.width, height: bmp.height, time: null, blurry: false, cut: false };
          bmp.close();
          return { ...p, label: ROLES[i] ?? `Extra view ${i - 2}` };
        }));
        setPicks(made.length >= 3 ? made : [...made, ...Array(3 - made.length).fill(null)]);
        setLabels((cur) => made.map((m, i) => cur[i] ?? m.label));
        return;
      }
      const s = await scanVideo(video, { count: 24, signal: ctrl.signal, onProgress: (d, t) => setProgress(`Looking through the video: ${d} of ${t} moments…`) });
      setScan(s);
      setProgress("Saving the three suggested frames at full size…");
      const sug = suggest(s, 3);
      const shots = await captureTimes(video, sug.map((c) => c.time), ctrl.signal);
      shots.forEach((c, i) => put(i, { key: newKey(), label: ROLES[i], blob: c.blob, url: URL.createObjectURL(c.blob), width: c.width, height: c.height, time: c.time, blurry: looksBlurred(s, c), cut: c.touch > CUT_OFF }));
      setProgress(null);
    })().catch((e) => { if ((e as Error).name !== "AbortError") { onError(msg(e, "The file could not be read.")); setProgress(null); } });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Free everything held locally when leaving this step.
  useEffect(() => () => { picksRef.current.forEach((p) => p && URL.revokeObjectURL(p.url)); }, []);

  const captureNow = async (slot: number, time?: number) => {
    const v = player.current;
    if (!v) return;
    if (v.readyState < 1 || !Number.isFinite(v.duration)) return onError("The video player is still loading. Wait a moment, then try again.");
    onError(null);
    try {
      v.pause();
      if (time !== undefined) await seekTo(v, time);
      const c = await captureFrame(v);
      put(slot, { key: newKey(), label: labels[slot], blob: c.blob, url: URL.createObjectURL(c.blob), width: c.width, height: c.height, time: Math.round(v.currentTime * 100) / 100, blurry: !!scan && looksBlurred(scan, c), cut: c.touch > CUT_OFF });
    } catch (e) { onError(msg(e, "That frame could not be captured.")); }
  };

  const chosen = picks.map((p, i) => (p ? { ...p, label: labels[i] || `View ${i + 1}` } : null)).filter((p): p is Pick => !!p);
  const lowRes = scan ? Math.min(scan.width, scan.height) < 720 : chosen.some((p) => Math.min(p.width, p.height) < 720);
  const save = async () => {
    if (!chosen.length || saving) return;
    setSaving(true);
    onError(null);
    try {
      const name = files[0].name.replace(/\.[^.]+$/, "").slice(0, 80);
      onSaved(await sendFiles<Project>("/api/studio/projects", chosen.map((p, i) => ({ blob: p.blob, name: p.time !== null ? `video-frame-${String(i + 1).padStart(2, "0")}.png` : (p.blob as File).name ?? `photo-${i + 1}`, label: p.label, time: p.time })), { name, category }));
    } catch (e) { onError(msg(e, "The frames could not be saved.")); setSaving(false); }
  };

  return (
    <div className="si-choose">
      <section className="panel si-pick" aria-label="Choose the views">
        <h2 className="si-h2">Choose three views that show different sides</h2>
        <p className="si-muted">
          {video ? "Three frames are suggested because they are sharp, keep the subject inside the picture where possible, and look different from each other. That is a suggestion only: the app cannot recognise jewelry parts or camera angles, so check what each frame really shows and replace any of them." : "Name what each photo shows. Reorder by replacing a view if needed."}
        </p>
        {progress && <p className="si-video" role="status"><span className="si-spinner sm" aria-hidden="true" />{progress}</p>}
        {lowRes && <p className="si-notice warn">The source is low resolution{scan ? ` (${scan.width} × ${scan.height})` : ""}. A 2K or 4K output cannot bring back detail the source does not contain.</p>}

        <div className="si-slots">
          {picks.map((p, i) => (
            <div key={i} className={`si-slot ${active === i ? "on" : ""}`}>
              <button type="button" className="si-slot-img" onClick={() => setActive(i)} aria-pressed={active === i} title={video ? "Select this view, then capture a frame for it" : "Select this view"}>
                {p ? <img src={p.url} alt={labels[i]} /> : <span>{video ? "No frame yet" : "No photo"}</span>}
              </button>
              <input className="si-slot-label" value={labels[i] ?? ""} maxLength={40} aria-label={`Label of view ${i + 1}`} onChange={(e) => setLabels((cur) => { const n = [...cur]; n[i] = e.target.value; return n; })} />
              <small>{ROLE_HINT[i] ?? "Supplementary view"}</small>
              {p && <small>{p.time !== null ? `At ${clock(p.time)} · ` : ""}{p.width} × {p.height}{p.time !== null ? " · PNG" : ""}</small>}
              {p?.blurry && <small className="si-warn">This frame looks blurred compared with the sharpest moments.</small>}
              {p?.cut && <small>Close-up: the piece runs past the edge of this frame. It is saved and usable; just make sure another view shows the whole piece.</small>}
              {i >= 3 && <button type="button" className="si-linkbtn" onClick={() => { setPicks((c) => c.filter((_, k) => k !== i)); setLabels((c) => c.filter((_, k) => k !== i)); setActive(0); }}>Remove</button>}
            </div>
          ))}
          {picks.length < (cfg?.maxSources ?? 8) && video && (
            <button type="button" className="si-slot add" onClick={() => { setPicks((c) => [...c, null]); setLabels((c) => [...c, `Extra view ${c.length - 2}`]); setActive(picks.length); }}>+ Add a supplementary frame</button>
          )}
        </div>

        {video && videoUrl && (
          <>
            <div className="si-player">
              <video ref={player} src={videoUrl} controls muted playsInline preload="auto" />
              <div className="si-player-side">
                <b>Replace “{labels[active] || `View ${active + 1}`}”</b>
                <span className="si-muted">Scrub the video to the moment you want, pause, then capture. The frame is saved at the video's own size{scan ? ` (${scan.width} × ${scan.height})` : ""} as a lossless PNG.</span>
                <button type="button" className="btn primary" onClick={() => void captureNow(active)} disabled={!!progress}>Capture this frame</button>
              </div>
            </div>
            {scan && (
              <>
                <h3 className="si-h3">Moments from the video <small>(click one to use it for the selected view)</small></h3>
                <div className="si-sheet">
                  {scan.candidates.map((c) => (
                    <button key={c.time} type="button" onClick={() => void captureNow(active, c.time)} title={`Use the frame at ${clock(c.time)}`} className={looksBlurred(scan, c) ? "soft" : ""}>
                      <img src={c.thumb} alt="" /><span>{clock(c.time)}</span>
                    </button>
                  ))}
                </div>
                <p className="si-hint">Times are positions in the video, not camera angles. Faded moments look blurred.</p>
              </>
            )}
          </>
        )}
      </section>

      <aside className="panel si-side" aria-label="Coverage and next step">
        <label className="si-field"><span className="si-label">Jewelry type</span>
          <select className="si-select" value={category} onChange={(e) => setCategory(e.target.value as Category)}>{CATEGORY.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</select>
        </label>
        <Coverage category={category} />
        <p className="si-hint">Three frames may not show everything. Add supplementary frames here for your records; the default run edits three.</p>
        <div className="si-go">
          <button type="button" className="btn primary block lg" onClick={() => void save()} disabled={!chosen.length || saving || !!progress}>{saving ? "Saving…" : `Use ${chosen.length === 1 ? "this view" : `these ${chosen.length} views`}`}</button>
          <p className="si-hint">This only saves the chosen originals. Nothing is sent to Gemini and nothing is charged until you press Generate on the next step.</p>
          <button type="button" className="btn ghost block" onClick={onCancel} disabled={saving}>Start over</button>
        </div>
      </aside>
    </div>
  );
}

function Coverage({ category }: { category: Category }) {
  const [done, setDone] = useState<Record<string, boolean>>({});
  const [own, setOwn] = useState("");
  const items = COVERAGE[category];
  return (
    <div className="si-field">
      <span className="si-label">Check that your views show <small>(only the parts this piece has)</small></span>
      {items.length ? (
        <ul className="si-checklist">
          {items.map((t) => <li key={t}><label><input type="checkbox" checked={!!done[`${category}:${t}`]} onChange={(e) => setDone((d) => ({ ...d, [`${category}:${t}`]: e.target.checked }))} /> {t}</label></li>)}
        </ul>
      ) : (
        <textarea className="si-notes" rows={3} value={own} onChange={(e) => setOwn(e.target.value)} placeholder="List the details that matter for this piece, then check each one is visible in a view." />
      )}
      <p className="si-hint">This list is a reminder for you. The app does not detect these parts.</p>
    </div>
  );
}

// ------------------------------------------------------------------- 3–5. Generate, review, download, 3D

function Workspace({ project, cfg, onProject, onError, reloadConfig }: { project: Project; cfg: StudioConfig | null; onProject: (p: Project) => void; onError: (m: string | null) => void; reloadConfig: () => void }) {
  const max = cfg?.maxOutputs ?? 3;
  const [selected, setSelected] = useState<string[]>(() => project.sources.slice(0, max).map((s) => s.id));
  const [starting, setStarting] = useState(false);
  const [batchId, setBatchId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Img | null>(null);
  const [compare, setCompare] = useState<BatchView | null>(null);
  const [zoom, setZoom] = useState<string | null>(null);
  const requestKey = useRef(newKey());
  const input = useRef<HTMLInputElement>(null);

  const batch = project.batches.find((b) => b.id === batchId) ?? project.batches[0] ?? null;
  const price = cfg?.pricePerImageUsd ?? null;
  const count = selected.length;
  const blockedWhy = !cfg ? "Loading…" : !cfg.ready ? cfg.reason : project.active ? "Images are being generated." : count === 0 ? "Tick at least one original." : count > max ? `At most ${max} images per run. Untick ${count - max}, then generate the rest in a second run.` : cfg.remainingToday < count ? `Today's limit of ${cfg.dailyLimit} images is reached.` : null;
  const sourceOf = (id: string | null) => project.sources.find((s) => s.id === id) ?? project.sources[0];

  const run = async (fn: () => Promise<Project>, fallback: string) => {
    onError(null);
    try { onProject(await fn()); return true; } catch (e) { onError(msg(e, fallback)); return false; }
  };
  const generate = async () => {
    if (blockedWhy || starting) return;
    setStarting(true);
    const ok = await run(() => api.send<Project>("POST", `/api/studio/projects/${project.id}/edits`, { requestKey: requestKey.current, sourceIds: selected }), "Could not start the images.");
    if (ok) { requestKey.current = newKey(); setBatchId(null); }
    setStarting(false);
    reloadConfig();
  };
  const addPhotos = async (list: FileList) => {
    const ok = Array.from(list).filter((f) => PHOTO_ACCEPT.includes(f.type) && f.size <= 40 * 1024 * 1024).slice(0, (cfg?.maxSources ?? 8) - project.sources.length);
    if (!ok.length) return onError("Use JPG, PNG or WebP photos up to 40 MB. This project may already hold the maximum number of images.");
    await run(() => sendFiles<Project>(`/api/studio/projects/${project.id}/sources`, ok.map((f, i) => ({ blob: f, name: f.name, label: `Extra view ${project.sources.length + i + 1}`, time: null }))), "Could not add the photos.");
  };
  const anyReady = batch?.views.some((v) => v.current.status === "ready");
  const approved = project.batches.flatMap((b) => b.views).map((v) => v.current).filter((i) => i.status === "ready" && i.review === "approved");

  return (
    <div className="si-work2">
      <section className="panel si-originals" aria-label="Review before generating">
        <h2 className="si-h2">Original images</h2>
        <p className="si-muted">These exact images are sent, one request each. Each result is made only from its own original.</p>
        <ul className="si-sources">
          {project.sources.map((s, i) => (
            <li key={s.id} className={selected.includes(s.id) ? "on" : ""}>
              <label className="si-source-pick">
                <input type="checkbox" checked={selected.includes(s.id)} onChange={(e) => setSelected((cur) => (e.target.checked ? [...cur, s.id] : cur.filter((x) => x !== s.id)))} aria-label={`Include ${s.label ?? `image ${i + 1}`}`} />
                <button type="button" onClick={() => setZoom(s.url)} title="Open full size"><img src={s.url} alt={s.label ?? `Original ${i + 1}`} loading="lazy" /></button>
              </label>
              <div>
                <input
                  className="si-slot-label" defaultValue={s.label ?? ""} maxLength={40} placeholder={`View ${i + 1}`} aria-label="View label"
                  onBlur={(e) => { if (e.target.value.trim() !== (s.label ?? "")) void run(() => api.send<Project>("PATCH", `/api/studio/sources/${s.id}`, { label: e.target.value }), "Could not save that label."); }}
                />
                <small>{s.origin === "video" ? `Video frame${s.videoTime !== null ? ` at ${clock(s.videoTime)}` : ""}` : s.origin === "conversion" ? "Photo from a 3D model" : "Photo"}{s.width && s.height ? ` · ${s.width} × ${s.height}` : ""}</small>
                {s.width && s.height && Math.min(s.width, s.height) < 720 && <small className="si-warn">Low resolution: a larger output cannot add real detail.</small>}
              </div>
            </li>
          ))}
        </ul>
        {project.sources.length < (cfg?.maxSources ?? 8) && <button type="button" className="si-linkbtn" onClick={() => input.current?.click()}>+ Add a photo</button>}
        <input ref={input} type="file" accept={PHOTO_ACCEPT.join(",")} multiple hidden onChange={(e) => { if (e.target.files?.length) void addPhotos(e.target.files); e.target.value = ""; }} />

        <label className="si-field"><span className="si-label">Jewelry type</span>
          <select className="si-select" value={project.category} onChange={(e) => void run(() => api.send<Project>("PATCH", `/api/studio/projects/${project.id}`, { category: e.target.value }), "Could not save that.")}>{CATEGORY.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</select>
        </label>

        <label className="si-field"><span className="si-label">What the real piece is <small>(optional, helps remove the floor reflection)</small></span>
          <input
            className="si-slot-label si-plain" defaultValue={project.facts ?? ""} maxLength={200} placeholder="e.g. one single row of emerald-cut stones, box clasp"
            onBlur={(e) => { if (e.target.value.trim() !== (project.facts ?? "")) void run(() => api.send<Project>("PATCH", `/api/studio/projects/${project.id}`, { facts: e.target.value }), "Could not save that."); }}
          />
          <small className="si-hint">Say how many rows, strands or pieces the real jewelry has. The editor is told to show exactly that; anything more beneath it is treated as the mirror image.</small>
        </label>

        <dl className="si-facts">
          <dt>Model</dt><dd>{cfg?.model ?? "…"}</dd>
          <dt>Resolution</dt><dd>{cfg ? `${cfg.imageSize}, ${cfg.aspectRatio}` : "…"}</dd>
          <dt>Images requested</dt><dd>{count}</dd>
          <dt>Estimated cost</dt>
          <dd>{price !== null ? `${money(price * count)} (${count} × ${money(price)}${cfg?.priceIsListPrice ? ", Google's list price" : ""})` : "Unavailable"}</dd>
        </dl>
        <p className="si-hint">The estimate covers the output images only. Input images, taxes and any regeneration you choose are extra. Your Google bill is the actual cost.</p>
        <div className="si-go">
          <button type="button" className="btn primary block lg" onClick={() => void generate()} disabled={!!blockedWhy || starting}>
            {project.active ? "Generating…" : starting ? "Starting…" : `Generate selected views (${count})`}
          </button>
          {blockedWhy && !project.active && <p className="si-hint si-warn">{blockedWhy}</p>}
          <a className="btn ghost block sm" href={`/api/studio/projects/${project.id}/originals/zip`}>Download original images (ZIP)</a>
        </div>
      </section>

      <section className="si-results" aria-label="White-background images">
        {!batch ? (
          <div className="si-empty">
            <b>No white-background images yet</b>
            <span>Check the originals on the left, then press “Generate selected views”. Nothing is sent to Gemini before that.</span>
          </div>
        ) : (
          <>
            <div className="si-results-head">
              <div>
                <h2 className="si-h2">White-background images <span className={`si-status ${batch.status}`}>{BATCH_STATUS[batch.status] ?? batch.status}</span></h2>
                <p className="si-muted">Edited by {batch.model}{batch.settings.size ? ` at ${batch.settings.size}, ${batch.settings.aspect}` : ""}. AI editing may change fine details. Compare before approving.</p>
              </div>
              <div className="si-results-actions">
                {project.batches.length > 1 && (
                  <select value={batch.id} onChange={(e) => setBatchId(e.target.value)} aria-label="Run">
                    {project.batches.map((b, i) => <option key={b.id} value={b.id}>{i === 0 ? "Latest run" : `Run from ${new Date(b.createdAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}`}</option>)}
                  </select>
                )}
                {anyReady && <a className="btn ghost sm" href={`/api/studio/batches/${batch.id}/zip?approved`}>Approved images (ZIP)</a>}
                {anyReady && <a className="btn ghost sm" href={`/api/studio/batches/${batch.id}/zip?approved&format=jpg`}>ZIP as JPG</a>}
              </div>
            </div>
            <div className={`si-grid n${Math.min(4, Math.max(3, batch.views.length))}`}>
              {batch.views.map((v) => (
                <ResultCard
                  key={v.view} v={v} canRegenerate={Boolean(cfg?.ready)} onRegenerate={() => setConfirm(v.current)} onCompare={() => setCompare(v)} onZoom={setZoom}
                  onReview={(img, review) => void run(() => api.send<Project>("PATCH", `/api/studio/images/${img.id}`, { review }), "Could not save that.")}
                />
              ))}
            </div>
            <div className="si-check-box">
              <b>Before approving, compare each image with its original:</b>
              <ul>{REVIEW_CHECKS.map((c) => <li key={c}>{c}</li>)}</ul>
            </div>
            <To3d project={project} approved={approved} onError={onError} />
          </>
        )}
      </section>

      {confirm && (
        <Dialog title={`Regenerate “${confirm.viewLabel}”?`} onClose={() => setConfirm(null)}>
          <p>This sends the same original again and makes one new image{price !== null ? `, about ${money(price)}` : ""}. The current image is kept under earlier versions.</p>
          {confirm.status === "unknown" && <p>The last try had no clear answer, so Google may already have charged it once.</p>}
          <div className="modal-actions">
            <button type="button" className="btn ghost" onClick={() => setConfirm(null)}>Cancel</button>
            <button type="button" className="btn primary" onClick={() => { const id = confirm.id; setConfirm(null); void run(() => api.send<Project>("POST", `/api/studio/images/${id}/regenerate`, { confirm: true }), "Could not regenerate that view.").then(reloadConfig); }}>Regenerate 1 image</button>
          </div>
        </Dialog>
      )}
      {compare?.current.url && (
        <Dialog title={`Original and edited: ${compare.viewLabel}`} wide onClose={() => setCompare(null)}>
          <div className="si-compare">
            <figure><button type="button" onClick={() => setZoom(sourceOf(compare.sourceId).url)}><img src={sourceOf(compare.sourceId).url} alt="Original" /></button><figcaption>Original (click to zoom)</figcaption></figure>
            <figure><button type="button" onClick={() => setZoom(compare.current.url)}><img src={compare.current.url} alt="Edited" /></button><figcaption>Edited by AI (click to zoom)</figcaption></figure>
          </div>
          <div className="modal-actions"><button type="button" className="btn ghost" onClick={() => setCompare(null)}>Close</button></div>
        </Dialog>
      )}
      {zoom && <Zoom url={zoom} onClose={() => setZoom(null)} />}
    </div>
  );
}

function ResultCard({ v, canRegenerate, onRegenerate, onCompare, onZoom, onReview }: {
  v: BatchView; canRegenerate: boolean; onRegenerate: () => void; onCompare: () => void; onZoom: (url: string) => void; onReview: (img: Img, r: Review) => void;
}) {
  const img = v.current;
  const working = img.status === "waiting" || img.status === "generating" || img.status === "saving";
  return (
    <article className={`si-card ${img.status}`}>
      <header>
        <b>{v.viewLabel}</b>
        {img.status === "ready" ? <span className={`si-status rv-${img.review}`}>{REVIEW_LABEL[img.review]}</span> : <span className={`si-status ${img.status}`}>{img.stage}</span>}
      </header>
      <div className="si-shot">
        {img.url ? (
          <button type="button" onClick={() => onZoom(img.url!)} title="Zoom in"><img src={img.url} alt={`Edited image: ${v.viewLabel}`} loading="lazy" /></button>
        ) : working ? (
          <div className="si-wait"><span className="si-spinner" aria-hidden="true" />{img.stage}…</div>
        ) : (
          <div className="si-fail"><b>{img.stage}</b><span>{img.error}</span>{img.note && <span className="si-muted">Gemini said: “{img.note}”</span>}</div>
        )}
      </div>
      {img.status === "ready" && <small className="si-dims">{img.width} × {img.height}{img.requested ? ` · requested ${img.requested.size}, ${img.requested.aspect}` : ""}{img.attempt > 1 ? ` · version ${img.attempt}` : ""}</small>}
      {img.sizeMismatch && <p className="si-review-note">{img.sizeMismatch} It is shown as returned, not enlarged.</p>}
      {img.status === "ready" && img.background && !img.background.white && <p className="si-review-note">The background may not be pure white. Check it before use.</p>}
      <footer>
        {img.url && (
          <>
            <button type="button" className={`btn xs ${img.review === "approved" ? "primary" : "ghost"}`} aria-pressed={img.review === "approved"} onClick={() => onReview(img, img.review === "approved" ? "needs_review" : "approved")}>{img.review === "approved" ? "Approved" : "Approve"}</button>
            <button type="button" className={`btn xs ${img.review === "rejected" ? "danger" : "ghost"}`} aria-pressed={img.review === "rejected"} onClick={() => onReview(img, img.review === "rejected" ? "needs_review" : "rejected")}>{img.review === "rejected" ? "Rejected" : "Reject"}</button>
            <button type="button" className="btn ghost xs" onClick={onCompare}>Compare</button>
            <a className="btn ghost xs" href={`/api/studio/images/${img.id}/download`}>PNG</a>
            <a className="btn ghost xs" href={`/api/studio/images/${img.id}/download?format=jpg`}>JPG</a>
          </>
        )}
        {!working && <button type="button" className="btn ghost xs" onClick={onRegenerate} disabled={!canRegenerate}>{img.status === "ready" ? "Regenerate" : "Try this view again"}</button>}
      </footer>
      {v.earlier.some((e) => e.url) && (
        <div className="si-earlier"><span>Earlier versions</span>
          {v.earlier.filter((e) => e.url).map((e) => <button key={e.id} type="button" onClick={() => onZoom(e.url!)} title={`Version ${e.attempt}`}><img src={e.url!} alt={`Version ${e.attempt}`} loading="lazy" /></button>)}
        </div>
      )}
    </article>
  );
}

/** Optional: start the existing 3D conversion from images the user picks. Never starts by itself. */
function To3d({ project, approved, onError }: { project: Project; approved: Img[]; onError: (m: string | null) => void }) {
  const [app, setApp] = useState<AppConfig | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api.get<AppConfig>("/api/config").then(setApp).catch(() => {}); }, []);
  const toggle = (key: string) => setPicked((cur) => (cur.includes(key) ? cur.filter((k) => k !== key) : cur.length < 4 ? [...cur, key] : cur));
  const start = async () => {
    setBusy(true);
    onError(null);
    try {
      const c = await api.send<Conversion>("POST", `/api/studio/projects/${project.id}/to-3d`, {
        imageIds: picked.filter((k) => k.startsWith("i:")).map((k) => k.slice(2)), sourceIds: picked.filter((k) => k.startsWith("s:")).map((k) => k.slice(2)), detail: "high",
      });
      location.href = `/?id=${c.id}`;
    } catch (e) { onError(msg(e, "Could not start the 3D model.")); setBusy(false); setAsk(false); }
  };
  const credits = app?.credits.high;
  return (
    <details className="si-3d">
      <summary>Optional: make a 3D model from these images</summary>
      <p className="si-muted">Pick 1 to 4 images. They are sent to the 3D converter as separate reference views. Edited images can contain altered details, so the originals are offered too. Nothing starts until you confirm.</p>
      <div className="si-3d-pick">
        {approved.map((i) => (
          <label key={i.id} className={picked.includes(`i:${i.id}`) ? "on" : ""}><input type="checkbox" checked={picked.includes(`i:${i.id}`)} onChange={() => toggle(`i:${i.id}`)} /><img src={i.url!} alt="" /><span>{i.viewLabel}<small>Approved edit</small></span></label>
        ))}
        {project.sources.map((s, n) => (
          <label key={s.id} className={picked.includes(`s:${s.id}`) ? "on" : ""}><input type="checkbox" checked={picked.includes(`s:${s.id}`)} onChange={() => toggle(`s:${s.id}`)} /><img src={s.url} alt="" /><span>{s.label ?? `Original ${n + 1}`}<small>Original</small></span></label>
        ))}
      </div>
      {approved.length === 0 && <p className="si-hint">No edited image is approved yet, so only the originals can be used.</p>}
      <button type="button" className="btn primary" disabled={!picked.length || !app?.ready || app.remainingToday <= 0} onClick={() => setAsk(true)}>Create a 3D model from {picked.length || "the selected"} image{picked.length === 1 ? "" : "s"}</button>
      {app && !app.ready && <p className="si-hint si-warn">The 3D converter is not set up on the server.</p>}
      {ask && (
        <Dialog title="Start the 3D model?" onClose={() => setAsk(false)}>
          <p>This starts a paid 3D conversion{credits ? ` (${credits} credits, high detail)` : ""} from {picked.length} image{picked.length === 1 ? "" : "s"}. You will be taken to the 3D model page to follow it.</p>
          <div className="modal-actions">
            <button type="button" className="btn ghost" onClick={() => setAsk(false)} disabled={busy}>Cancel</button>
            <button type="button" className="btn primary" onClick={() => void start()} disabled={busy}>{busy ? "Starting…" : "Start 3D model"}</button>
          </div>
        </Dialog>
      )}
    </details>
  );
}

function Zoom({ url, onClose }: { url: string; onClose: () => void }) {
  const [big, setBig] = useState(false);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  return (
    <div className={`modal-backdrop si-zoom ${big ? "big" : ""}`} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }} role="dialog" aria-modal="true" aria-label="Image, full size">
      <img src={url} alt="Full size" onClick={() => setBig((b) => !b)} title={big ? "Click to fit the window" : "Click for actual pixels"} />
    </div>
  );
}

function Dialog({ title, wide, onClose, children }: { title: string; wide?: boolean; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`modal ${wide ? "si-wide" : ""}`} role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}
