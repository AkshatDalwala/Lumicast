// Full-size viewer: always the stored full-resolution file. Fit / 100% (one image pixel per CSS pixel) / 200%, scroll or
// drag to pan, double-click to switch. Two images are shown side by side at the same scale and pan together.
import { useEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon.tsx";
import { Segmented, useLayer } from "../components/ui.tsx";
import { displaySize, enlargedNote, scaleLabel, ZOOM_MODES, zoomScale, type Size, type ZoomMode } from "../zoom.ts";

export interface Shot { url: string; label: string }

export function FullSize({ images, onClose }: { images: Shot[]; onClose: () => void }) {
  const [mode, setMode] = useState<ZoomMode>("fit");
  const ref = useLayer(onClose);
  const panes = useRef<(HTMLDivElement | null)[]>([]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "f" || e.key === "0") setMode("fit"); else if (e.key === "1") setMode("100"); else if (e.key === "2") setMode("200"); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  // The other pane follows to the same relative position.
  const follow = (from: HTMLDivElement) => {
    const rx = from.scrollLeft / Math.max(1, from.scrollWidth - from.clientWidth), ry = from.scrollTop / Math.max(1, from.scrollHeight - from.clientHeight);
    for (const el of panes.current) if (el && el !== from) {
      const l = Math.round(rx * (el.scrollWidth - el.clientWidth)), t = Math.round(ry * (el.scrollHeight - el.clientHeight));
      if (Math.abs(el.scrollLeft - l) > 2) el.scrollLeft = l;
      if (Math.abs(el.scrollTop - t) > 2) el.scrollTop = t;
    }
  };
  return (
    <div ref={ref} className="viewer" role="dialog" aria-modal="true" aria-label="Full-size view" tabIndex={-1}>
      <header>
        <Segmented label="Zoom" value={mode} options={ZOOM_MODES.map((z) => ({ id: z.mode, label: z.label, title: z.title }))} onChange={setMode} />
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close viewer"><Icon name="close" /></button>
      </header>
      <div className={`viewer-panes n${Math.min(2, images.length)}`}>
        {images.slice(0, 2).map((im, i) => <Pane key={im.url + i} {...im} mode={mode} active={(el) => { panes.current[i] = el; }} onPan={follow} onToggle={() => setMode((m) => (m === "fit" ? "100" : "fit"))} />)}
      </div>
    </div>
  );
}

function Pane({ url, label, mode, active, onPan, onToggle }: Shot & { mode: ZoomMode; active: (el: HTMLDivElement | null) => void; onPan: (el: HTMLDivElement) => void; onToggle: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState<Size>({ w: 0, h: 0 });
  const [area, setArea] = useState<Size>({ w: 0, h: 0 });
  const drag = useRef<{ x: number; y: number; l: number; t: number } | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    active(el);
    const ro = new ResizeObserver(() => setArea({ w: el.clientWidth - 2, h: el.clientHeight - 2 }));
    ro.observe(el);
    return () => { ro.disconnect(); active(null); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const scale = zoomScale(mode, natural, area);
  const shown = displaySize(scale, natural);
  return (
    <figure>
      <div ref={box} className={`viewer-scroll ${mode}`} tabIndex={0} aria-label={`${label}: scroll or drag to pan`} onScroll={(e) => onPan(e.currentTarget)} onDoubleClick={onToggle}
        onPointerDown={(e) => { const el = box.current!; drag.current = { x: e.clientX, y: e.clientY, l: el.scrollLeft, t: el.scrollTop }; el.setPointerCapture(e.pointerId); }}
        onPointerMove={(e) => { const d = drag.current, el = box.current; if (d && el) { el.scrollLeft = d.l - (e.clientX - d.x); el.scrollTop = d.t - (e.clientY - d.y); } }}
        onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }}>
        <img src={url} alt={label} draggable={false} onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })} style={natural.w ? { width: shown.w, height: shown.h } : undefined} />
      </div>
      <figcaption><b>{label}</b>{natural.w > 0 && <span>{natural.w} × {natural.h} · {scaleLabel(scale)}</span>}{enlargedNote(scale) && <span className="warn">{enlargedNote(scale)}</span>}</figcaption>
    </figure>
  );
}
