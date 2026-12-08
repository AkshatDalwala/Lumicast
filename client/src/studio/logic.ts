// Pure logic of the review workspace: which results belong to which frame, the state of a frame, and the short list of
// checks shown for a result. No React and no network, so it can be tested directly.
import type { Analysis, Batch, Img, Project, SentPart, Source } from "./types.ts";

export type Tone = "ok" | "warn" | "bad" | "info" | "busy" | "none";

/** One entry of the frame list: a frame with every result made from it, newest first. */
export interface Frame { id: string; label: string; source: Source | null; results: Img[]; analysis: Analysis | null }

export function framesOf(p: Project): Frame[] {
  const frames: Frame[] = p.sources.map((s, i) => ({ id: s.id, label: s.label || `View ${i + 1}`, source: s, results: [], analysis: p.analyses?.find((a) => a.sourceId === s.id) ?? null }));
  const byId = new Map(frames.map((f) => [f.id, f]));
  const extra = new Map<string, Frame>();
  for (const b of p.batches) for (const v of b.views) for (const img of [v.current, ...v.earlier]) {
    let f = byId.get(img.sourceId ?? v.sourceId ?? "");
    if (!f) {
      // Results of older projects that were not made from one particular frame.
      f = extra.get(v.viewLabel) ?? { id: `view:${v.viewLabel}`, label: v.viewLabel, source: null, results: [], analysis: null };
      extra.set(v.viewLabel, f);
    }
    f.results.push(img);
  }
  const all = [...frames, ...extra.values()];
  for (const f of all) f.results.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || b.attempt - a.attempt);
  return all;
}

export const isWorking = (i: Img) => i.status === "waiting" || i.status === "generating" || i.status === "saving";
export const isInspecting = (i: Img) => i.inspection?.status === "waiting" || i.inspection?.status === "inspecting";
const analysing = (a: Analysis | null) => a?.status === "waiting" || a?.status === "analyzing";

/** The analysis is done but its run has not started the images yet (bounded, in case the server stopped in between). */
const runPending = (a: Analysis) => !!a.run && !a.run.done && Date.now() - a.createdAt < 15 * 60_000;
/** Keep following the project: work is active, or a run is between its analyses and its images. */
export const isBusy = (p: Project) => p.active || !!p.analyses?.some(runPending);

export interface FrameState { key: "new" | "busy" | "blocked" | "failed" | "needs_review" | "approved" | "rejected"; text: string; tone: Tone; reason?: string }

/** The one state shown for a frame: work in progress first, then a stop of the latest run, then the latest result. */
export function frameState(f: Frame): FrameState {
  const a = f.analysis, img = f.results[0];
  if (img && isWorking(img)) return { key: "busy", text: "Generating", tone: "busy" };
  if (analysing(a)) return { key: "busy", text: "Analyzing", tone: "busy" };
  if (a?.status === "ready" && runPending(a)) return { key: "busy", text: "Queued", tone: "busy" };
  const newer = a && a.createdAt > (img?.createdAt ?? 0);
  if (a && newer && (a.status !== "ready" || (a.run && !a.run.generated))) return { key: "blocked", text: "Not generated", tone: "bad", reason: a.blocker ?? a.run?.error ?? a.error ?? "The analysis did not finish." };
  if (!img) return { key: "new", text: "New", tone: "none" };
  if (img.status !== "ready") return { key: "failed", text: img.status === "unknown" ? "Outcome unknown" : "Failed", tone: "bad", reason: img.error ?? img.stage };
  if (img.review === "approved") return { key: "approved", text: "Approved", tone: "ok" };
  if (img.review === "rejected") return { key: "rejected", text: "Rejected", tone: "bad" };
  return { key: "needs_review", text: "To review", tone: "info" };
}

export interface Check { id: string; label: string; value: string; tone: Tone; detail?: string; list?: string[] }

/** The checks of a finished result, short. Local measurements and the model's own report; never a decision. */
export function checksOf(img: Img): Check[] {
  const out: Check[] = [];
  const o = img.background?.outline;
  if (o) out.push({ id: "outline", label: "Overall proportions", value: o.ok ? "Similar" : `Differs ×${o.ratio}`, tone: o.ok ? "info" : "warn", detail: `${o.hint ? `${o.hint} ` : ""}Width to height: ${o.frameAspect} in the frame, ${o.resultAspect} in the result. Compare stone rows and reflections visually.` });

  const p = img.background?.pure;
  if (p?.dirtyEdges?.length) out.push({ id: "background", label: "Background", value: `Not white: ${p.dirtyEdges.join(", ")}`, tone: "warn", detail: "The edge is still not white after the background step. Reject or regenerate." });
  else if (p?.applied || /already pure white/.test(p?.reason ?? "")) out.push({ id: "background", label: "Background", value: "#FFFFFF", tone: "ok", detail: p!.applied ? `Even brightness lift ×${p!.gain.toFixed(2)}${p!.bands?.length ? `; backdrop strip replaced: ${p!.bands.join(", ")}` : ""}. Nothing erased or sharpened.` : undefined });
  else if (p?.reason) out.push({ id: "background", label: "Background", value: "Not whitened", tone: "warn", detail: p.reason });

  const r = img.input?.reflection;
  if (r) {
    const seen = r.detector?.contactY != null ? `the measurement found ${Math.round(r.detector.contactY * 100)}%` : "the measurement found none";
    const line = r.agreement === "local_loop" ? "Both contact curves were estimated locally." : typeof r.contactLine === "number" ? `The analysis put the floor line at ${r.contactLine}% of the height; ${seen}.` : `The analysis saw no floor reflection; ${seen}.`;
    out.push(r.inputCleaned ? { id: "reflection", label: "Floor reflection", value: r.loop === "both" ? "Removed before" : "Partly removed", tone: r.loop === "both" ? "info" : "warn", detail: `${r.loop === "both" ? "Painted out of the copy sent to the model, beneath the piece and inside the loop." : r.loop ? "Painted out beneath the piece in the copy sent to the model; some can remain inside the loop." : "Painted out below one straight line in the copy sent to the model; some can remain above it."} ${line} The original is unchanged. Check that none remains.` }
      : r.mapAttached ? { id: "reflection", label: "Floor reflection", value: "Map sent", tone: "info", detail: `A removal map was sent with the frame. ${line}` }
      : typeof r.contactLine === "number" ? { id: "reflection", label: "Floor reflection", value: "Check closely", tone: "warn", detail: `The frame was sent with its reflection; only text guided the removal. ${line}` }
      : { id: "reflection", label: "Floor reflection", value: r.contactLine === null ? "None seen" : "Guided by text", tone: "info", detail: r.contactLine === null ? line : undefined });
  }

  if (img.experimental) out.push({ id: "detail", label: "Source detail", value: "Experimental", tone: "warn", detail: "Generated although the analysis was not ready.", list: img.limitedDetail });
  else if (img.limitedDetail?.length) out.push({ id: "detail", label: "Source detail", value: "Limited", tone: "warn", detail: "Unclear in every original; check these parts against the real piece:", list: img.limitedDetail });
  const again = img.background?.retry?.reason ?? (img.input?.autoRetryOf ? "The first image did not match the shape of the frame; it is kept as an earlier version." : null);
  if (again) out.push({ id: "retry", label: "Automatic retry", value: img.input?.autoRetryOf ? "This is the retry" : "See note", tone: "info", detail: again });
  if (img.sizeMismatch) out.push({ id: "size", label: "Size", value: "Smaller than asked", tone: "warn", detail: img.sizeMismatch });

  const ins = img.inspection;
  if (ins) {
    const label = "AI self-check";
    if (isInspecting(img)) out.push({ id: "inspection", label, value: "Running", tone: "busy" });
    else if (ins.status !== "ready") out.push({ id: "inspection", label, value: ins.status === "unknown" ? "Outcome unknown" : "Failed", tone: "warn", detail: ins.error ?? undefined, list: ins.problems });
    else {
      const list = [...(ins.report?.regions ?? []).filter((x) => x.status !== "OK").map((x) => `${x.region}: ${x.findings?.length ? `${x.findings.map((f) => f.toLowerCase().replace(/_/g, " ")).join(", ")}. ` : ""}${x.note}`), ...(ins.report?.issues ?? [])];
      const pass = ins.verdict === "PASS_FOR_HUMAN_REVIEW";
      out.push({ id: "inspection", label, value: pass && o && !o.ok ? "Missed the shape" : pass ? "No issue found" : ins.verdict === "SUSPECTED_ERROR" ? "Suspected error" : "Uncertain", tone: pass ? (o && !o.ok ? "warn" : "info") : ins.verdict === "SUSPECTED_ERROR" ? "bad" : "warn", detail: pass && o && !o.ok ? "It reported no issue, but the measured shape differs from the frame. Trust the measurement." : "The same model checking its own work. It can miss a wrong pose or a leftover reflection.", list });
    }
  }
  return out;
}

export const needsAttention = (img: Img) => checksOf(img).filter((c) => c.tone === "warn" || c.tone === "bad").length;

/** Runs with at least one approved image: each can be downloaded as one ZIP. */
export const approvedRuns = (batches: Batch[]) => batches.map((b) => ({ id: b.id, createdAt: b.createdAt, count: b.views.filter((v) => [v.current, ...v.earlier].some((i) => i.status === "ready" && i.review === "approved")).length })).filter((b) => b.count > 0);

const ROLE: Record<string, string> = { "diamond-cut": "Diamond cut example", "verified-photo": "Same product, photo", "verified-glb-render": "Same product, 3D render", "neutral-geometry": "Same product, geometry", "similar-construction": "Similar product", "finish-example": "Style only" };
export const roleName = (r: string) => ROLE[r] ?? r.replace(/-/g, " ");
export const partName = (p: SentPart) => (p.role === "target" ? "Frame" : p.role === "supporting" ? "Other view" : p.role === "mask" ? "Reflection map" : p.role === "generated" ? "Result" : p.role === "crop" ? "Close-up" : roleName(p.refRole ?? ""));

export const clock = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
/** Costs are shown in rupees at the server's rate, or in dollars when no rate is known. */
export const cost = (usd: number, rate?: number) => (rate ? `₹${(usd * rate).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `$${usd < 1 ? usd.toFixed(4).replace(/0+$/, "").replace(/\.$/, "") : usd.toFixed(2)}`);
