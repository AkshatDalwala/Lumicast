// First screen: drop a video or photos, or continue a recent project.
import { useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { Icon } from "../components/Icon.tsx";
import { useToast } from "../components/ui.tsx";
import { ProjectCard } from "../components/ProjectCard.tsx";
import { Gem } from "../fx/Gem.tsx";
import { Link } from "../router.tsx";
import { isVideo } from "../videoFrames.ts";
import { MAX_BYTES, PHOTO_ACCEPT, VIDEO_PICKER } from "./common.ts";
import type { ProjectRow } from "./types.ts";

export function Upload({ onFiles }: { onFiles: (f: File[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const depth = useRef(0);
  const [drag, setDrag] = useState(false);
  const [recent, setRecent] = useState<ProjectRow[]>([]);
  const toast = useToast();
  useEffect(() => { api.get<ProjectRow[]>("/api/studio/projects").then((l) => setRecent(l.slice(0, 12))).catch(() => {}); }, []);
  const take = (list: FileList) => {
    toast.clear();
    const all = Array.from(list);
    const video = all.find(isVideo);
    const photos = all.filter((f) => PHOTO_ACCEPT.includes(f.type) && f.size <= MAX_BYTES);
    if (video) return onFiles([video]);
    if (photos.length) return onFiles(photos.slice(0, 8));
    toast.err("Use an MP4 or WebM video, or JPG, PNG or WebP photos up to 40 MB. MOV / HEVC phone videos need converting first.");
  };
  // Files can be dropped anywhere on this page.
  const drop = useRef(take);
  drop.current = take;
  useEffect(() => {
    const files = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
    const enter = (e: DragEvent) => { if (files(e)) { depth.current++; setDrag(true); } };
    const leave = (e: DragEvent) => { if (files(e) && --depth.current <= 0) { depth.current = 0; setDrag(false); } };
    const over = (e: DragEvent) => { if (files(e)) e.preventDefault(); };
    const end = (e: DragEvent) => { if (!files(e)) return; e.preventDefault(); depth.current = 0; setDrag(false); if (e.dataTransfer!.files.length) drop.current(e.dataTransfer!.files); };
    const on = [["dragenter", enter], ["dragleave", leave], ["dragover", over], ["drop", end]] as const;
    for (const [k, f] of on) window.addEventListener(k, f);
    return () => { for (const [k, f] of on) window.removeEventListener(k, f); };
  }, []);
  return (
    <div className={`start ${drag ? "drag" : ""}`}>
      <section className="hero">
        <div className="hero-text">
          <h1>{drag ? "Let go to add it" : "Jewelry video in, catalog image out"}</h1>
          <p>Drop a video or photos anywhere on this page. Choose the frames you like, and each one comes back on pure white.</p>
          <button type="button" className="btn primary xl" onClick={() => input.current?.click()}><Icon name="upload" size={19} />Choose files</button>
          <small>MP4 or WebM, or up to 8 photos</small>
        </div>
        <div className="hero-gem"><Gem energy={drag ? 1 : 0} /><i className="corner a" /><i className="corner b" /><i className="corner c" /><i className="corner d" /></div>
      </section>
      <input ref={input} type="file" accept={[...PHOTO_ACCEPT, VIDEO_PICKER].join(",")} multiple hidden onChange={(e) => { if (e.target.files?.length) take(e.target.files); e.target.value = ""; }} />
      {recent.length > 0 && (
        <section className="recent">
          <div className="section-head"><h2>Recent</h2><Link href="/gallery" className="text-link">View all<Icon name="right" size={14} /></Link></div>
          <ul className="reel">{recent.map((p, i) => <li key={p.id}><ProjectCard p={p} i={i} /></li>)}</ul>
        </section>
      )}
    </div>
  );
}
