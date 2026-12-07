// Inventory reference library: the curated concepts imported from the inventory archive. Browse products, confirm which
// files show them, approve references and correct metadata. Everything here is local; nothing is sent to Gemini.
import { useCallback, useEffect, useState, type CSSProperties } from "react";
import { api } from "../api.ts";
import { Icon } from "../components/Icon.tsx";
import { CardSkeletons } from "../components/ProjectCard.tsx";
import { Shell } from "../components/Shell.tsx";
import { Badge, Count, Drawer, Empty, msg, Popover, Segmented, Spinner, Switch, useToast, type Tone } from "../components/ui.tsx";
import { navigate, useLocation } from "../router.tsx";
import { FullSize, type Shot } from "../studio/FullSize.tsx";

const CATS = ["ring", "earring", "bracelet", "necklace", "pendant", "chain", "other", "unknown"];
const TAGS = ["clasp", "lock", "safety-catch", "hinge", "chain-link", "connector", "repeating-pattern", "bail", "pendant-body", "prong", "bezel", "basket", "gallery", "post", "earring-backing", "ring-shank", "shoulders", "stone-arrangement", "enamel", "decorative-finish"];
const LINK: Record<string, [string, Tone]> = { verified: ["Confirmed", "ok"], suggested: ["Suggested", "warn"], unknown: ["Unknown", "none"], rejected: ["Rejected", "bad"] };
const SOURCE: Record<string, string> = { "product-metadata": "Product metadata", human: "Confirmed by a person", "model-naming": "From model naming (hint)", "machine-suggestion": "Machine suggestion" };
const title = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).replace(/-/g, " ");

interface Summary { products: number; images: number; models: number; unrenderable: number; renders: number; verified_links: number; suggested_links: number; approved: number; maxReferences: number; imports: { id: string; status: string; counts: Record<string, number>; error: string | null; started_at: string }[] }
interface ProductRow { id: string; product_code: string; category: string; style: string | null; images: number; models: number; verified: number; suggested: number; thumbUrl: string | null }
interface Asset {
  id: string; kind: "image" | "model"; bytes: number; width: number | null; height: number | null; storage: string; original_name: string;
  analysis: any; validation: any; capture_kind: string; reflection: string; reference_status: string; presentation_example: boolean;
  link_status: string; evidence: { source: string; detail: string }[]; metal_hint: string | null; view_hint: string | null;
  thumbUrl: string | null; fileUrl: string | null; downloadUrl: string | null;
}
interface Render { id: string; model_id: string; view: string; mode: string; recipe: any; url: string; thumbUrl: string }
interface Product { id: string; product_code: string; design_code: string | null; category: string; category_source: string; style: string | null; folders: string[]; metadata: any; assets: Asset[]; renders: Render[]; tags: { id: string; tag: string; source: string; detail: string }[]; modelsAppUrl: string }

export function Inventory() {
  const toast = useToast();
  const open = useLocation().searchParams.get("product");
  const [sum, setSum] = useState<Summary | null>(null);
  const [list, setList] = useState<ProductRow[] | null>(null);
  const [q, setQ] = useState("");
  const [cat, setCat] = useState("");
  const load = useCallback(() => {
    api.get<Summary>("/api/inventory/summary").then(setSum).catch((e) => toast.err(msg(e)));
    api.get<ProductRow[]>(`/api/inventory/products?q=${encodeURIComponent(q)}&category=${cat}`).then(setList).catch((e) => toast.err(msg(e)));
  }, [q, cat, toast]);
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);
  const last = sum?.imports[0];
  return (
    <Shell active="inventory" actions={sum && (
      <Popover label={<><Icon name="info" size={16} />Library</>}>
        <dl className="facts">
          <div><dt>Images</dt><dd>{sum.images}</dd></div>
          <div><dt>3D models</dt><dd>{sum.models}{sum.unrenderable ? ` (${sum.unrenderable} not renderable)` : ""}</dd></div>
          <div><dt>Local renders</dt><dd>{sum.renders}</dd></div>
          <div><dt>References per image</dt><dd>up to {sum.maxReferences}</dd></div>
          {last && <div><dt>Last import</dt><dd>{title(last.status)}, {new Date(last.started_at).toLocaleDateString()}</dd></div>}
        </dl>
        {last?.error && <p className="note err">{last.error}</p>}
        <p className="fine">References help the edit; they never replace the uploaded piece.</p>
      </Popover>
    )}>
      <h1 className="page-title">Inventory</h1>
      {sum && sum.products > 0 && (
        <dl className="stats">
          <div><dt>Products</dt><dd><Count to={sum.products} /></dd></div>
          <div><dt>Files confirmed</dt><dd><Count to={sum.verified_links} /></dd></div>
          <div><dt>To confirm</dt><dd><Count to={sum.suggested_links} /></dd></div>
          <div><dt>Approved references</dt><dd><Count to={sum.approved} /></dd></div>
        </dl>
      )}
      {sum && !sum.products ? <Empty icon="inventory" title="Nothing imported yet"><p>On the server computer, run <code>npm run inventory:import -- "D:\Stock.zip"</code></p></Empty> : (
        <>
          <div className="filters">
            <label className="search"><Icon name="search" size={16} /><input type="search" placeholder="Code or style" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search product code or style" /></label>
            <select value={cat} onChange={(e) => setCat(e.target.value)} aria-label="Category"><option value="">All types</option>{CATS.map((c) => <option key={c} value={c}>{title(c)}</option>)}</select>
          </div>
          {!list ? <CardSkeletons /> : !list.length ? <Empty icon="search" title="No match" /> : (
            <ul className="cards">{list.map((p, i) => (
              <li key={p.id}>
                <button type="button" className="card" style={{ "--i": Math.min(i, 16) } as CSSProperties} onClick={() => navigate(`/inventory?product=${p.id}`)}>
                  <span className="card-img">{p.thumbUrl ? <img src={p.thumbUrl} alt="" loading="lazy" /> : <Icon name="image" size={26} />}</span>
                  <span className="card-meta"><b>{p.product_code}</b><small>{title(p.category)}{p.style ? ` · ${p.style}` : ""}</small><span className="card-tags">{p.suggested > 0 ? <Badge tone="warn">To confirm</Badge> : p.verified > 0 ? <Badge tone="ok">Confirmed</Badge> : null}{p.models > 0 && <Badge tone="none">3D</Badge>}</span></span>
                </button>
              </li>
            ))}</ul>
          )}
        </>
      )}
      {open && <ProductDrawer key={open} id={open} onClose={() => navigate("/inventory")} onChanged={load} />}
    </Shell>
  );
}

type Tab = "images" | "models" | "about";

function ProductDrawer({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const [p, setP] = useState<Product | null>(null);
  const [tab, setTab] = useState<Tab>("images");
  const [shot, setShot] = useState<Shot | null>(null);
  const load = useCallback(() => api.get<Product>(`/api/inventory/products/${id}`).then(setP), [id]);
  useEffect(() => { load().catch((e) => { toast.err(msg(e)); onClose(); }); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [load]);
  const act = async (fn: () => Promise<unknown>) => { toast.clear(); try { await fn(); await load(); onChanged(); } catch (e) { toast.err(msg(e)); } };
  const asset = (a: Asset, body: Record<string, unknown>) => void act(() => api.send("PATCH", `/api/inventory/assets/${a.id}`, body));
  const links = (status: string) => void act(() => api.send("POST", `/api/inventory/products/${id}/links`, { status }));
  if (!p) return <Drawer title="Product" size="lg" onClose={onClose}><Spinner /></Drawer>;
  const images = p.assets.filter((a) => a.kind === "image"), models = p.assets.filter((a) => a.kind === "model");
  const suggested = p.assets.filter((a) => a.link_status === "suggested").length, verified = p.assets.some((a) => a.link_status === "verified");
  return (
    <>
      <Drawer title={p.product_code} sub={`${title(p.category)}${p.style ? ` · ${p.style}` : ""}`} size="lg" onClose={onClose}>
        {suggested > 0 && <div className="note warn confirm"><span>Do these {suggested} file{suggested === 1 ? "" : "s"} show this product? Only confirmed files are used as its references.</span><button type="button" className="btn primary sm" onClick={() => links("verified")}>Confirm</button></div>}
        <Segmented<Tab> label="Section" value={tab} options={[{ id: "images", label: `Images ${images.length}` }, { id: "models", label: `3D models ${models.length}` }, { id: "about", label: "About" }]} onChange={setTab} />

        {tab === "images" && (images.length ? (
          <div className="assets">{images.map((a) => (
            <figure key={a.id}>
              <button type="button" className="asset-img" onClick={() => a.fileUrl && setShot({ url: a.fileUrl, label: a.original_name })} aria-label={`Open ${a.original_name} full size`}>{a.thumbUrl && <img src={a.thumbUrl} alt="" loading="lazy" />}</button>
              <figcaption>
                <div className="asset-head"><b title={a.original_name}>{a.original_name}</b><Badge tone={(LINK[a.link_status] ?? LINK.unknown)[1]}>{(LINK[a.link_status] ?? LINK.unknown)[0]}</Badge></div>
                <small>{[`${a.width} × ${a.height}`, a.metal_hint && `${a.metal_hint} metal?`, a.view_hint, a.analysis?.background && `${a.analysis.background} background`].filter(Boolean).join(" · ")}</small>
                <Switch label="Use as reference" checked={a.reference_status === "approved"} onChange={(v) => asset(a, { referenceStatus: v ? "approved" : "unreviewed" })} />
                <Switch label="Style example" checked={a.presentation_example} onChange={(v) => asset(a, { presentationExample: v })} />
                <div className="row"><b>Type</b><select value={a.capture_kind} aria-label="Photo or render" onChange={(e) => asset(a, { captureKind: e.target.value })}><option value="unknown">Unknown</option><option value="photo">Photo</option><option value="render">Render</option></select></div>
                <div className="row"><b>Reflection</b><select value={a.reflection} aria-label="Floor reflection" onChange={(e) => asset(a, { reflection: e.target.value })}><option value="not-assessed">Not assessed</option><option value="none-visible">None</option><option value="present">Present</option></select></div>
              </figcaption>
            </figure>
          ))}</div>
        ) : <Empty icon="image" title="No images" />)}

        {tab === "models" && (models.length ? models.map((m) => {
          const ins = m.analysis ?? {}, v = m.validation ?? {};
          return (
            <section key={m.id} className="model">
              <div className="asset-head"><b>{m.original_name}</b><Badge tone={(LINK[m.link_status] ?? LINK.unknown)[1]}>{(LINK[m.link_status] ?? LINK.unknown)[0]}</Badge></div>
              {!ins.ok && <p className="note warn">Not renderable. {(ins.problems ?? []).join(" ")}</p>}
              <div className="renders">{p.renders.filter((r) => r.model_id === m.id).map((r) => (
                <figure key={r.id} title={r.recipe?.camera?.axisNote}><button type="button" onClick={() => setShot({ url: r.url, label: r.recipe?.viewLabel ?? r.view })} aria-label={`Open ${r.recipe?.viewLabel ?? r.view}`}><img src={r.thumbUrl} alt="" loading="lazy" /></button><figcaption>{r.recipe?.viewLabel ?? r.view}<small>{r.mode === "neutral" ? "Geometry" : "Approximate colour"}</small></figcaption></figure>
              ))}</div>
              <div className="actions">
                {m.link_status === "verified" && m.downloadUrl && <a className="btn" href={m.downloadUrl}><Icon name="download" size={16} />GLB</a>}
                <a className="btn" href={p.modelsAppUrl} target="_blank" rel="noreferrer" title="Opens the separate 3D Model Generator. Nothing is sent or started."><Icon name="cube" size={16} />3D Model Generator</a>
              </div>
              <details className="more"><summary>Technical details</summary>
                <dl className="facts">
                  <div><dt>File</dt><dd>{(m.bytes / 1e6).toFixed(1)} MB, {m.storage === "archive" ? "in the archive" : "stored by the app"}</dd></div>
                  {ins.ok && <div><dt>Geometry</dt><dd>{ins.triangles?.toLocaleString()} triangles, {ins.meshes} meshes, {ins.nodes} nodes, {ins.islands ?? "uncounted"} pieces</dd></div>}
                  {ins.bounds && <div title={ins.unitsNote}><dt>Bounds</dt><dd>{ins.bounds.size.join(" × ")} model units</dd></div>}
                  <div title={ins.materialNote}><dt>Materials</dt><dd>{(ins.materials ?? []).map((x: any) => x.name ?? "(unnamed)").join(", ") || "None"}</dd></div>
                  <div><dt>Validator</dt><dd>{v.skipped ?? v.failed ?? `${v.errors} errors, ${v.warnings} warnings, ${v.infos} infos`}</dd></div>
                  <div><dt>Animations</dt><dd>{ins.animations ?? 0}</dd></div>
                  <div><dt>Linked because</dt><dd>{m.evidence.map((e) => `${e.source}: ${e.detail}`).join(" | ")}</dd></div>
                </dl>
                <p className="fine">Part names are hints; the real assembly is not known from the file.</p>
              </details>
            </section>
          );
        }) : <Empty icon="cube" title="No 3D model" />)}

        {tab === "about" && (
          <>
            <div className="form">
              <div className="row"><b>Type</b><select value={p.category} aria-label="Category" onChange={(e) => void act(() => api.send("PATCH", `/api/inventory/products/${p.id}`, { category: e.target.value }))}>{CATS.map((c) => <option key={c} value={c}>{title(c)}</option>)}</select></div>
            </div>
            {p.metadata?.categoryConflict && <p className="note warn">This code appears in folders of different types.</p>}
            <dl className="facts">
              <div><dt>Type set by</dt><dd>{p.category_source === "human" ? "A person" : p.category_source === "archive-folder" ? "Archive folder" : "Unknown"}</dd></div>
              <div title="Size and carat variants share it"><dt>Design code</dt><dd>{p.design_code ?? "—"}</dd></div>
              <div><dt>Folders</dt><dd>{p.folders.join(" · ")}</dd></div>
            </dl>
            <section><h3>Components</h3>
              <div className="tags">
                {p.tags.map((t) => <span key={t.id} title={`${SOURCE[t.source] ?? t.source}: ${t.detail}`} className={t.source === "human" ? "tag on" : "tag"}>{title(t.tag)}{t.source === "human" && <button type="button" onClick={() => void act(() => api.send("DELETE", `/api/inventory/tags/${t.id}`))} aria-label={`Remove ${t.tag}`}><Icon name="close" size={12} /></button>}</span>)}
                <select value="" aria-label="Add a component" onChange={(e) => { if (e.target.value) void act(() => api.send("POST", "/api/inventory/tags", { productId: p.id, tag: e.target.value })); }}><option value="">+ Add</option>{TAGS.map((t) => <option key={t} value={t}>{title(t)}</option>)}</select>
              </div>
            </section>
            {verified && <button type="button" className="btn" onClick={() => links("suggested")}>Undo file confirmation</button>}
          </>
        )}
      </Drawer>
      {shot && <FullSize images={[shot]} onClose={() => setShot(null)} />}
    </>
  );
}
