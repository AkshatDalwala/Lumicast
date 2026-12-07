// Studio: add a video or photos, choose frames, generate, review, download. This page follows the project and shows the
// step it is in; the steps themselves are in ../studio.
import { useCallback, useEffect, useState } from "react";
import { api } from "../api.ts";
import { Icon } from "../components/Icon.tsx";
import { Shell } from "../components/Shell.tsx";
import { msg, Popover, Spinner, useToast } from "../components/ui.tsx";
import { navigate, useLocation } from "../router.tsx";
import { FramePicker } from "../studio/FramePicker.tsx";
import { approvedRuns, cost, framesOf, isBusy } from "../studio/logic.ts";
import type { Project, Spend, StudioConfig } from "../studio/types.ts";
import { Upload } from "../studio/Upload.tsx";
import { Workspace } from "../studio/Workspace.tsx";

export function StudioImages() {
  const toast = useToast();
  const wanted = useLocation().searchParams.get("project");
  const [cfg, setCfg] = useState<StudioConfig | null>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [files, setFiles] = useState<File[] | null>(null);
  const current = project && project.id === wanted ? project : null;

  const loadConfig = useCallback(() => { api.get<StudioConfig>("/api/studio/config").then(setCfg).catch(() => setCfg(null)); }, []);
  useEffect(loadConfig, [loadConfig]);
  useEffect(() => {
    if (!wanted || project?.id === wanted) return;
    let live = true;
    api.get<Project>(`/api/studio/projects/${wanted}`).then((p) => { if (live) setProject(p); }).catch((e) => { if (live) { toast.err(msg(e, "Could not open that project.")); navigate("/", true); } });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted]);

  // Follow the project while work is running.
  const follow = current && isBusy(current) ? current.id : null;
  useEffect(() => {
    if (!follow) return;
    const t = setInterval(() => {
      api.get<Project>(`/api/studio/projects/${follow}`).then((p) => { setProject((c) => (c?.id === p.id ? p : c)); if (!isBusy(p)) loadConfig(); }).catch(() => {});
    }, 2000);
    return () => clearInterval(t);
  }, [follow, loadConfig]);

  const rename = async (id: string, name: string) => {
    try { setProject(await api.send<Project>("PATCH", `/api/studio/projects/${id}`, { name })); } catch (e) { toast.err(msg(e, "Could not save the name.")); }
  };
  const warning = cfg && !cfg.ready ? <p className="note warn strip-note" role="status">{cfg.reason}</p> : null;

  if (wanted && !current) return <Shell active="studio" ><Spinner label="Opening the project" /></Shell>;
  if (current) return (
    <Shell active="studio" fill
      title={<input key={current.name} className="name" defaultValue={current.name} maxLength={80} aria-label="Project name" onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== current.name) void rename(current.id, v); else e.target.value = current.name; }} />}
      actions={<><Progress p={current} />{current.spend && <SpendButton s={current.spend} />}<Export p={current} /><button type="button" className="btn" onClick={() => { toast.clear(); setFiles(null); navigate("/"); }}><Icon name="plus" size={16} />New</button></>}>
      {warning}
      <Workspace key={current.id} project={current} cfg={cfg} onProject={setProject} reloadConfig={loadConfig} />
    </Shell>
  );
  if (files) return (
    <Shell active="studio" fill title={<h1>Choose frames</h1>}>
      {warning}
      <FramePicker files={files} cfg={cfg} onCancel={() => { toast.clear(); setFiles(null); }} onSaved={(p) => { setProject(p); setFiles(null); navigate(`/?project=${p.id}`); }} />
    </Shell>
  );
  return <Shell active="studio">{warning}<Upload onFiles={setFiles} /></Shell>;
}

function Progress({ p }: { p: Project }) {
  const made = framesOf(p).filter((f) => f.results.some((r) => r.url));
  if (!made.length) return null;
  const ok = made.filter((f) => f.results.some((r) => r.url && r.review === "approved")).length;
  return <div className="approval" title="Frames with an approved version"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5" /><circle cx="12" cy="12" r="9.5" pathLength="1" strokeDasharray={`${ok / made.length} 1`} /></svg><span>{ok} of {made.length} <span className="hide-sm">approved</span></span></div>;
}

/** Spend so far at Google's list prices. An estimate; the Google bill is the real figure. */
function SpendButton({ s }: { s: Spend }) {
  const r = s.inrPerUsd, p = s.project;
  return (
    <Popover label={<><span className="hide-sm">Spend</span> {cost(p.usd, r)}<Icon name="down" size={14} /></>}>
      <dl className="facts">
        <div><dt>This project</dt><dd>{cost(p.usd, r)}</dd></div>
        <div><dt>All projects</dt><dd>{cost(s.all.usd, r)}</dd></div>
        <div><dt>Analyses</dt><dd>{p.analyses}</dd></div>
        <div><dt>Images</dt><dd>{p.images}</dd></div>
        <div><dt>Self-checks</dt><dd>{p.inspections}</dd></div>
        {p.possibleUsd > 0 && <div><dt>Outcome unknown</dt><dd className="warn">up to {cost(p.possibleUsd, r)} more</dd></div>}
      </dl>
      <p className="fine">Estimate from list prices ({s.pricesChecked}), ₹{r} per US$. Your Google bill is the real charge.</p>
    </Popover>
  );
}

function Export({ p }: { p: Project }) {
  const runs = approvedRuns(p.batches);
  return (
    <Popover label={<><Icon name="download" size={16} />Export</>}>
      {runs.length ? runs.map((b) => (
        <div key={b.id} className="export">
          <span>{b.count} approved<small>{new Date(b.createdAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</small></span>
          <a className="btn sm" href={`/api/studio/batches/${b.id}/zip?approved`}>PNG</a><a className="btn sm" href={`/api/studio/batches/${b.id}/zip?approved&format=jpg`}>JPG</a>
        </div>
      )) : <p className="fine">Approve a result to export it.</p>}
      <a href={`/api/studio/projects/${p.id}/originals/zip`}><Icon name="film" size={16} />Original frames</a>
    </Popover>
  );
}
