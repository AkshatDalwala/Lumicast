// Dialogs of the workspace. Every paid action shows what is sent and its estimated cost before anything leaves.
import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { api } from "../api.ts";
import { Icon } from "../components/Icon.tsx";
import { Badge, Dialog, Drawer, msg, Segmented, useToast } from "../components/ui.tsx";
import { Link } from "../router.tsx";
import { captureFrame } from "../videoFrames.ts";
import { newKey, sendFiles, VIDEO_PICKER } from "./common.ts";
import { clock, cost, partName, roleName, type Tone } from "./logic.ts";
import type { Analysis, Framing, Img, InspectionPreview, Project, RefProposal, RefSet, RunPreview, SentPart, Source, StudioConfig } from "./types.ts";

const rateOf = (p: Project) => p.spend?.inrPerUsd;
export const partUrl = (p: SentPart, sources: Source[], refs?: RefSet | null) => (p.sourceId ? sources.find((s) => s.id === p.sourceId)?.url : refs?.refs.find((r) => r.id === p.refId)?.thumbUrl);
const warnText = (w: string) => (/floor reflection/.test(w) ? "Reflection may remain" : /soft/.test(w) ? "Looks soft" : /fill only/.test(w) ? "Small in frame" : "Low resolution");
export const sourceWarnings = (s: Source) => (s.quality?.warnings ?? []).map((w) => ({ short: warnText(w), full: w }));

function PartList({ parts }: { parts: SentPart[] }) {
  return <ol className="parts">{parts.map((x, i) => <li key={i}>{x.label} <small>{x.width} × {x.height}, {(x.bytes / 1024).toFixed(0)} KB, {x.sent}</small></li>)}</ol>;
}

function PaidFooter({ total, note, label, disabled, onClose, onSend }: { total: string; note: ReactNode; label: string; disabled: boolean; onClose: () => void; onSend: () => void }) {
  return (
    <>
      <div className="total"><b>{total}</b><small>{note}</small></div>
      <button type="button" className="btn" onClick={onClose}>Cancel</button>
      <button type="button" className="btn primary" disabled={disabled} onClick={onSend}>{label}</button>
    </>
  );
}

/** One image-generation request per selected frame; local preview is free of provider calls. */
export function RunDialog({ project, cfg, targets, onClose, onDone }: { project: Project; cfg: StudioConfig | null; targets: Source[]; onClose: () => void; onDone: (p: Project) => void }) {
  const [size, setSize] = useState(cfg?.imageSize ?? "2K");
  const [framing, setFraming] = useState<Framing>(cfg?.defaultFraming ?? "tight");
  const [refs, setRefs] = useState<RefProposal | null>(null);
  const [useRefs, setUseRefs] = useState<string[] | null>(null);
  const [preview, setPreview] = useState<RunPreview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const key = useRef(newKey());
  const rate = rateOf(project), n = targets.length;
  const ids = targets.map((t) => t.id);
  const body = { sourceIds: ids, references: useRefs === null ? "auto" : useRefs.length ? useRefs : "none", size, framing };
  useEffect(() => { api.get<RefProposal>(`/api/studio/projects/${project.id}/references`).then(setRefs).catch(() => setRefs(null)); }, [project.id]);
  useEffect(() => {
    let live = true;
    setPreview(null); setErr(null);
    api.send<RunPreview>("POST", `/api/studio/projects/${project.id}/run-preview`, body).then((p) => { if (live) setPreview(p); }).catch((e) => { if (live) setErr(msg(e, "The requests could not be prepared.")); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, ids.join(), (useRefs ?? ["auto"]).join(), size, framing]);
  const chosen = useRefs ?? refs?.proposed.map((r) => r.id) ?? [];
  const send = async () => {
    setSending(true);
    try { onDone(await api.send<Project>("POST", `/api/studio/projects/${project.id}/runs`, { requestKey: key.current, ...body })); }
    catch (e) { setErr(msg(e, "Could not start.")); setSending(false); }
  };
  const total = preview ? (preview.totalEstimateUsd != null ? cost(preview.totalEstimateUsd, rate) : "No estimate") : "…";
  const note = `estimated · ${preview?.paidRequests ?? "…"} generation request${n === 1 ? "" : "s"} · unpriced inputs, thinking, taxes and exchange fees extra`;
  return (
    <Dialog title={`Generate ${n} view${n === 1 ? "" : "s"}`} onClose={onClose}
      footer={<PaidFooter total={total} note={note} label={sending ? "Starting…" : "Generate"} disabled={!preview || sending} onClose={onClose} onSend={() => void send()} />}>
      <ul className="targets">
        {targets.map((t, i) => <li key={t.id}><img src={t.url} alt="" /><b>{t.label ?? `View ${i + 1}`}</b>{preview?.views[i]?.sourceWarnings.map((w) => <small key={w} className="warn" title={w}>{warnText(w)}</small>)}</li>)}
      </ul>
      <div className="form">
        <div className="row"><b>Size</b><Segmented label="Size" value={size} options={(cfg?.editSizes ?? ["2K", "4K"]).map((z) => ({ id: z, label: z }))} onChange={setSize} /></div>
        <div className="row"><b>Framing</b><Segmented<Framing> label="Framing" value={framing} options={[{ id: "tight", label: "Tight", title: "The piece fills the image, catalog style" }, { id: "preserve", label: "As in frame", title: "Keep the original space around the piece" }]} onChange={setFraming} /></div>
        <p className="fine">One generation call per image. Reflection identification and detail checks are instructed within that request; there is no separate paid analysis, self-check or automatic retry. Compare the result before approving.</p>
      </div>
      {refs && refs.candidates.length > 0 && (
        <section><h3>Inventory references <small>up to {refs.max}</small></h3>
          <div className="refs">{refs.candidates.map((r) => {
            const on = chosen.includes(r.id);
            return <button key={r.id} type="button" aria-pressed={on} title={r.description} onClick={() => setUseRefs(on ? chosen.filter((x) => x !== r.id) : [...chosen, r.id].slice(0, refs.max))}><img src={r.thumbUrl} alt="" /><small>{roleName(r.role)}</small>{on && <i><Icon name="check" size={13} /></i>}</button>;
          })}</div>
        </section>
      )}
      {err && <p className="note err" role="alert">{err}</p>}
      {preview && (
        <details className="more"><summary>What is sent</summary>
          <p>{preview.model} · {preview.versions.generation} · <code>{JSON.stringify(preview.generationConfig)}</code></p>
          {preview.views.map((v, i) => <PartList key={i} parts={v.parts} />)}
        </details>
      )}
    </Dialog>
  );
}

/** The model's check of one result: the exact request (built by the same server code that sends it) and its estimate. */
export function InspectDialog({ project, img, label, onClose, onSend }: { project: Project; img: Img; label: string; onClose: () => void; onSend: () => void }) {
  const [preview, setPreview] = useState<InspectionPreview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.send<InspectionPreview>("POST", `/api/studio/images/${img.id}/inspection-preview`, {}).then((p) => { if (live) setPreview(p); }).catch((e) => { if (live) setErr(msg(e, "The check could not be prepared.")); });
    return () => { live = false; };
  }, [img.id]);
  return (
    <Dialog title={`AI self-check: ${label}`} onClose={onClose}
      footer={<PaidFooter total={preview ? (preview.estimate.usd != null ? cost(preview.estimate.usd, rateOf(project)) : "No estimate") : "…"} note="estimated · 1 paid request" label="Run check" disabled={!preview} onClose={onClose} onSend={onSend} />}>
      {preview && (
        <div className="thumbs">{preview.parts.map((p, i) => {
          const u = p.sourceId ? project.sources.find((s) => s.id === p.sourceId)?.url : img.url ?? undefined;
          return (
            <figure key={i} title={p.label}>
              {p.role === "crop" && p.crop && img.width && img.height && u
                ? <span className="crop-thumb" style={{ backgroundImage: `url("${u}")`, backgroundSize: `${(img.width / p.crop.width) * 100}% ${(img.height / p.crop.height) * 100}%`, backgroundPosition: `${(p.crop.x / Math.max(1, img.width - p.crop.width)) * 100}% ${(p.crop.y / Math.max(1, img.height - p.crop.height)) * 100}%`, aspectRatio: `${p.crop.width} / ${p.crop.height}` }} />
                : u ? <img src={u} alt="" /> : null}
              <figcaption>{partName(p)}</figcaption>
            </figure>
          );
        })}</div>
      )}
      {preview?.cropsNote && <p className="note warn">{preview.cropsNote}</p>}
      {err && <p className="note err" role="alert">{err}</p>}
      {preview && <details className="more"><summary>What is sent</summary><p>{preview.model} · {preview.systemInstruction.version}</p><PartList parts={preview.parts} /><pre>{preview.prompt}</pre></details>}
    </Dialog>
  );
}

export function RegenerateDialog({ project, img, label, onClose, onSend }: { project: Project; img: Img; label: string; onClose: () => void; onSend: () => void }) {
  return (
    <Dialog title={`Regenerate ${label}?`} size="sm" onClose={onClose}
      footer={<PaidFooter total={img.estCostUsd ? `about ${cost(img.estCostUsd, rateOf(project))}` : "No estimate"} note="1 new generation call; unpriced inputs, thinking, taxes and exchange fees extra" label="Regenerate" disabled={false} onClose={onClose} onSend={onSend} />}>
      <p>Same original and output settings, using the current single-call prompt. The current version is kept. This is a new paid generation, without analysis, inspection or automatic retry.</p>
    </Dialog>
  );
}

/** Drag a rectangle; the crop is saved as a new lossless frame and the original stays unchanged. */
export function CropDialog({ src, onClose, onSave }: { src: Source; onClose: () => void; onSave: (r: { left: number; top: number; width: number; height: number }) => Promise<void> }) {
  const img = useRef<HTMLImageElement>(null);
  const [rect, setRect] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [drag, setDrag] = useState(false);
  const [saving, setSaving] = useState(false);
  const at = (e: PointerEvent) => {
    const b = img.current!.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (e.clientX - b.left) / b.width)), y: Math.min(1, Math.max(0, (e.clientY - b.top) / b.height)) };
  };
  const W = img.current?.naturalWidth ?? src.width ?? 0, H = img.current?.naturalHeight ?? src.height ?? 0;
  const px = rect ? { left: Math.round(Math.min(rect.x0, rect.x1) * W), top: Math.round(Math.min(rect.y0, rect.y1) * H), width: Math.round(Math.abs(rect.x1 - rect.x0) * W), height: Math.round(Math.abs(rect.y1 - rect.y0) * H) } : null;
  const ok = !!px && px.width >= 64 && px.height >= 64;
  return (
    <Dialog title="Crop to a new frame" sub="Drag around the whole piece" size="lg" onClose={onClose}
      footer={<>
        <div className="total"><small>{px ? `${px.width} × ${px.height} px${ok ? "" : " · at least 64 × 64"}` : ""}</small></div>
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" disabled={!ok || saving} onClick={() => { if (!px) return; setSaving(true); void onSave(px).finally(() => setSaving(false)); }}>{saving ? "Saving…" : "Save crop"}</button>
      </>}>
      <div className="crop" onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); const p = at(e); setRect({ x0: p.x, y0: p.y, x1: p.x, y1: p.y }); setDrag(true); }}
        onPointerMove={(e) => { if (!drag) return; const p = at(e); setRect((r) => (r ? { ...r, x1: p.x, y1: p.y } : r)); }} onPointerUp={() => setDrag(false)} onPointerCancel={() => setDrag(false)}>
        <img ref={img} src={src.url} alt={src.label ?? "Frame"} draggable={false} />
        {rect && <span style={{ left: `${Math.min(rect.x0, rect.x1) * 100}%`, top: `${Math.min(rect.y0, rect.y1) * 100}%`, width: `${Math.abs(rect.x1 - rect.x0) * 100}%`, height: `${Math.abs(rect.y1 - rect.y0) * 100}%` }} />}
      </div>
    </Dialog>
  );
}

/** More frames from the video: it stays on this device; only captured frames are uploaded. */
export function AddFramesDialog({ project, cfg, onClose, onSaved }: { project: Project; cfg: StudioConfig | null; onClose: () => void; onSaved: (p: Project) => void }) {
  const toast = useToast();
  const [url, setUrl] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const player = useRef<HTMLVideoElement>(null);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  const left = (cfg?.maxSources ?? 8) - project.sources.length;
  const next = `View ${project.sources.length + 1}`;
  const capture = async () => {
    const v = player.current;
    if (!v || v.readyState < 2) return toast.err("The video is still loading. Try again in a moment.");
    setBusy(true);
    try {
      v.pause();
      const c = await captureFrame(v);
      const time = Math.round(v.currentTime * 100) / 100;
      onSaved(await sendFiles<Project>(`/api/studio/projects/${project.id}/sources`, [{ blob: c.blob, name: "video-frame-01.png", label: label.trim() || next, time }]));
      toast.ok(`Frame at ${clock(time)} added`);
      setLabel("");
    } catch (e) { toast.err(msg(e, "That frame could not be saved.")); }
    setBusy(false);
  };
  return (
    <Dialog title="Add frames from a video" size="lg" onClose={onClose}
      footer={<>
        <div className="total"><small>{left} more can be added</small></div>
        <button type="button" className="btn" onClick={onClose}>Done</button>
        {url && <button type="button" className="btn primary" disabled={busy || left <= 0} onClick={() => void capture()}>{busy ? "Saving…" : "Add this frame"}</button>}
      </>}>
      {!url ? (
        <label className="drop small"><input type="file" className="sr" accept={VIDEO_PICKER} onChange={(e) => { const f = e.target.files?.[0]; if (f) setUrl(URL.createObjectURL(f)); }} /><span className="drop-icon"><Icon name="film" size={24} /></span><b>Choose the video</b></label>
      ) : (
        <>
          <div className="player"><video ref={player} src={url} controls muted playsInline preload="auto" /></div>
          <label className="field"><span>Name</span><input value={label} placeholder={next} maxLength={40} onChange={(e) => setLabel(e.target.value)} /></label>
        </>
      )}
    </Dialog>
  );
}

const COVER: Record<string, [string, Tone]> = { CLEAR: ["Clear", "ok"], CLARIFIED: ["From another view", "info"], NOT_VISIBLE: ["Not visible", "none"], INSUFFICIENT: ["Unclear", "warn"] };
const GATE: Record<string, [string, Tone]> = { READY: ["Ready", "ok"], UNCERTAIN: ["Uncertain", "warn"], INSUFFICIENT_SOURCE: ["Insufficient source", "bad"] };

/** What the analysis saw in a frame, region by region. */
export function AnalysisDrawer({ a, project, label, onZoom, onClose }: { a: Analysis; project: Project; label: string; onZoom: (url: string, label: string) => void; onClose: () => void }) {
  const [text, tone]: [string, Tone] = a.status === "ready" ? GATE[a.effectiveStatus ?? ""] ?? [a.effectiveStatus ?? "Unknown", "none"] : [a.status === "invalid" ? "Invalid" : a.status === "unknown" ? "Outcome unknown" : "Failed", "bad"];
  const thumb = (id: string) => { const p = a.parts?.find((x) => x.id === id); return p && partUrl(p, project.sources, a.references); };
  const paid = a.costFromUsageUsd ?? a.estCostUsd;
  return (
    <Drawer title={`Analysis: ${label}`} sub={<Badge tone={tone}>{text}</Badge>} onClose={onClose}>
      {a.blocker && <p className="note warn">{a.blocker}</p>}
      {a.error && a.status !== "ready" && <p className="note err">{a.error}</p>}
      {a.report && (
        <ul className="cover">{a.report.coverage.map((c, i) => {
          const [t, tn] = COVER[c.status] ?? [c.status, "none" as Tone];
          return (
            <li key={i}>
              <div><b>{c.region}</b><Badge tone={tn}>{t}</Badge></div>
              <p>{c.note}</p>
              {c.status === "CLARIFIED" && (
                <>
                  <div className="minis">{c.images.map((id) => { const u = thumb(id); return u ? <button key={id} type="button" onClick={() => onZoom(u, id)} aria-label={`Open ${id}`}><img src={u} alt="" /></button> : <span key={id}>{id}</span>; })}</div>
                  <p className="warn">Not verified for this view: {c.unverified && !/^none\.?$/i.test(c.unverified) ? c.unverified : "facet pattern, engraving and hidden surfaces"}.</p>
                </>
              )}
            </li>
          );
        })}</ul>
      )}
      {a.report && !/^none\.?$/i.test(a.report.ambiguities) && <section><h3>Ambiguities</h3><p>{a.report.ambiguities}</p></section>}
      {[...(a.report?.notes ?? []), ...a.problems].map((n) => <p key={n} className="note warn">{n}</p>)}
      {a.rawText && <details className="more"><summary>Full text</summary><pre>{a.rawText}</pre></details>}
      <p className="fine">{a.modelVersion ?? a.model} · {a.promptVersion}{paid != null ? ` · ${cost(paid, rateOf(project))}${a.costFromUsageUsd === null ? " estimated" : ""}` : ""}</p>
    </Drawer>
  );
}

/** Link to an inventory product (a person states it is the same piece), so its verified files can be references. */
export function ProductDialog({ project, onClose, onProject }: { project: Project; onClose: () => void; onProject: (p: Project) => void }) {
  const toast = useToast();
  const inv = project.inventory;
  const [q, setQ] = useState("");
  const [metal, setMetal] = useState(inv?.metal ?? "");
  const [hits, setHits] = useState<{ id: string; product_code: string; style: string | null; category: string; thumbUrl?: string | null }[]>([]);
  useEffect(() => {
    if (q.trim().length < 2) return setHits([]);
    const t = setTimeout(() => api.get<typeof hits>(`/api/inventory/products?q=${encodeURIComponent(q)}&limit=8`).then(setHits).catch(() => setHits([])), 200);
    return () => clearTimeout(t);
  }, [q]);
  const link = async (productId: string | null) => {
    try {
      onProject(await api.send<Project>("PUT", `/api/studio/projects/${project.id}/inventory`, { productId, confirm: productId !== null, metal: metal || null }));
      setQ("");
      toast.ok(productId ? "Product linked" : "Product unlinked");
    } catch (e) { toast.err(msg(e, "Could not link the product.")); }
  };
  return (
    <Dialog title="Inventory product" sub="Link only if it is this exact piece" size="sm" onClose={onClose}>
      {inv ? (
        <div className="linked">
          <div><b>{inv.productCode}</b><small>{inv.confirmedAt ? "Confirmed" : "Not confirmed"}{inv.metal ? ` · ${inv.metal} metal` : ""}</small></div>
          <Link className="btn" href={`/inventory?product=${inv.productId}`}>Open</Link>
          {!inv.confirmedAt && <button type="button" className="btn primary" onClick={() => void link(inv.productId)}>Same piece</button>}
          <button type="button" className="btn" onClick={() => void link(null)}>Unlink</button>
        </div>
      ) : (
        <>
          <div className="row"><b>Metal</b><select value={metal} onChange={(e) => setMetal(e.target.value)} aria-label="Metal of this piece"><option value="">Not set</option><option value="white">White</option><option value="yellow">Yellow</option><option value="rose">Rose</option><option value="two-tone">Two-tone</option></select></div>
          <label className="search"><Icon name="search" size={16} /><input type="search" placeholder="Product code" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search product code" /></label>
          <ul className="hits">{hits.map((h) => <li key={h.id}>{h.thumbUrl ? <img src={h.thumbUrl} alt="" /> : <span />}<div><b>{h.product_code}</b><small>{h.category}{h.style ? ` · ${h.style}` : ""}</small></div><button type="button" className="btn sm" onClick={() => void link(h.id)}>Same piece</button></li>)}</ul>
        </>
      )}
    </Dialog>
  );
}
