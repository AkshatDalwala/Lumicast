// Right side of the workspace: decide on the shown result, see its checks, and act on it.
import type { CSSProperties } from "react";
import { Icon } from "../components/Icon.tsx";
import { Badge } from "../components/ui.tsx";
import { partUrl } from "./dialogs.tsx";
import { checksOf, partName, type Check, type Frame } from "./logic.ts";
import type { Img, Project, Review } from "./types.ts";
import type { Shot } from "./FullSize.tsx";

const LOOK_FOR = ["Same pose, stones and number of pieces", "No mirrored or ghost copy below the piece", "Metal highlights and facet contrast kept", "Clasp, posts, chain and prongs intact", "In focus, with no invented detail"];

function CheckRow({ c, i }: { c: Check; i: number }) {
  const at = { "--i": i } as CSSProperties;
  const mark = c.tone === "ok" ? <Icon name="check" size={12} /> : c.tone === "warn" || c.tone === "bad" ? "!" : c.tone === "busy" ? <span className="spin" /> : null;
  const head = <><span className={`dot ${c.tone}`} aria-hidden="true">{mark}</span><span>{c.label}</span><b className={c.tone}>{c.value}</b></>;
  if (!c.detail && !c.list?.length) return <li style={at}><div>{head}</div></li>;
  return (
    <li style={at}>
      <details>
        <summary>{head}<Icon name="down" size={14} /></summary>
        {c.detail && <p>{c.detail}</p>}
        {c.list && c.list.length > 0 && <ul>{c.list.map((x) => <li key={x}>{x}</li>)}</ul>}
      </details>
    </li>
  );
}

export function ReviewPanel({ project, frame, img, version, blocked, onReview, onRegenerate, onAnalysis, onOpen }: {
  project: Project; frame: Frame; img: Img; version: number;
  /** Why paid actions are not available now, if they are not. */
  blocked?: string;
  onReview: (r: Review) => void; onRegenerate: () => void; onAnalysis: (() => void) | null; onOpen: (s: Shot[]) => void;
}) {
  const checks = checksOf(img);
  const attention = checks.filter((c) => c.tone === "warn" || c.tone === "bad").length;
  const decide = (r: Review) => onReview(img.review === r ? "needs_review" : r);
  const parts = img.input?.parts ?? [];
  return (
    <aside className="side" aria-label="Review">
      <div className="side-scroll">
        <div className="section-head"><h2>{frame.label}<small>v{version}</small></h2>{attention > 0 && <Badge tone="warn">{attention} to check</Badge>}</div>
        {checks.length > 0 && <ul className="checks" aria-label="Checks">{checks.map((c, i) => <CheckRow key={c.id} c={c} i={i} />)}</ul>}
        <details className="more"><summary>What to look for</summary><ul>{LOOK_FOR.map((t) => <li key={t}>{t}</li>)}</ul></details>
        <details className="more"><summary>Details</summary>
          <dl className="facts">
            <div><dt>Size</dt><dd>{img.width} × {img.height}{img.requested ? ` (${img.requested.size})` : ""}</dd></div>
            {img.framing && <div><dt>Framing</dt><dd>{img.framing === "tight" ? "Tight" : "As in frame"}</dd></div>}
            <div><dt>Model</dt><dd>{img.modelVersion ?? img.model}</dd></div>
            {img.promptVersion && <div><dt>Prompt</dt><dd>{img.promptVersion}</dd></div>}
            {img.createdAt && <div><dt>Created</dt><dd>{new Date(img.createdAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</dd></div>}
          </dl>
          {(parts.length > 0 || img.modelUrl) && (
            <div className="thumbs">
              {parts.map((p, i) => {
                const u = p.role === "target" && img.sentInputUrl ? img.sentInputUrl : partUrl(p, project.sources, img.references);
                return u ? <figure key={i} title={p.label}><button type="button" onClick={() => onOpen([{ url: u, label: `${partName(p)} as sent` }])} aria-label={`Open: ${partName(p)} as sent`}><img src={u} alt="" /></button><figcaption>{partName(p)} sent</figcaption></figure> : null;
              })}
              {img.modelUrl && <figure title="Exactly as the model returned it"><button type="button" onClick={() => onOpen([{ url: img.modelUrl!, label: "Model output" }, { url: img.url!, label: "Final" }])} aria-label="Open: model output next to the final image"><img src={img.modelUrl} alt="" /></button><figcaption>Model output</figcaption></figure>}
            </div>
          )}
          {img.note && <p className="fine">Model note: “{img.note}”</p>}
        </details>
      </div>
      <div className="side-foot">
        <div className="decide" role="group" aria-label="Decision">
          <button type="button" className="approve" aria-pressed={img.review === "approved"} onClick={() => decide("approved")}><Icon name="check" />{img.review === "approved" ? "Approved" : "Approve"}<kbd>A</kbd></button>
          <button type="button" className="reject" aria-pressed={img.review === "rejected"} onClick={() => decide("rejected")}><Icon name="close" />{img.review === "rejected" ? "Rejected" : "Reject"}<kbd>X</kbd></button>
        </div>
        <div className="pair">
          <button type="button" className="btn" onClick={onRegenerate} disabled={!!blocked} title={blocked ?? "Regenerate: one new paid generation call"}><Icon name="refresh" size={16} />Regenerate</button>
          <a className="btn" href={`/api/studio/images/${img.id}/download`}><Icon name="download" size={16} />PNG</a>
          <a className="btn" href={`/api/studio/images/${img.id}/download?format=jpg`}><Icon name="download" size={16} />JPG</a>
        </div>
        {onAnalysis && <button type="button" className="btn quiet" onClick={onAnalysis}>View analysis</button>}
      </div>
    </aside>
  );
}
