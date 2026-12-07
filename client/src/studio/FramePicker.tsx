// Choose the frames to generate. Only these are saved: no fixed views. The video itself stays on this device.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { api } from "../api.ts";
import { Icon } from "../components/Icon.tsx";
import { Empty, msg, useToast } from "../components/ui.tsx";
import { stillMotion } from "../fx/shader.ts";
import { captureFrame, CUT_OFF, isVideo, looksBlurred, scanVideo, seekTo, type Candidate, type Scan } from "../videoFrames.ts";
import { CATEGORY, newKey, sendFiles } from "./common.ts";
import { clock } from "./logic.ts";
import type { Category, Project, StudioConfig } from "./types.ts";

/** A frame or photo chosen locally, before anything is uploaded. */
interface Pick { key: string; label: string; blob: Blob; url: string; width: number; height: number; time: number | null; blurry: boolean; cut: boolean }

const MOMENTS = 24;

/** The picture in the tray. A captured frame flies there from the player. */
function TrayPicture({ url, from }: { url: string; from: HTMLElement | null }) {
  const ref = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !from || stillMotion()) return;
    const a = from.getBoundingClientRect(), b = el.getBoundingClientRect();
    if (!a.width || !b.width) return;
    const ghost = document.createElement("img");
    ghost.src = url;
    ghost.className = "ghost";
    Object.assign(ghost.style, { left: `${b.left}px`, top: `${b.top}px`, width: `${b.width}px`, height: `${b.height}px` });
    document.body.append(ghost);
    const k = Math.min(a.width / b.width, a.height / b.height), to = { x: a.left + a.width / 2 - b.left - b.width / 2, y: a.top + a.height / 2 - b.top - b.height / 2 };
    el.style.opacity = "0";
    const done = () => { ghost.remove(); el.style.opacity = ""; };
    const fly = ghost.animate([{ transform: `translate(${to.x}px, ${to.y}px) scale(${k})`, opacity: 0.9 }, { transform: "none", opacity: 1 }], { duration: 620, easing: "cubic-bezier(.3, 0, .1, 1)" });
    fly.onfinish = fly.oncancel = done;
    return () => { fly.cancel(); done(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <img ref={ref} src={url} alt="" />;
}

export function FramePicker({ files, cfg, onCancel, onSaved }: { files: File[]; cfg: StudioConfig | null; onCancel: () => void; onSaved: (p: Project) => void }) {
  const toast = useToast();
  const video = isVideo(files[0]) ? files[0] : null;
  const max = cfg?.maxOutputs ?? 3;
  const [picks, setPicks] = useState<Pick[]>([]);
  const [scan, setScan] = useState<Scan | null>(null);
  const [progress, setProgress] = useState<number | null>(video ? 0 : null);
  const [found, setFound] = useState<Candidate[]>([]);
  const [total, setTotal] = useState(MOMENTS);
  const [shutter, setShutter] = useState(0);
  const screen = useRef<HTMLDivElement>(null);
  const [category, setCategory] = useState<Category | "auto">("auto");
  const submitting = useRef(false);
  const [saving, setSaving] = useState(false);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const player = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (!video) return;
    const u = URL.createObjectURL(video);
    setVideoUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [video]);
  const picksRef = useRef(picks);
  picksRef.current = picks;

  const remove = (key: string) => setPicks((cur) => cur.filter((p) => { if (p.key === key) URL.revokeObjectURL(p.url); return p.key !== key; }));
  const setLabel = (key: string, label: string) => setPicks((cur) => cur.map((p) => (p.key === key ? { ...p, label } : p)));

  // Video: scan a bounded number of moments to pick from. Photos: every photo is a frame (remove any not wanted).
  useEffect(() => {
    const ctrl = new AbortController();
    (async () => {
      if (!video) {
        const made = await Promise.all(files.map(async (f): Promise<Pick> => {
          const bmp = await createImageBitmap(f);
          const p = { key: newKey(), label: "", blob: f, url: URL.createObjectURL(f), width: bmp.width, height: bmp.height, time: null, blurry: false, cut: false };
          bmp.close();
          return p;
        }));
        if (ctrl.signal.aborted) return made.forEach((p) => URL.revokeObjectURL(p.url));
        return setPicks(made);
      }
      setScan(await scanVideo(video, { count: MOMENTS, signal: ctrl.signal, onProgress: (d, t, c) => { if (ctrl.signal.aborted) return; setTotal(t); setProgress(d / t); setFound((l) => (d === 1 ? [c] : [...l, c])); } }));
      setProgress(null);
    })().catch((e) => { if (!ctrl.signal.aborted && (e as Error).name !== "AbortError") { toast.err(msg(e, "The file could not be read.")); setProgress(null); } });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => () => { picksRef.current.forEach((p) => URL.revokeObjectURL(p.url)); }, []);

  const near = (t: number) => picks.find((p) => p.time !== null && Math.abs(p.time - t) < 0.05);
  const step = (by: number) => { const v = player.current; if (v && Number.isFinite(v.duration)) { v.pause(); v.currentTime = Math.min(v.duration, Math.max(0, v.currentTime + by)); } };
  /** Adds the frame at `time` (or the paused frame); choosing a moment again removes it. */
  const addFrame = async (time?: number) => {
    const v = player.current;
    if (!v) return;
    if (time !== undefined && near(time)) return remove(near(time)!.key);
    if (picks.length >= max) return toast.err(`Up to ${max} frames per run. Remove one first.`);
    if (v.readyState < 1 || !Number.isFinite(v.duration)) return toast.err("The video is still loading. Try again in a moment.");
    toast.clear();
    try {
      v.pause();
      if (time !== undefined) await seekTo(v, time);
      const at = Math.round(v.currentTime * 100) / 100;
      if (near(at)) return;
      const c = await captureFrame(v);
      setShutter((n) => n + 1);
      setPicks((cur) => [...cur, { key: newKey(), label: "", blob: c.blob, url: URL.createObjectURL(c.blob), width: c.width, height: c.height, time: at, blurry: !!scan && looksBlurred(scan, c), cut: c.touch > CUT_OFF }]);
    } catch (e) { toast.err(msg(e, "That frame could not be captured.")); }
  };

  const chosen = picks.map((p, i) => ({ ...p, label: p.label.trim() || `View ${i + 1}` }));
  const small = scan ? Math.min(scan.width, scan.height) < 720 : chosen.some((p) => Math.min(p.width, p.height) < 720);
  const over = chosen.length - max;
  const save = async () => {
    if (!chosen.length || submitting.current || over > 0) return;
    submitting.current = true;
    setSaving(true);
    toast.clear();
    try {
      const name = files[0].name.replace(/\.[^.]+$/, "").slice(0, 80);
      const project = await sendFiles<Project>("/api/studio/projects", chosen.map((p, i) => ({ blob: p.blob, name: p.time !== null ? `video-frame-${String(i + 1).padStart(2, "0")}.png` : (p.blob as File).name ?? `photo-${i + 1}`, label: p.label, time: p.time })), { name, category });
      if (!cfg?.ready) { onSaved(project); return; }
      try {
        const updated = await api.send<Project>("POST", `/api/studio/projects/${project.id}/runs`, {
          sourceIds: project.sources.map((s) => s.id), requestKey: newKey(), references: "auto", size: cfg.imageSize, framing: cfg.defaultFraming ?? "tight",
        });
        onSaved(updated);
      } catch (e) {
        onSaved(project);
        toast.err(msg(e, "Frames saved. Check the project status before starting another generation."));
      }
    } catch (e) { toast.err(msg(e, "The frames could not be saved.")); submitting.current = false; setSaving(false); }
  };
  const next = !chosen.length ? "Select a frame" : over > 0 ? `Remove ${over} to continue` : saving ? "Preparing…" : `${cfg?.ready ? "Generate" : "Save"} ${chosen.length} frame${chosen.length === 1 ? "" : "s"}`;

  return (
    <div className="picker">
      <section className="picker-main" aria-label="Source">
        {video && videoUrl ? (
          <>
            <div className="player" ref={screen}><video ref={player} src={videoUrl} controls muted playsInline preload="auto" />{shutter > 0 && <i key={shutter} className="shutter" />}</div>
            <div className="player-bar">
              <p role="status">{progress !== null ? `Looking for clear moments: ${found.length} of ${total}` : scan ? "Choose moments below, or pause the video and add that frame" : ""}</p>
              <button type="button" className="icon-btn line" onClick={() => step(-1 / 30)} aria-label="Previous frame" title="Previous frame"><Icon name="left" /></button>
              <button type="button" className="btn primary" onClick={() => void addFrame()} disabled={progress !== null || picks.length >= max}><Icon name="plus" size={16} />Add this frame</button>
              <button type="button" className="icon-btn line" onClick={() => step(1 / 30)} aria-label="Next frame" title="Next frame"><Icon name="right" /></button>
            </div>
            {(progress !== null || scan) && (
              <div className={`moments ${progress !== null ? "scanning" : ""}`} aria-label="Moments from the video" aria-busy={progress !== null}>
                {(scan?.candidates ?? found).map((c) => {
                  const on = !!near(c.time), soft = !!scan && looksBlurred(scan, c);
                  return <button key={c.time} type="button" disabled={!scan} onClick={() => void addFrame(c.time)} aria-pressed={on} className={soft ? "soft" : ""} title={on ? "Remove this frame" : soft ? "Looks blurred" : "Add this frame"} aria-label={`Frame at ${clock(c.time)}${soft ? ", looks blurred" : ""}`}>
                    <img src={c.thumb} alt="" /><span>{clock(c.time)}</span>{on && <i><Icon name="check" size={14} /></i>}
                  </button>;
                })}
                {progress !== null && Array.from({ length: Math.max(0, total - found.length) }, (_, i) => <span key={`s${i}`} className="slot" style={{ "--i": i } as CSSProperties} />)}
              </div>
            )}
          </>
        ) : (
          <div className="photos">{picks.map((p, i) => <figure key={p.key}><img src={p.url} alt={chosen[i].label} /><button type="button" className="icon-btn float" onClick={() => remove(p.key)} aria-label={`Remove ${chosen[i].label}`}><Icon name="close" size={16} /></button></figure>)}</div>
        )}
      </section>

      <aside className="side" aria-label="Selected frames">
        <div className="side-scroll">
          <div className="section-head"><h2>Frames</h2><span className={over > 0 ? "count warn" : "count"}>{chosen.length} / {max}</span></div>
          {small && <p className="note warn" title="A larger output cannot bring back detail the source does not contain.">Low-resolution source{scan ? ` (${scan.width} × ${scan.height})` : ""}</p>}
          {picks.length ? (
            <ul className="tray">
              {picks.map((p, i) => (
                <li key={p.key}>
                  <TrayPicture url={p.url} from={screen.current} />
                  <div>
                    <input value={p.label} placeholder={`View ${i + 1}`} maxLength={40} aria-label={`Name of frame ${i + 1}`} onChange={(e) => setLabel(p.key, e.target.value)} />
                    <small>{p.time !== null ? clock(p.time) : `${p.width} × ${p.height}`}{p.blurry && <span className="warn"> · Blurred</span>}{p.cut && <span className="warn"> · Cut off at the edge</span>}</small>
                  </div>
                  <button type="button" className="icon-btn sm" onClick={() => remove(p.key)} aria-label={`Remove ${chosen[i].label}`}><Icon name="close" size={15} /></button>
                </li>
              ))}
            </ul>
          ) : <Empty icon="film" title="No frames yet">Up to {max} per run</Empty>}
          <details className="more"><summary>Jewelry type · {category === "auto" ? "Auto" : category}</summary>
            <select aria-label="Jewelry type" value={category} onChange={(e) => setCategory(e.target.value as Category | "auto")}>
              <option value="auto">Auto</option>{CATEGORY.map(([k, t]) => <option key={k} value={k}>{t}</option>)}
            </select>
          </details>
        </div>
        <div className="side-foot">
          {cfg?.ready && chosen.length > 0 && <small className="fine">{cfg.imageSize} · {chosen.length} paid generation request{chosen.length === 1 ? "" : "s"}{cfg.pricePerImageUsd != null ? ` · estimated US$${(chosen.length * cfg.pricePerImageUsd).toFixed(3)} before additional usage and taxes` : ""}</small>}
          <button type="button" className={`btn primary xl ${saving ? "working-btn" : ""}`} onClick={() => void save()} disabled={!chosen.length || saving || progress !== null || over > 0}>{next}</button>
          <button type="button" className="btn quiet" onClick={onCancel} disabled={saving}>Start over</button>
        </div>
      </aside>
    </div>
  );
}
