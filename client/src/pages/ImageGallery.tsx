// Gallery: every project, searchable; opening one shows it in the studio.
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { Icon } from "../components/Icon.tsx";
import { CardSkeletons, ProjectCard } from "../components/ProjectCard.tsx";
import { Shell } from "../components/Shell.tsx";
import { Empty, Segmented } from "../components/ui.tsx";
import { Link } from "../router.tsx";
import { CATEGORY } from "../studio/common.ts";
import type { ProjectRow } from "../studio/types.ts";

type Show = "all" | "made" | "empty";

export function ImageGallery() {
  const [list, setList] = useState<ProjectRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [type, setType] = useState("");
  const [show, setShow] = useState<Show>("all");
  useEffect(() => { api.get<ProjectRow[]>("/api/studio/projects").then(setList).catch(() => setFailed(true)); }, []);
  const q = query.trim().toLowerCase();
  const visible = (list ?? []).filter((p) => (!q || p.name.toLowerCase().includes(q)) && (!type || p.category === type) && (show === "all" || (show === "made") === p.images > 0));
  return (
    <Shell active="gallery" actions={<Link className="btn primary" href="/"><Icon name="plus" size={16} />New</Link>}>
      {failed ? <p className="note err" role="alert">Could not load the projects.</p> : !list ? <CardSkeletons /> : !list.length ? <Empty icon="gallery" title="No projects yet"><Link className="btn primary" href="/">Create the first</Link></Empty> : (
        <>
          <h1 className="page-title">Gallery</h1>
          <div className="filters">
            <label className="search"><Icon name="search" size={16} /><input type="search" placeholder="Search by name" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search by name" /></label>
            <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Jewelry type"><option value="">All types</option>{CATEGORY.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</select>
            <Segmented<Show> label="Show" value={show} options={[{ id: "all", label: "All" }, { id: "made", label: "Generated" }, { id: "empty", label: "Not generated" }]} onChange={setShow} />
            <span className="count">{visible.length} project{visible.length === 1 ? "" : "s"}</span>
          </div>
          {visible.length ? <ul className="cards">{visible.map((p, i) => <li key={p.id}><ProjectCard p={p} i={i} /></li>)}</ul> : <Empty icon="search" title="No match" />}
        </>
      )}
    </Shell>
  );
}
