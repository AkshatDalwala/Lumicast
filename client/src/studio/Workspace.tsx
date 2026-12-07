// The review workspace of one project: the large picture, the decision beside it, and the frames as a film strip below.
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { api } from "../api.ts";
import { Icon, type IconName } from "../components/Icon.tsx";
import { Badge, layerOpen, msg, Popover, Segmented, useToast } from "../components/ui.tsx";
import { CATEGORY, MAX_BYTES, PHOTO_ACCEPT, sendFiles } from "./common.ts";
import { AddFramesDialog, AnalysisDrawer, CropDialog, ProductDialog, RegenerateDialog, RunDialog, sourceWarnings } from "./dialogs.tsx";
import { clock, frameState, framesOf, isBusy, isWorking, needsAttention, type Frame } from "./logic.ts";
import { Elapsed, stepLabel, Timeline } from "./Process.tsx";
import { ReviewPanel } from "./ReviewPanel.tsx";
import { Stage, type StageMode } from "./Stage.tsx";
import type { Analysis, Img, Project, Review, Source, StudioConfig } from "./types.ts";
import { FullSize, type Shot } from "./FullSize.tsx";

const MODES: { id: StageMode; label: string; icon: IconName; title: string }[] = [
  { id: "side", label: "Compare", icon: "split", title: "Side by side (C)" },
  { id: "slider", label: "Slider", icon: "slider", title: "Drag to reveal (C)" },
  { id: "single", label: "Result", icon: "image", title: "Result only (C)" },
];
const savedMode = (): StageMode => { const m = localStorage.getItem("stage-mode"); return m === "slider" || m === "single" ? m : "side"; };
type Open = { kind: "run" | "frames" | "product" } | { kind: "crop"; src: Source } | { kind: "regenerate"; img: Img; label: string } | { kind: "analysis"; a: Analysis; label: string };

export function Workspace({ project, cfg, onProject, reloadConfig }: { project: Project; cfg: StudioConfig | null; onProject: (p: Project) => void; reloadConfig: () => void }) {
  const toast = useToast();
  const max = cfg?.maxOutputs ?? 3, maxSources = cfg?.maxSources ?? 8;
  const frames = useMemo(() => framesOf(project), [project]);
  // Frames ticked for the next run. Frames that already have a result start unticked; crops are evidence unless ticked.
  const [picked, setPicked] = useState<string[]>(() => frames.filter((f) => f.source && !f.source.crop && !f.results.length).slice(0, max).map((f) => f.id));
  const [activeId, setActiveId] = useState<string | null>(() => (frames.find((f) => f.results.some((r) => r.url)) ?? frames[0])?.id ?? null);
  const [versionId, setVersionId] = useState<string | null>(null);
  const [otherId, setOtherId] = useState<string | null>(null);
  const [mode, setModeState] = useState<StageMode>(savedMode);
  const [loupe, setLoupe] = useState(false);
  const [open, setOpen] = useState<Open | null>(null);
  const [shots, setShots] = useState<Shot[] | null>(null);
  const input = useRef<HTMLInputElement>(null);
  // Images seen in progress here are uncovered with light when they arrive; an approval gives the image one glint.
  const making = useRef(new Set<string>());
  const [glint, setGlint] = useState<string | null>(null);
  const setMode = (m: StageMode) => { setModeState(m); localStorage.setItem("stage-mode", m); };

  const frame = frames.find((f) => f.id === activeId) ?? frames[0] ?? null;
  const results = frame?.results ?? [];
  const img = results.find((r) => r.id === versionId) ?? results[0] ?? null;
  for (const r of results) if (isWorking(r)) making.current.add(r.id);
  const num = (r: Img) => results.length - results.indexOf(r);
  const state = frame ? frameState(frame) : null;
  const select = (id: string) => { setActiveId(id); setVersionId(null); setOtherId(null); };

  const run = async (fn: () => Promise<Project>, fallback: string, done?: string) => {
    toast.clear();
    try { onProject(await fn()); if (done) toast.ok(done); return true; } catch (e) { toast.err(msg(e, fallback)); return false; }
  };
  const review = (r: Review) => { if (!img?.url) return; setGlint(r === "approved" ? img.id : null); void run(() => api.send<Project>("PATCH", `/api/studio/images/${img.id}`, { review: r }), "Could not save that."); };

  const busy = isBusy(project);
  const why = !cfg ? "Loading…" : !cfg.ready ? cfg.reason ?? "Generation is not set up." : undefined;
  const selected = project.sources.filter((s) => picked.includes(s.id));
  const runWhy = why ?? (busy ? "Wait for the current work to finish" : !selected.length ? "Select the frames to generate" : undefined);
  const toggle = (id: string) => {
    if (picked.includes(id)) return setPicked(picked.filter((x) => x !== id));
    if (selected.length >= max) return toast.err(`Up to ${max} frames per run. Clear one first.`);
    setPicked([...picked, id]);
  };

  // Shortcuts: arrows frame, A approve, X reject, C comparison, L loupe.
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || shots || layerOpen() || (e.target as Element).closest?.("input:not([type=checkbox]),select,textarea,.pop-box")) return;
    const k = e.key.toLowerCase();
    if (k.startsWith("arrow")) {
      const f = frame && frames[frames.indexOf(frame) + (k === "arrowdown" || k === "arrowright" ? 1 : -1)];
      if (f) { e.preventDefault(); select(f.id); }
      return;
    }
    if (e.repeat) return;
    if (k === "a" && img?.url) review(img.review === "approved" ? "needs_review" : "approved");
    else if (k === "x" && img?.url) review(img.review === "rejected" ? "needs_review" : "rejected");
    else if (k === "c") setMode(MODES[(MODES.findIndex((m) => m.id === mode) + 1) % MODES.length].id);
    else if (k === "l") setLoupe((l) => !l);
  };
  useEffect(() => { const f = (e: KeyboardEvent) => keys.current(e); window.addEventListener("keydown", f); return () => window.removeEventListener("keydown", f); }, []);

  const addPhotos = async (list: FileList) => {
    const ok = Array.from(list).filter((f) => PHOTO_ACCEPT.includes(f.type) && f.size <= MAX_BYTES).slice(0, maxSources - project.sources.length);
    if (!ok.length) return toast.err("Use JPG, PNG or WebP photos up to 40 MB.");
    await run(() => sendFiles<Project>(`/api/studio/projects/${project.id}/sources`, ok.map((f, i) => ({ blob: f, name: f.name, label: `View ${project.sources.length + i + 1}`, time: null }))), "Could not add the photos.", ok.length === 1 ? "Photo added" : `${ok.length} photos added`);
  };

  const frameShot: Shot | null = frame?.source ? { url: frame.source.url, label: "Frame" } : null;
  const main: Shot | null = img?.url ? { url: img.url, label: `Result v${num(img)}` } : frameShot;
  const otherImg = img?.url ? results.find((r) => r.id === otherId && r.url && r.id !== img.id) : undefined;
  const other: Shot | null = !img?.url ? null : otherImg ? { url: otherImg.url!, label: `Version ${num(otherImg)}` } : frameShot;
  const analysis = (img?.analysisId ? project.analyses?.find((a) => a.id === img.analysisId) : frame?.analysis) ?? null;
  const analysisDone = analysis && analysis.status !== "waiting" && analysis.status !== "analyzing";
  const room = project.sources.length < maxSources;
  const showAnalysis = (a: Analysis) => setOpen({ kind: "analysis", a, label: frames.find((f) => f.id === a.sourceId)?.label ?? "View" });
  const finished = results.filter((r) => r.url);
  const developing = state?.key === "busy" && !img?.url;

  return (
    <div className="work">
      <section className="center" aria-label="Image">
        <div className="toolbar">
          {img?.url && other ? <Segmented label="View" value={mode} options={MODES} onChange={setMode} /> : <span />}
          <div>
            {img && other && mode !== "single" && finished.length > 1 && (
              <select value={otherImg?.id ?? ""} onChange={(e) => setOtherId(e.target.value || null)} aria-label="Compare with">
                {frameShot && <option value="">vs frame</option>}
                {finished.filter((r) => r.id !== img.id).map((r) => <option key={r.id} value={r.id}>vs version {num(r)}</option>)}
              </select>
            )}
            {main && !developing && (!other || mode !== "slider") && <button type="button" className={`icon-btn line ${loupe ? "on" : ""}`} aria-pressed={loupe} onClick={() => setLoupe(!loupe)} title="Loupe (L)" aria-label="Loupe"><Icon name="loupe" /></button>}
            {main && <button type="button" className="icon-btn line" onClick={() => setShots(other && mode !== "single" ? [other, main] : [main])} title="Full size" aria-label="Open full size"><Icon name="expand" /></button>}
          </div>
        </div>
        <div className="canvas">
          {main && <Stage key={main.url} mode={mode} main={main} other={other} loupe={loupe} working={developing} reveal={!!img && making.current.has(img.id)} onRevealed={() => { if (img) making.current.delete(img.id); }} glint={!!img && glint === img.id && img.review === "approved"} onOpen={setShots} />}
          {state?.key === "busy" && frame && <div className="working" role="status"><span key={stepLabel(frame, state.text)}>{stepLabel(frame, state.text)}</span>{results[0]?.createdAt && isWorking(results[0]) && <Elapsed since={results[0].createdAt} />}</div>}
          {results.length > 1 && (
            <div className="versions" role="group" aria-label="Versions">
              {results.map((r) => (
                <button key={r.id} type="button" aria-pressed={r.id === img?.id} onClick={() => { setVersionId(r.id); setOtherId(null); }} aria-label={`Version ${num(r)}${r.url ? "" : isWorking(r) ? ", in progress" : ", failed"}`}>
                  {r.url ? <img src={r.url} alt="" loading="lazy" /> : isWorking(r) ? <span className="spin" /> : <Icon name="warn" size={18} />}
                  <span>v{num(r)}</span>
                  {r.url && r.review !== "needs_review" && <i className={r.review}><Icon name={r.review === "approved" ? "check" : "close"} size={11} /></i>}
                </button>
              ))}
            </div>
          )}
        </div>
      </section>

      {frame && (img?.url ? (
        <ReviewPanel key={img.id} project={project} frame={frame} img={img} version={num(img)} blocked={why ?? (results.some(isWorking) ? "A new version is being made" : undefined)} onReview={review} onOpen={setShots}
          onRegenerate={() => setOpen({ kind: "regenerate", img, label: frame.label })} onAnalysis={analysisDone ? () => showAnalysis(analysis) : null} />
      ) : (
        <aside className="side" aria-label="Status">
          <div className="side-scroll">
            <div className="section-head"><h2>{frame.label}</h2>{state && state.key !== "new" && <Badge tone={state.tone}>{state.text}</Badge>}</div>
            {frame.source && (
              <dl className="facts">
                <div><dt>Source</dt><dd>{frame.source.origin === "video" ? `Video${frame.source.videoTime !== null ? ` at ${clock(frame.source.videoTime)}` : ""}` : "Photo"}</dd></div>
                {frame.source.width && <div><dt>Size</dt><dd>{frame.source.width} × {frame.source.height}</dd></div>}
              </dl>
            )}
            {frame.source && state?.key !== "busy" && sourceWarnings(frame.source).map((w) => <p key={w.full} className="note warn">{w.full}</p>)}
            <Timeline frame={frame} />
            {img && !isWorking(img) && <p className="note err">{img.error ?? img.stage}{img.note ? ` Model note: “${img.note}”` : ""}</p>}
            {state?.key === "blocked" && <p className="note warn">{state.reason}</p>}
          </div>
          <div className="side-foot">
            {img && !isWorking(img) ? <button type="button" className="btn primary lg" disabled={!!why} title={why} onClick={() => setOpen({ kind: "regenerate", img, label: frame.label })}><Icon name="refresh" size={16} />Try again</button>
              : frame.source && state?.key !== "busy" && <button type="button" className="btn lg" disabled={!!why || busy} title={why} onClick={() => { setPicked([frame.id]); setOpen({ kind: "run" }); }}>Generate only this</button>}
            {analysisDone && <button type="button" className="btn quiet" onClick={() => showAnalysis(analysis)}>View analysis</button>}
          </div>
        </aside>
      ))}

      <section className="strip" aria-label="Frames">
        <div className="strip-tools">
          <select value={project.category} aria-label="Jewelry type" title="Jewelry type" onChange={(e) => void run(() => api.send<Project>("PATCH", `/api/studio/projects/${project.id}`, { category: e.target.value }), "Could not save that.")}>{CATEGORY.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</select>
          <div>
            <button type="button" className={`icon-btn line ${project.inventory ? "on" : ""}`} onClick={() => setOpen({ kind: "product" })} title={project.inventory ? `Inventory: ${project.inventory.productCode}` : "Link an inventory product"} aria-label={project.inventory ? `Inventory product ${project.inventory.productCode}` : "Link an inventory product"}><Icon name="link" size={16} /></button>
            {room && (
              <Popover className="icon-btn line" title="Add frames" label={<Icon name="plus" size={16} />}>
                <button type="button" onClick={() => setOpen({ kind: "frames" })}><Icon name="film" size={16} />From a video</button>
                <button type="button" onClick={() => input.current?.click()}><Icon name="image" size={16} />Photos</button>
              </Popover>
            )}
          </div>
          <input ref={input} type="file" accept={PHOTO_ACCEPT.join(",")} multiple hidden onChange={(e) => { if (e.target.files?.length) void addPhotos(e.target.files); e.target.value = ""; }} />
        </div>
        <ul>
          {frames.map((f, i) => (
            <FrameItem key={f.id} f={f} i={i} active={f.id === frame?.id} picked={picked.includes(f.id)} onSelect={() => select(f.id)} onToggle={() => toggle(f.id)}
              onRename={(v) => void run(() => api.send<Project>("PATCH", `/api/studio/sources/${f.id}`, { label: v }), "Could not save that name.")}
              onZoom={() => setShots([{ url: f.source!.url, label: f.label }])} onCrop={room ? () => setOpen({ kind: "crop", src: f.source! }) : null} onAnalysis={showAnalysis} />
          ))}
        </ul>
        <button type="button" className={`btn primary xl ${busy ? "working-btn" : ""}`} disabled={!!runWhy} title={runWhy ?? "Options and cost come first"} onClick={() => setOpen({ kind: "run" })}><Icon name="spark" size={18} />{busy ? "Working…" : selected.length ? `Generate ${selected.length}` : "Select frames"}</button>
      </section>

      {open?.kind === "run" && <RunDialog project={project} cfg={cfg} targets={selected} onClose={() => setOpen(null)} onDone={(p) => { onProject(p); setOpen(null); setPicked([]); if (!selected.some((s) => s.id === frame?.id)) select(selected[0].id); else setVersionId(null); reloadConfig(); }} />}
      {open?.kind === "regenerate" && <RegenerateDialog project={project} img={open.img} label={open.label} onClose={() => setOpen(null)} onSend={() => { const id = open.img.id; setOpen(null); void run(() => api.send<Project>("POST", `/api/studio/images/${id}/regenerate`, { confirm: true }), "Could not regenerate.").then((ok) => { if (ok) setVersionId(null); reloadConfig(); }); }} />}
      {open?.kind === "crop" && <CropDialog src={open.src} onClose={() => setOpen(null)} onSave={async (r) => { if (await run(() => api.send<Project>("POST", `/api/studio/sources/${open.src.id}/crop`, r), "Could not save the crop.", "Crop added")) setOpen(null); }} />}
      {open?.kind === "frames" && <AddFramesDialog project={project} cfg={cfg} onClose={() => setOpen(null)} onSaved={onProject} />}
      {open?.kind === "product" && <ProductDialog project={project} onClose={() => setOpen(null)} onProject={onProject} />}
      {open?.kind === "analysis" && <AnalysisDrawer a={open.a} project={project} label={open.label} onClose={() => setOpen(null)} onZoom={(url, label) => setShots([{ url, label }])} />}
      {shots && <FullSize images={shots} onClose={() => setShots(null)} />}
    </div>
  );
}

function FrameItem({ f, i, active, picked, onSelect, onToggle, onRename, onZoom, onCrop, onAnalysis }: { f: Frame; i: number; active: boolean; picked: boolean; onSelect: () => void; onToggle: () => void; onRename: (v: string) => void; onZoom: () => void; onCrop: (() => void) | null; onAnalysis: (a: Analysis) => void }) {
  const s = f.source, st = frameState(f), warns = s ? sourceWarnings(s) : [], a = f.analysis;
  const thumb = s?.url ?? f.results.find((r) => r.url)?.url;
  const check = st.key === "needs_review" && needsAttention(f.results[0]) > 0;
  const li = useRef<HTMLLIElement>(null);
  useEffect(() => { if (active) li.current?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [active]);
  return (
    <li ref={li} className={`frame ${active ? "on" : ""} ${st.key}`} style={{ "--i": i } as CSSProperties}>
      <button type="button" className="frame-img" onClick={onSelect} aria-current={active || undefined} aria-label={`${f.label}: ${st.text}`}>{thumb && <img src={thumb} alt="" loading="lazy" />}</button>
      {s && <label className="tick" title={picked ? "In the next run" : "Add to the next run"}><input type="checkbox" checked={picked} onChange={onToggle} aria-label={`Generate ${f.label}`} /><span><Icon name="check" size={14} /></span></label>}
      {s && (
        <div className="frame-menu">
          <Popover className="icon-btn float" title={`Options for ${f.label}`} label={<Icon name="more" size={16} />}>
            <button type="button" onClick={onZoom}><Icon name="expand" size={16} />Full size</button>
            {onCrop && <button type="button" onClick={onCrop}><Icon name="crop" size={16} />Crop a copy</button>}
            {a && a.status !== "waiting" && a.status !== "analyzing" && <button type="button" onClick={() => onAnalysis(a)}><Icon name="scan" size={16} />Analysis</button>}
          </Popover>
        </div>
      )}
      <div className="frame-meta">
        {s ? <input key={f.label} defaultValue={f.label} maxLength={40} aria-label="Frame name" onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
          onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== f.label) onRename(v); else e.target.value = f.label; }} /> : <b>{f.label}</b>}
        {s?.crop ? <small>Crop</small> : s?.videoTime != null ? <small>{clock(s.videoTime)}</small> : null}
      </div>
      {st.key !== "new" ? <span className="frame-state"><Badge tone={check ? "warn" : st.tone}>{check ? "Check" : st.text}</Badge></span>
        : warns.length > 0 && <span className="frame-state" title={warns.map((w) => w.full).join(" ")}><Badge tone="warn">{warns[0].short}</Badge></span>}
    </li>
  );
}
