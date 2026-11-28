// Gallery: every converted model. Opening one shows it in the Studio's 3D area (/?id=…).
// Each card has a ⋯ menu: open, download a format, rename, copy link, rebuild from the same photos, delete.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { api, ApiError, isActive, STATUS_LABEL, timeAgo, type AppConfig, type Conversion, type Detail } from "../api.ts";
import { SiteHeader } from "../components/SiteHeader.tsx";

const FORMATS: [keyof Conversion["downloads"], string][] = [["glb", "GLB"], ["3dm", "3DM"]];
const building = (c: Conversion) => c.status === "submitting" || c.status === "queued" || c.status === "generating";
const message = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);

type Tab = "models" | "images";
interface ImageProject { id: string; name: string; createdAt: number; thumbnail: string | null; images: number }

type Dialog = { kind: "rebuild"; item: Conversion } | { kind: "delete"; item: Conversion } | null;

export function Gallery() {
  const [items, setItems] = useState<Conversion[] | null>(null);
  const [cfg, setCfg] = useState<AppConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [tab, setTabState] = useState<Tab>(() => (new URLSearchParams(location.search).get("tab") === "images" ? "images" : "models"));
  const setTab = (t: Tab) => {
    setTabState(t);
    setQuery("");
    const url = new URL(location.href);
    if (t === "images") url.searchParams.set("tab", "images"); else url.searchParams.delete("tab");
    history.replaceState(null, "", url);
  };
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [toast, setToast] = useState<string | null>(null);

  const load = useCallback(() => api.get<Conversion[]>("/api/gallery").then((list) => { setItems(list); setError(null); })
    .catch((e) => setError(message(e, "Could not load the gallery."))), []);

  useEffect(() => {
    void load();
    api.get<AppConfig>("/api/config").then(setCfg).catch(() => {});
    // Keep models that are still building up to date.
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [load]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(t);
  }, [toast]);

  const visible = useMemo(
    () => (items ?? []).filter((c) => !query || c.name.toLowerCase().includes(query.trim().toLowerCase())),
    [items, query],
  );

  const replace = (c: Conversion) => setItems((list) => list?.map((x) => (x.id === c.id ? c : x)) ?? null);

  const rename = async (c: Conversion, name: string) => {
    setRenaming(null);
    const clean = name.replace(/\s+/g, " ").trim();
    if (!clean || clean === c.name) return;
    try {
      replace(await api.send<Conversion>("PATCH", `/api/conversions/${c.id}`, { name: clean }));
      setToast("Renamed");
    } catch (e) {
      setToast(message(e, "Could not rename this model."));
    }
  };

  const copyLink = async (c: Conversion) => {
    const link = `${location.origin}/?id=${c.id}`;
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      // Clipboard API needs a secure context (not available over plain http on the LAN): fall back to a hidden field.
      const t = document.createElement("textarea");
      t.value = link;
      t.style.position = "fixed";
      t.style.opacity = "0";
      document.body.appendChild(t);
      t.select();
      document.execCommand("copy");
      t.remove();
    }
    setToast("Link copied");
  };

  return (
    <div className="page">
      <SiteHeader active="gallery" />

      <main className="gallery">
        <div className="gallery-head">
          <h1>Gallery</h1>
          <div className="gallery-tabs" role="tablist" aria-label="Gallery section">
            <button type="button" role="tab" aria-selected={tab === "models"} className={tab === "models" ? "on" : ""} onClick={() => setTab("models")}>3D models</button>
            <button type="button" role="tab" aria-selected={tab === "images"} className={tab === "images" ? "on" : ""} onClick={() => setTab("images")}>Images</button>
          </div>
          {(tab === "images" || (items && items.length > 0)) && (
            <input type="search" className="gallery-search" placeholder="Search by name" value={query} onChange={(e) => setQuery(e.target.value)} aria-label={tab === "images" ? "Search images" : "Search models"} />
          )}
        </div>

        {tab === "models" && error && <div className="note error" role="alert">{error}</div>}

        {tab === "images" ? <ImageProjects query={query} /> : items === null && !error ? (
          <div className="gallery-empty"><div className="spinner" aria-label="Loading" /></div>
        ) : items && items.length === 0 ? (
          <div className="gallery-empty">
            <p>No CAD models yet.</p>
            <a className="btn primary" href="/">Create your first model</a>
          </div>
        ) : visible.length === 0 && items ? (
          <div className="gallery-empty"><p>No models match “{query}”.</p></div>
        ) : (
          <ul className="gallery-grid">
            {visible.map((c) => (
              <li key={c.id} className="gallery-item">
                <a className="gallery-card" href={`/?id=${c.id}`} title={`Open ${c.name} in the Studio`}>
                  <span className="gallery-img">
                    {c.thumbnail ? <img src={c.thumbnail} alt="" loading="lazy" /> : null}
                  </span>
                  <span className="gallery-meta">
                    {renaming === c.id ? <span className="gallery-name-spacer" /> : <b>{c.name}</b>}
                    <span>
                      <i className={`dot ${c.status}`} />
                      {isActive(c.status) ? STATUS_LABEL[c.status] : c.options.detail === "high" ? "High detail" : "Standard"}
                      {" · "}
                      {timeAgo(c.createdAt)}
                    </span>
                  </span>
                </a>

                {renaming === c.id && <RenameField c={c} onDone={(name) => void rename(c, name)} onCancel={() => setRenaming(null)} />}

                <CardMenu
                  c={c}
                  open={menuFor === c.id}
                  onToggle={(open) => setMenuFor(open ? c.id : null)}
                  onRename={() => setRenaming(c.id)}
                  onCopy={() => void copyLink(c)}
                  onRebuild={() => setDialog({ kind: "rebuild", item: c })}
                  onDelete={() => setDialog({ kind: "delete", item: c })}
                />
              </li>
            ))}
          </ul>
        )}
      </main>

      {dialog?.kind === "rebuild" && (
        <RebuildDialog c={dialog.item} cfg={cfg} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === "delete" && (
        <DeleteDialog
          c={dialog.item}
          onClose={() => setDialog(null)}
          onDeleted={() => {
            setItems((list) => list?.filter((x) => x.id !== dialog.item.id) ?? null);
            setDialog(null);
            setToast("Model deleted");
          }}
        />
      )}

      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  );
}

function RenameField({ c, onDone, onCancel }: { c: Conversion; onDone: (name: string) => void; onCancel: () => void }) {
  const [value, setValue] = useState(c.name);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Enter") onDone(value);
    if (e.key === "Escape") onCancel();
  };
  return (
    <input
      ref={ref}
      className="gallery-rename"
      value={value}
      maxLength={80}
      aria-label="New name"
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={onKey}
      onBlur={() => onDone(value)}
    />
  );
}

/** The Images tab: every studio-image project; opening one shows its images on the Studio images page. */
function ImageProjects({ query }: { query: string }) {
  const [list, setList] = useState<ImageProject[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    api.get<ImageProject[]>("/api/studio/projects").then(setList).catch(() => setFailed(true));
  }, []);
  if (failed) return <div className="note error" role="alert">Could not load the images.</div>;
  if (!list) return <div className="gallery-empty"><div className="spinner" aria-label="Loading" /></div>;
  if (!list.length) {
    return (
      <div className="gallery-empty">
        <p>No studio images yet.</p>
        <a className="btn primary" href="/images">Generate your first images</a>
      </div>
    );
  }
  const q = query.trim().toLowerCase();
  const visible = list.filter((p) => !q || p.name.toLowerCase().includes(q));
  if (!visible.length) return <div className="gallery-empty"><p>No images match “{query}”.</p></div>;
  return (
    <ul className="gallery-grid">
      {visible.map((p) => (
        <li key={p.id} className="gallery-item">
          <a className="gallery-card" href={`/images?project=${p.id}`} title={`Open the images of ${p.name}`}>
            <span className="gallery-img white">{p.thumbnail ? <img src={p.thumbnail} alt="" loading="lazy" /> : null}</span>
            <span className="gallery-meta">
              <b>{p.name}</b>
              <span>{p.images === 0 ? "No images yet" : `${p.images} image${p.images === 1 ? "" : "s"}`}{" · "}{timeAgo(p.createdAt)}</span>
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

function CardMenu({ c, open, onToggle, onRename, onCopy, onRebuild, onDelete }: {
  c: Conversion;
  open: boolean;
  onToggle: (open: boolean) => void;
  onRename: () => void;
  onCopy: () => void;
  onRebuild: () => void;
  onDelete: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);

  // Close on a click outside the menu or on Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) onToggle(false); };
    const onEsc = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape") onToggle(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onEsc);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onEsc); };
  }, [open, onToggle]);

  const pick = (fn: () => void) => () => { onToggle(false); fn(); };
  const formats = FORMATS.filter(([f]) => c.downloads[f]);
  const isBuilding = building(c);

  return (
    <div className="card-menu" ref={box}>
      <button
        type="button"
        className="card-menu-btn"
        aria-label={`More actions for ${c.name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => onToggle(!open)}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="19" cy="12" r="2" /></svg>
      </button>
      {open && (
        <div className="card-menu-list" role="menu">
          <a role="menuitem" href={`/?id=${c.id}`}>Open in Studio</a>
          <a role="menuitem" href={`/images?from=${c.id}`}>Make studio images</a>
          {formats.length > 0 && (
            <>
              <div className="card-menu-sep" />
              <div className="card-menu-label">Download</div>
              <div className="card-menu-formats">
                {formats.map(([f, label]) => (
                  <a key={f} role="menuitem" href={`${c.downloads[f]}?download`} download onClick={() => onToggle(false)}>{label}</a>
                ))}
              </div>
              {c.filesPending && <div className="card-menu-note">The 3DM file is still being prepared</div>}
            </>
          )}
          <div className="card-menu-sep" />
          <button type="button" role="menuitem" onClick={pick(onRename)}>Rename</button>
          <button type="button" role="menuitem" onClick={pick(onCopy)}>Copy link</button>
          <button type="button" role="menuitem" onClick={pick(onRebuild)} disabled={isBuilding} title={isBuilding ? "Wait until this model is ready" : undefined}>
            Rebuild from photos…
          </button>
          <div className="card-menu-sep" />
          <button type="button" role="menuitem" className="danger" onClick={pick(onDelete)} disabled={isBuilding} title={isBuilding ? "Wait until this model is ready" : undefined}>
            Delete
          </button>
        </div>
      )}
    </div>
  );
}

function Modal({ title, children, onClose }: { title: string; children: React.ReactNode; onClose: () => void }) {
  useEffect(() => {
    const onEsc = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onEsc);
    return () => document.removeEventListener("keydown", onEsc);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}

function RebuildDialog({ c, cfg, onClose }: { c: Conversion; cfg: AppConfig | null; onClose: () => void }) {
  const [detail, setDetail] = useState<Detail>(c.options.detail);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cost = cfg ? cfg.credits[cfg.highDetail ? detail : "standard"] : null;
  const blocked = cfg !== null && (!cfg.ready || cfg.remainingToday <= 0);

  const rebuild = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await api.send<Conversion>("POST", `/api/conversions/${c.id}/rebuild`, { detail });
      // Follow the new model's progress in the Studio.
      location.href = `/?id=${next.id}`;
    } catch (e) {
      setError(message(e, "Could not start the rebuild."));
      setBusy(false);
    }
  };

  return (
    <Modal title={`Rebuild “${c.name}”`} onClose={onClose}>
      <p>Creates a new model from the same {c.imageCount > 1 ? `${c.imageCount} photos` : "photo"}. The current model stays in the Gallery.</p>
      <div className="detail-pill-group" role="radiogroup" aria-label="Detail">
        {(["standard", "high"] as Detail[]).map((d) => (
          <button
            key={d}
            type="button"
            role="radio"
            aria-checked={detail === d}
            className={`detail-pill ${detail === d ? "active" : ""}`}
            onClick={() => setDetail(d)}
            disabled={busy || (d === "high" && cfg !== null && !cfg.highDetail)}
          >
            {d === "high" ? "High Detail" : "Standard"}
          </button>
        ))}
      </div>
      {cfg && !cfg.ready && <div className="note warn">The converter is not set up on the server yet.</div>}
      {cfg?.ready && cfg.remainingToday <= 0 && <div className="note warn">Today's limit of {cfg.dailyLimit} models is reached.</div>}
      {error && <div className="note error" role="alert">{error}</div>}
      <div className="modal-actions">
        <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="btn primary" onClick={() => void rebuild()} disabled={busy || blocked}>
          {busy ? "Starting…" : cost !== null ? `Rebuild · about ${cost} credits` : "Rebuild"}
        </button>
      </div>
    </Modal>
  );
}

function DeleteDialog({ c, onClose, onDeleted }: { c: Conversion; onClose: () => void; onDeleted: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const del = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.send("DELETE", `/api/conversions/${c.id}`);
      onDeleted();
    } catch (e) {
      setError(message(e, "Could not delete this model."));
      setBusy(false);
    }
  };
  return (
    <Modal title={`Delete “${c.name}”?`} onClose={onClose}>
      <p>This removes the model, its photos and its files (GLB and 3DM). It can't be undone.</p>
      {error && <div className="note error" role="alert">{error}</div>}
      <div className="modal-actions">
        <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>Keep it</button>
        <button type="button" className="btn danger" onClick={() => void del()} disabled={busy}>{busy ? "Deleting…" : "Delete model"}</button>
      </div>
    </Modal>
  );
}
