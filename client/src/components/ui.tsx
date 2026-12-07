// Shared controls of the app: toasts, dialog, side drawer, menu, segmented control, switch, badge.
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ApiError } from "../api.ts";
import { stillMotion } from "../fx/shader.ts";
import { Icon, type IconName } from "./Icon.tsx";

export const msg = (e: unknown, fallback = "Something went wrong.") => (e instanceof ApiError || e instanceof Error ? e.message : fallback);

// ---- toasts ------------------------------------------------------------------------------------------------

interface Toast { id: number; text: string; tone: "ok" | "err" }
interface Toaster { ok: (text: string) => void; err: (text: string) => void; clear: () => void }
const ToastContext = createContext<Toaster>({ ok: () => {}, err: () => {}, clear: () => {} });
export const useToast = () => useContext(ToastContext);

/** Confirmations leave by themselves; errors stay until they are closed. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [list, setList] = useState<Toast[]>([]);
  const next = useRef(1);
  const drop = useCallback((id: number) => setList((l) => l.filter((t) => t.id !== id)), []);
  const api = useMemo<Toaster>(() => {
    const add = (text: string, tone: Toast["tone"]) => {
      const id = next.current++;
      setList((l) => [...l.filter((t) => t.text !== text), { id, text, tone }].slice(-3));
      if (tone === "ok") setTimeout(() => drop(id), 2600);
    };
    return { ok: (t) => add(t, "ok"), err: (t) => add(t, "err"), clear: () => setList((l) => l.filter((t) => t.tone !== "err")) };
  }, [drop]);
  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="toasts">
        {list.map((t) => (
          <div key={t.id} className={`toast ${t.tone}`} role={t.tone === "err" ? "alert" : "status"}>
            <Icon name={t.tone === "ok" ? "check" : "warn"} size={16} /><span>{t.text}</span>
            {t.tone === "err" && <button type="button" className="icon-btn sm" onClick={() => drop(t.id)} aria-label="Dismiss"><Icon name="close" size={14} /></button>}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

// ---- dialog and drawer -----------------------------------------------------------------------------------

/** Escape closes only the topmost layer; focus moves in, stays in, and returns to where it was. */
const layers: symbol[] = [];
export const layerOpen = () => layers.length > 0;
export function useLayer(onClose: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const me = Symbol();
    layers.push(me);
    const before = document.activeElement as HTMLElement | null;
    if (!ref.current?.contains(document.activeElement)) ref.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (layers[layers.length - 1] !== me) return;
      if (e.key === "Escape") { e.preventDefault(); close.current(); }
      if (e.key !== "Tab" || !ref.current) return;
      const f = [...ref.current.querySelectorAll<HTMLElement>("a[href],button:not(:disabled),input:not(:disabled),select,textarea,summary,video,[tabindex='0']")].filter((x) => x.offsetParent !== null);
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1], at = document.activeElement;
      if (e.shiftKey && (at === first || at === ref.current)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", key);
    return () => { window.removeEventListener("keydown", key); layers.splice(layers.indexOf(me), 1); before?.focus?.(); };
  }, []);
  return ref;
}

interface LayerProps { title: string; sub?: ReactNode; size?: "sm" | "md" | "lg"; onClose: () => void; footer?: ReactNode; children: ReactNode }

function Layer({ kind, title, sub, size = "md", onClose, footer, children }: LayerProps & { kind: "dialog" | "drawer" }) {
  const ref = useLayer(onClose);
  const id = useId();
  return (
    <div className={`backdrop ${kind}`} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} className={`${kind}-box ${size}`} role="dialog" aria-modal="true" aria-labelledby={id} tabIndex={-1}>
        <header><div><h2 id={id}>{title}</h2>{sub && <p>{sub}</p>}</div><button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button></header>
        <div className="layer-body">{children}</div>
        {footer && <footer>{footer}</footer>}
      </div>
    </div>
  );
}
export const Dialog = (p: LayerProps) => <Layer kind="dialog" {...p} />;
export const Drawer = (p: LayerProps) => <Layer kind="drawer" {...p} />;

// ---- small controls --------------------------------------------------------------------------------------

/** Moves one highlight under the pressed or current child of a group, so a change of selection slides. */
export function useThumb<T extends HTMLElement>(value: string) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const on = el.querySelector<HTMLElement>("[aria-pressed='true'],[aria-current='page']");
      if (!on) return;
      el.style.setProperty("--x", `${on.offsetLeft}px`);
      el.style.setProperty("--w", `${on.offsetWidth}px`);
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(el);
    for (const c of el.children) ro.observe(c);
    return () => ro.disconnect();
  }, [value]);
  return ref;
}

/** A number that counts up to its value when it appears or changes. */
export function Count({ to }: { to: number }) {
  const [n, setN] = useState(() => (stillMotion() ? to : 0));
  const at = useRef(n);
  useEffect(() => {
    if (stillMotion()) return setN(to);
    const from = at.current, start = performance.now();
    let raf = requestAnimationFrame(function step(now) {
      const k = Math.min(1, (now - start) / 900);
      at.current = Math.round(from + (to - from) * (1 - (1 - k) ** 4));
      setN(at.current);
      if (k < 1) raf = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(raf);
  }, [to]);
  return <>{n.toLocaleString()}</>;
}

/** A button that opens a small panel (menu or details). The panel is in the browser's top layer, so no scrolling area
 *  cuts it off. Closes on outside click, scrolling the page, Escape, or choosing an item. */
export function Popover({ label, className = "btn", title, disabled, children }: { label: ReactNode; className?: string; title?: string; disabled?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const p = panel.current, b = btn.current?.getBoundingClientRect();
    if (!open || !p || !b) return;
    p.showPopover?.();
    const w = p.offsetWidth, h = p.offsetHeight, up = b.bottom + 8 + h > innerHeight - 8 && b.top > h + 16;
    p.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, b.left + b.width / 2 < innerWidth / 2 ? b.left : b.right - w))}px`;
    p.style.top = `${up ? b.top - h - 8 : b.bottom + 8}px`;
    p.classList.toggle("up", up);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const out = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopImmediatePropagation(); setOpen(false); btn.current?.focus(); } };
    const shift = (e: Event) => { if (!(e.target instanceof Node && panel.current?.contains(e.target))) setOpen(false); };
    window.addEventListener("mousedown", out);
    window.addEventListener("keydown", key, true);
    window.addEventListener("scroll", shift, true);
    window.addEventListener("resize", shift);
    return () => { window.removeEventListener("scroll", shift, true); window.removeEventListener("resize", shift); window.removeEventListener("mousedown", out); window.removeEventListener("keydown", key, true); };
  }, [open]);
  return (
    <div className="pop" ref={box}>
      <button ref={btn} type="button" className={className} title={title} aria-label={title} aria-expanded={open} disabled={disabled} onClick={() => setOpen((o) => !o)}>{label}</button>
      {open && <div ref={panel} popover="manual" className="pop-box" onClick={(e) => { if ((e.target as Element).closest("a,button")) setOpen(false); }}>{children}</div>}
    </div>
  );
}

export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: { id: T; label: string; icon?: IconName; title?: string }[]; onChange: (v: T) => void; label: string }) {
  const ref = useThumb<HTMLDivElement>(value);
  return (
    <div className="seg" role="group" aria-label={label} ref={ref}>
      {options.map((o) => <button key={o.id} type="button" aria-pressed={value === o.id} title={o.title} onClick={() => onChange(o.id)}>{o.icon && <Icon name={o.icon} size={16} />}<span>{o.label}</span></button>)}
    </div>
  );
}

export function Switch({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="switch">
      <span><b>{label}</b>{hint && <small>{hint}</small>}</span>
      <input type="checkbox" role="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

export type Tone = "ok" | "warn" | "bad" | "info" | "busy" | "none";
export const Badge = ({ tone, children }: { tone: Tone; children: ReactNode }) => <span className={`badge ${tone}`}>{tone === "busy" && <span className="spin" aria-hidden="true" />}{children}</span>;
export const Spinner = ({ label }: { label?: string }) => <div className="loading" role="status"><svg className="gem-line" viewBox="0 0 64 56" aria-hidden="true"><path d="M16 4h32l12 16-28 32L4 20z M4 20h56 M16 4l8 16 8-16 8 16 8-16 M24 20l8 32 8-32" pathLength="1" /><path d="M16 4h32l12 16-28 32L4 20z M4 20h56 M16 4l8 16 8-16 8 16 8-16 M24 20l8 32 8-32" pathLength="1" /></svg>{label ? <span>{label}</span> : <span className="sr">Loading</span>}</div>;

export function Empty({ icon, title, children }: { icon: IconName; title: string; children?: ReactNode }) {
  return <div className="empty"><span className="empty-icon"><Icon name={icon} size={26} /></span><b>{title}</b>{children}</div>;
}
