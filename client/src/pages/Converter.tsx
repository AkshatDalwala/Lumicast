// The converter: add 1–4 photos → choose detail → create → watch progress → view and download.
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { api, ApiError, duration, isActive, uploadConversion, type AppConfig, type Conversion, type Detail } from "../api.ts";
import { SiteHeader } from "../components/SiteHeader.tsx";
import { Room } from "../components/Room.tsx";

// The 3D engine is large, so it loads only when a model is shown.
const Viewer = lazy(() => import("../components/Viewer.tsx").then((m) => ({ default: m.Viewer })));

interface Photo { file: File; url: string; id: string }
const MAX = 4;
const ACCEPT = ["image/jpeg", "image/png", "image/webp"];

let photoSeq = 0;

export function Converter() {
  const [cfg, setCfg] = useState<AppConfig | null>(null);
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [detail, setDetail] = useState<Detail>("high");
  const [current, setCurrent] = useState<Conversion | null>(null);
  const [upload, setUpload] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [orbit, setOrbit] = useState<{ key: string; n: number } | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const loadConfig = useCallback(() => api.get<AppConfig>("/api/config").then(setCfg).catch(() => setCfg(null)), []);

  // Initial load: config, and ?id= when a model is opened from the Gallery or a shared link.
  useEffect(() => {
    void loadConfig();
    const id = new URLSearchParams(location.search).get("id");
    if (id) api.get<Conversion>(`/api/conversions/${id}`).then(setCurrent).catch((e) => setError(e instanceof ApiError ? e.message : "Could not open that model."));
  }, [loadConfig]);

  // Follow the active conversion until it finishes and all its formats are saved.
  const activeId = current && (isActive(current.status) || current.filesPending) ? current.id : null;
  useEffect(() => {
    if (!activeId) return;
    const t = setInterval(() => {
      api.get<Conversion>(`/api/conversions/${activeId}`).then((c) => {
        setCurrent((cur) => (cur?.id === c.id ? c : cur));
        if (!isActive(c.status) && !c.filesPending) void loadConfig();
      }).catch(() => {});
    }, 2000);
    return () => clearInterval(t);
  }, [activeId, loadConfig]);

  // Revoke preview URLs on unmount.
  const photosRef = useRef(photos);
  photosRef.current = photos;
  useEffect(() => () => photosRef.current.forEach((p) => URL.revokeObjectURL(p.url)), []);

  const addFiles = (list: FileList | File[]) => {
    setError(null);
    const incoming = Array.from(list);
    const bad = incoming.find((f) => !ACCEPT.includes(f.type));
    if (bad) setError(`“${bad.name}” is not a JPG, PNG or WebP photo.`);
    const big = incoming.find((f) => f.size > 20 * 1024 * 1024);
    if (big) setError(`“${big.name}” is larger than 20 MB.`);
    const ok = incoming.filter((f) => ACCEPT.includes(f.type) && f.size <= 20 * 1024 * 1024);
    setPhotos((cur) => {
      const room = MAX - cur.length;
      if (ok.length > room) setError(`Up to ${MAX} photos per model. Only the first ${Math.max(0, room)} were added.`);
      return [...cur, ...ok.slice(0, Math.max(0, room)).map((file) => ({ file, url: URL.createObjectURL(file), id: `p${++photoSeq}` }))];
    });
    if (current && !isActive(current.status)) selectConversion(null);
  };
  const removePhoto = (id: string) => setPhotos((cur) => {
    const p = cur.find((x) => x.id === id);
    if (p) URL.revokeObjectURL(p.url);
    return cur.filter((x) => x.id !== id);
  });
  const makeFront = (id: string) => setPhotos((cur) => [...cur.filter((x) => x.id === id), ...cur.filter((x) => x.id !== id)]);

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  };

  const selectConversion = (c: Conversion | null) => {
    setCurrent(c);
    const url = new URL(location.href);
    if (c) url.searchParams.set("id", c.id); else url.searchParams.delete("id");
    history.replaceState(null, "", url);
  };

  const create = async () => {
    if (!photos.length || upload !== null) return;
    setError(null);
    setUpload(0);
    try {
      const c = await uploadConversion(photos.map((p) => p.file), detail, setUpload);
      selectConversion(c);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "The upload failed. Try again.");
    } finally {
      setUpload(null);
      void loadConfig();
    }
  };

  const startOver = () => {
    photos.forEach((p) => URL.revokeObjectURL(p.url));
    setPhotos([]);
    setError(null);
    selectConversion(null);
  };

  const busy = upload !== null || (current !== null && isActive(current.status));
  const blocked = !cfg?.ready || cfg.remainingToday <= 0;

  const canExport = current?.status === "ready";
  const scrollToExport = () => document.getElementById("export")?.scrollIntoView({ behavior: "smooth", block: "center" });

  return (
    <div className="page studio">
      <SiteHeader active="studio" canExport={canExport} onExport={scrollToExport}>
        {(current || photos.length > 0) && (
          <button type="button" className="btn ghost xs" onClick={startOver} disabled={upload !== null}>
            New model
          </button>
        )}
      </SiteHeader>

      <main className="workspace">
        {/* Left Panel: Multi-Photo Upload & CAD Settings */}
        <section className="panel" aria-label="Jewelry multi-photo upload">
          <h2 className="panel-title">Jewelry multi-photo upload</h2>

          {/* Four photo slots in a 2 x 2 grid: 1 = front view, 2-4 = extra angles. The next free slot adds photos. */}
          <div
            className={`photo-grid ${dragging ? "drag" : ""}`}
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
          >
            {Array.from({ length: MAX }, (_, i) => {
              const p = photos[i];
              if (p) {
                return (
                  <figure key={p.id} className={`thumb ${i === 0 ? "front" : ""}`}>
                    <img src={p.url} alt={i === 0 ? "Front photo" : `Angle photo ${i}`} />
                    <figcaption>{i === 0 ? "Front" : `Angle ${i}`}</figcaption>
                    {!busy && (
                      <div className="thumb-actions">
                        {i > 0 && <button type="button" onClick={() => makeFront(p.id)} title="Make front view">★</button>}
                        <button type="button" className="x" onClick={() => removePhoto(p.id)} aria-label={`Remove photo ${i + 1}`}>×</button>
                      </div>
                    )}
                  </figure>
                );
              }
              const next = i === photos.length;
              return (
                <button
                  key={`slot-${i}`}
                  type="button"
                  className={`slot ${next ? "next" : ""}`}
                  onClick={() => input.current?.click()}
                  disabled={busy}
                  title={i === 0 ? "Add the front photo" : "Add an angle photo"}
                >
                  {next && <span className="plus" aria-hidden="true">+</span>}
                  <span>{i === 0 ? "Front photo" : "Angle photo"}</span>
                </button>
              );
            })}
            <input
              ref={input}
              type="file"
              accept={ACCEPT.join(",")}
              multiple
              hidden
              onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ""; }}
            />
          </div>

          {/* Quality/Detail Selector Pill Buttons */}
          <div className="detail-pill-group" role="radiogroup" aria-label="CAD Mesh Detail">
            <button
              type="button"
              className={`detail-pill ${detail === "standard" ? "active" : ""}`}
              onClick={() => setDetail("standard")}
              disabled={busy}
            >
              Standard
            </button>
            <button
              type="button"
              className={`detail-pill ${detail === "high" ? "active" : ""}`}
              onClick={() => setDetail("high")}
              disabled={busy || !cfg?.highDetail}
            >
              High Detail
            </button>
          </div>

          {cfg?.ready && cfg.remainingToday <= 0 && <div className="note warn">Today's limit of {cfg.dailyLimit} models is reached.</div>}
          {error && <div className="note error" role="alert">{error}</div>}

          {/* Primary CAD Creation Action */}
          <button
            type="button"
            className="btn-create-cad"
            onClick={() => void create()}
            disabled={!photos.length || busy || blocked}
          >
            {upload !== null ? `Uploading ${Math.round(upload * 100)}%` : busy ? "Creating 3D CAD Model…" : "Create 3D CAD Model"}
          </button>
        </section>

        {/* Right: 3D view, with the download links below it */}
        <section className="stage-col" aria-label="3D model">
          <Stage
            current={current}
            upload={upload}
            preview={photos[0]?.url}
            onRetry={() => void create()}
            canRetry={photos.length > 0 && !blocked}
            onStartOver={startOver}
            orbit={orbit}
          />
          {current?.status === "ready" && (
            <div className="view-row" role="group" aria-label="Camera view">
              <span>View</span>
              {[["front", "Front"], ["back", "Back"], ["side", "Side"], ["top", "Top"], ["reset", "Perspective / reset"]].map(([k, t]) => (
                <button key={k} type="button" className="export-pill" onClick={() => setOrbit((o) => ({ key: k, n: (o?.n ?? 0) + 1 }))}>{t}</button>
              ))}
            </div>
          )}
          {current?.status === "ready" && <Downloads c={current} />}
        </section>
      </main>

    </div>
  );
}

const STEPS = [
  { key: "upload", label: "Uploading photos" },
  { key: "queued", label: "Waiting in queue" },
  { key: "generating", label: "Building CAD mesh" },
  { key: "saving", label: "Saving model files" },
];

function Stage({ current, upload, preview, onRetry, canRetry, onStartOver, orbit }: {
  orbit: { key: string; n: number } | null;
  current: Conversion | null; upload: number | null; preview?: string; onRetry: () => void; canRetry: boolean; onStartOver: () => void;
}) {
  const [now, setNow] = useState(Date.now());
  const working = upload !== null || (current && isActive(current.status));

  useEffect(() => {
    if (!working) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [working]);

  if (current?.status === "ready" && current.downloads.glb) {
    return (
      <div className="stage">
        <Room />
        <Suspense fallback={<div className="viewer"><div className="viewer-loading">Loading 3D CAD viewer…</div></div>}>
          <Viewer src={current.downloads.glb} poster={current.thumbnail} name={current.name} orbit={orbit} />
        </Suspense>
      </div>
    );
  }

  if (working) {
    const step = upload !== null ? 0 : current!.status === "submitting" ? 0 : current!.status === "queued" ? 1 : current!.status === "generating" ? 2 : 3;
    const pct = upload !== null ? Math.round(upload * 100) : current!.status === "generating" ? current!.progress : current!.status === "saving" ? 100 : 0;
    const bg = current?.inputs[0] ?? preview;
    const r = 52, circ = 2 * Math.PI * r;
    return (
      <div className="stage working">
        <Room />
        {bg && <img className="stage-blur" src={bg} alt="" />}
        <div className="progress-card" aria-live="polite">
          <div className="ring">
            <svg viewBox="0 0 120 120" aria-hidden="true">
              <circle cx="60" cy="60" r={r} className="track" />
              <circle cx="60" cy="60" r={r} className={`fill ${step === 1 ? "indeterminate" : ""}`} strokeDasharray={circ} strokeDashoffset={step === 1 ? circ * 0.75 : circ * (1 - pct / 100)} />
            </svg>
            <div className="ring-label">
              {step === 1 ? <span className="ring-small">In queue</span> : <><b>{pct}</b><span>%</span></>}
            </div>
          </div>
          <ol className="steps">
            {STEPS.map((s, i) => (
              <li key={s.key} className={i < step ? "done" : i === step ? "now" : ""}>
                <i aria-hidden="true">{i < step ? "✓" : ""}</i>
                {s.label}
                {i === 1 && i === step && current?.queuePosition ? <em> ({current.queuePosition} ahead)</em> : null}
              </li>
            ))}
          </ol>
          {current && <p className="elapsed">Elapsed {duration(now - current.createdAt)}. You can leave this page; CAD model keeps building.</p>}
        </div>
      </div>
    );
  }

  if (current && (current.status === "failed" || current.status === "unknown")) {
    return (
      <div className="stage empty">
        <Room />
        <div className="stage-message">
          <span className={`big-icon ${current.status === "failed" ? "err" : "warn"}`}>!</span>
          <h2>{current.status === "failed" ? "This CAD model could not be created" : "Result unknown"}</h2>
          <p>{current.error}</p>
          <div className="row">
            {canRetry && current.status === "failed" && <button type="button" className="btn primary" onClick={onRetry}>Try again with these photos</button>}
            <button type="button" className="btn ghost-dark" onClick={onStartOver}>Start over</button>
          </div>
        </div>
      </div>
    );
  }

  // Nothing yet: the empty room, ready for the model.
  return (
    <div className="stage empty">
      <Room />
    </div>
  );
}

const DOWNLOADS: [keyof Conversion["downloads"], string, string][] = [
  ["glb", "GLB", "3D model for web viewers and most 3D apps"],
  ["3dm", "3DM", "Rhino file for jewelry CAD"],
];

function Downloads({ c }: { c: Conversion }) {
  return (
    <nav id="export" className="download-row" aria-label="Download the CAD model">
      <span>Download</span>
      {DOWNLOADS.map(([f, label, hint]) =>
        c.downloads[f] ? (
          <a key={f} className="export-pill" href={`${c.downloads[f]}?download`} download title={hint}>{label}</a>
        ) : c.filesPending ? (
          <span key={f} className="export-pill pending" title="Still being prepared; it appears here when ready">{label} preparing…</span>
        ) : null,
      )}
    </nav>
  );
}
