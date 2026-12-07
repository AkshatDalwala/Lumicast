// Validation of the text answers of Stage A (evidence analysis) and Stage C (result inspection). Google lists
// structured outputs as not supported for gemini-3-pro-image, so the request asks for a fixed plain-text format and
// the answer is parsed and checked here. An answer that does not follow the format is stored as "invalid" and can
// never start a generation.

export type FinalStatus = "READY" | "UNCERTAIN" | "INSUFFICIENT_SOURCE";
import { INSPECTION_FINDINGS, inspectionRegionsFor, regionsFor, type Category } from "./studio-prompts.ts";

/** The status generation acts on: the model's own FINAL STATUS. (Analyses stored before this rule may carry
 *  UNCERTAIN only because one region was unclear; the model's READY counts.) */
export const gateStatus = (a: { final_status: FinalStatus | null; effective_status: FinalStatus | null }): FinalStatus | null => a.final_status ?? a.effective_status;

export type ReflectionHandling = "REMOVE_COMPLETELY" | "NONE_VISIBLE";
export type Coverage = "CLEAR" | "CLARIFIED" | "INSUFFICIENT" | "NOT_VISIBLE";
/** One region of DETAIL COVERAGE. `unverified`: what another view cannot establish for the target view (v2). */
export interface CoverageLine { region: string; status: Coverage; images: string[]; note: string; unverified?: string }
export interface AnalysisReport {
  target: string; physical: string; reflection: string; protectedComponents: string; protectedOptics: string;
  /** jewelry-analysis-v3: the exact reflection decision (prose is never parsed for it). */
  reflectionHandling?: ReflectionHandling;
  /** jewelry-analysis-v4: where the jewelry touches the floor in IMAGE T (percent of the height from the top), null = NONE. */
  contactLine?: number | null;
  /** jewelry-analysis-v4: physical parts low in the frame that must stay. */
  realNearFloor?: string;
  coverage: CoverageLine[]; ambiguities: string; plan: string; finalStatus: FinalStatus;
}
export interface ParsedAnalysis {
  ok: boolean; report: AnalysisReport | null; problems: string[];
  /** The status generation acts on: the model's own, except that READY with an INSUFFICIENT region counts as UNCERTAIN. */
  effectiveStatus: FinalStatus | null; notes: string[];
}

const A_HEADS: [keyof AnalysisReport | "coverageHead", RegExp][] = [
  ["target", /^TARGET$/], ["physical", /^PHYSICAL JEWELRY$/], ["reflection", /^REFLECTION$/], ["reflectionHandling", /^REFLECTION HANDLING$/],
  ["contactLine", /^CONTACT LINE$/], ["realNearFloor", /^REAL PARTS NEAR THE FLOOR$/],
  ["protectedComponents", /^PROTECTED COMPONENTS$/], ["protectedOptics", /^PROTECTED OPTICAL EFFECTS$/],
  ["coverageHead", /^DETAIL COVERAGE$/], ["ambiguities", /^REMAINING AMBIGUITIES$/], ["plan", /^EDITING PLAN$/], ["finalStatus", /^FINAL STATUS$/],
];

/** Splits "HEADING: text" sections; tolerates markdown bold/heading marks around headings. */
function sections(text: string, heads: [string, RegExp][]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let cur: string | null = null;
  for (const raw of text.replace(/\r/g, "").split("\n")) {
    const line = raw.trim();
    const m = /^[#*\s]*([A-Z][A-Z ()/_-]*?)[*\s]*:[*\s]*(.*)$/.exec(line);
    const head = m ? heads.find(([, re]) => re.test(m[1].trim())) : undefined;
    if (m && head) {
      cur = head[0];
      if (out.has(cur)) { out.set(`${cur}#dup`, []); }
      out.set(cur, m[2] ? [m[2].replace(/\*+$/, "").trim()] : []);
    } else if (cur && line) out.get(cur)!.push(line);
  }
  return out;
}

const bullets = (lines: string[]) => lines.map((l) => l.replace(/^[-*•]\s*/, "").trim()).filter(Boolean);

/** Validates a Stage A answer. `ids` are the identifiers actually sent; `exactRefs` the inventory references that
 *  may count as evidence (verified same-product only). */
export function parseAnalysis(text: string, ids: { supporting: string[]; references: string[]; exactRefs: string[] }, o: { requireRegions?: boolean; category?: Category } = {}): ParsedAnalysis {
  const problems: string[] = [], notes: string[] = [];
  const s = sections(text, A_HEADS);
  for (const [k, re] of A_HEADS) {
    const name = re.source.replace(/^\^|\$$/g, "");
    if (!s.has(k)) problems.push(`Missing section ${name}.`);
    if (s.has(`${k}#dup`)) problems.push(`Section ${name} appears more than once.`);
  }
  const one = (k: string) => (s.get(k) ?? []).join(" ").trim();
  for (const k of ["physical", "reflection", "protectedComponents", "protectedOptics", "realNearFloor", "ambiguities", "plan"]) if (s.has(k) && !one(k)) problems.push(`Section ${k} is empty.`);
  const target = one("target").replace(/[^A-Z0-9]/gi, "").toUpperCase();
  if (s.has("target") && target !== "T") problems.push(`The target identifier is "${one("target").slice(0, 20)}", not T.`);
  const fs = one("finalStatus").replace(/[*.`\s]/g, "").toUpperCase();
  const finalStatus = (["READY", "UNCERTAIN", "INSUFFICIENT_SOURCE"] as const).find((x) => fs === x) ?? null;
  if (s.has("finalStatus") && !finalStatus) problems.push(`FINAL STATUS must be exactly READY, UNCERTAIN or INSUFFICIENT_SOURCE (got "${one("finalStatus").slice(0, 30)}").`);
  // The reflection decision is one exact token. Removal and the white, shadowless background are fixed by the system,
  // so the wording elsewhere in the answer is never parsed for it.
  const rh = one("reflectionHandling").replace(/[*.`\s]/g, "").toUpperCase();
  const reflectionHandling = (["REMOVE_COMPLETELY", "NONE_VISIBLE"] as const).find((x) => rh === x) ?? null;
  if (s.has("reflectionHandling") && !reflectionHandling) problems.push(`REFLECTION HANDLING must be exactly REMOVE_COMPLETELY or NONE_VISIBLE (got "${one("reflectionHandling").slice(0, 30)}").`);

  // CONTACT LINE is one whole number 0..100 (a "%" sign is tolerated) or NONE.
  const cl = one("contactLine").replace(/[*`\s]/g, "").replace(/\.$/, "").toUpperCase();
  const clNum = /^\d{1,3}%?$/.test(cl) ? parseInt(cl, 10) : NaN;
  const contactLine: number | null | undefined = cl === "NONE" ? null : clNum >= 0 && clNum <= 100 ? clNum : undefined;
  if (s.has("contactLine") && contactLine === undefined) problems.push(`CONTACT LINE must be one whole number from 0 to 100 or exactly NONE (got "${one("contactLine").slice(0, 30)}").`);
  if (reflectionHandling === "REMOVE_COMPLETELY" && contactLine === null) notes.push("The analysis sees a floor reflection but gives no contact line; generation removes the reflection without one.");
  if (reflectionHandling === "NONE_VISIBLE" && typeof contactLine === "number") notes.push("The analysis gives a contact line but sees no floor reflection; the contact line is not used.");

  const known = new Set(["T", ...ids.supporting, ...ids.references]);
  const coverage: CoverageLine[] = [];
  for (const line of bullets(s.get("coverageHead") ?? [])) {
    const cells = line.split("|").map((c) => c.trim());
    if (cells.length < 3) { problems.push(`Unreadable DETAIL COVERAGE line: "${line.slice(0, 60)}".`); continue; }
    const status = cells[1].toUpperCase().replace(/[^A-Z_]/g, "").replace(/^NOTVISIBLE$/, "NOT_VISIBLE") as Coverage;
    if (!["CLEAR", "CLARIFIED", "INSUFFICIENT", "NOT_VISIBLE"].includes(status)) { problems.push(`Region "${cells[0].slice(0, 40)}" has status "${cells[1].slice(0, 20)}".`); continue; }
    const images = (cells[2].match(/\b[TSR]\d*\b/gi) ?? []).map((x) => x.toUpperCase());
    for (const im of images) if (!known.has(im)) problems.push(`Region "${cells[0].slice(0, 40)}" cites image ${im}, which was not in the request.`);
    if (status === "CLARIFIED") {
      const evidence = images.filter((im) => ids.supporting.includes(im) || ids.exactRefs.includes(im));
      if (!evidence.length) problems.push(`Region "${cells[0].slice(0, 40)}" is CLARIFIED without a supporting original or verified same-product reference.`);
      const similar = images.filter((im) => ids.references.includes(im) && !ids.exactRefs.includes(im));
      if (similar.length) problems.push(`Region "${cells[0].slice(0, 40)}" uses ${similar.join(", ")} as evidence, but similar or style references cannot establish details of this product.`);
    }
    if (status === "CLEAR" && images.length && !images.includes("T")) problems.push(`Region "${cells[0].slice(0, 40)}" is CLEAR but does not cite the target T.`);
    const unverified = cells.length >= 5 ? cells.slice(4).join(" | ").slice(0, 300) : undefined;
    coverage.push({ region: cells[0].slice(0, 80), status, images, note: (cells[3] ?? "").slice(0, 400), ...(unverified !== undefined ? { unverified } : {}) });
  }
  if (o.requireRegions !== false && s.has("coverageHead")) {
    for (const [name, re] of regionsFor(o.category)) if (!coverage.some((c) => re.test(c.region))) problems.push(`DETAIL COVERAGE has no line for "${name}".`);
  }
  if (s.has("coverageHead") && !coverage.length) problems.push("DETAIL COVERAGE has no region lines.");
  if (/\b\d{1,3}\s?%|\bconfidence\s*[:=]?\s*0?\.\d/i.test(text.replace(/^[#*\s]*CONTACT LINE[*\s]*:.*$/gim, ""))) notes.push("The answer contains numbers that look like confidence values; they are not used.");

  // Wording checks are hints for the person, never a reason to reject: free text about "reflections" cannot be told
  // apart reliably (metal and gemstone reflections must stay), and generation removes the floor reflection anyway.
  if (!problems.length) notes.push(...reflectionNotes({ protectedComponents: one("protectedComponents"), protectedOptics: one("protectedOptics"), plan: one("plan"), coverage }));

  // The model's own status decides. A region that stays unclear in every original does not stop a READY analysis:
  // generation renders it exactly as the target shows it (named in the request, never invented) and the result is
  // labelled "limited detail".
  const effectiveStatus: FinalStatus | null = finalStatus;
  const unresolved = coverage.filter((c) => c.status === "INSUFFICIENT").map((c) => c.region);
  if (finalStatus === "READY" && unresolved.length) notes.push(`Unclear in every original: ${unresolved.join(", ")}. Drawn cleanly inside the shape seen in the target, so check these parts against the real piece; the result is labelled "limited detail".`);
  const ok = problems.length === 0;
  return {
    ok, problems, notes, effectiveStatus: ok ? effectiveStatus : null,
    report: ok ? { target: "T", physical: one("physical"), reflection: one("reflection"), protectedComponents: one("protectedComponents"), protectedOptics: one("protectedOptics"), reflectionHandling: reflectionHandling!,
      contactLine: reflectionHandling === "NONE_VISIBLE" ? null : contactLine ?? null, realNearFloor: one("realNearFloor"),
      coverage, ambiguities: one("ambiguities"), plan: one("plan"), finalStatus: finalStatus! } : null,
  };
}

/** Hints about the wording of an analysis, shown to the person; never a reason to reject it. Only unambiguous
 *  phrases are reported ("floor reflection", "mirrored duplicate"); plain "reflection" is how metal and gemstone
 *  optics are described and is ignored. Generation removes the floor reflection whatever the analysis says. */
export function reflectionNotes(r: { protectedComponents: string; protectedOptics: string; plan: string; coverage: CoverageLine[] }): string[] {
  const out: string[] = [];
  const floor = /floor reflection|mirrored duplicate|mirror image/i;
  const removes = /remov|eras|eliminat|delet|discard|separat|isolat|exclud|replac|\b(no|without|not)\b/i;
  const sentences = (t: string) => t.split(/(?<=[.;!?])\s+|\n/).map((x) => x.trim()).filter(Boolean);
  if ([r.protectedComponents, r.protectedOptics].some((t) => sentences(t).some((x) => floor.test(x) && !removes.test(x))))
    out.push("The analysis lists the floor reflection among protected items. It is ignored: generation always removes the floor reflection.");
  for (const c of r.coverage) if (c.status !== "INSUFFICIENT" && /(visible|seen|shown|clear) in the (floor )?reflection|from the (floor )?reflection/i.test(c.note))
    out.push(`Region "${c.region.slice(0, 40)}" mentions the floor reflection as evidence; only the jewelry itself in the originals counts. Check this region in the result.`);
  return out;
}

export type Verdict = "PASS_FOR_HUMAN_REVIEW" | "SUSPECTED_ERROR" | "UNCERTAIN";
export type Finding = (typeof INSPECTION_FINDINGS)[number];
export interface InspectionReport { verdict: Verdict; regions: { region: string; status: "OK" | "ISSUE" | "UNCLEAR"; findings: Finding[]; note: string }[]; issues: string[]; focusAndMaterials: string }
const C_HEADS: [string, RegExp][] = [["verdict", /^VERDICT$/], ["regions", /^REGIONS$/], ["issues", /^ISSUES$/], ["focus", /^FOCUS AND MATERIALS$/]];

export function parseInspection(text: string, category?: Category): { ok: boolean; report: InspectionReport | null; problems: string[] } {
  const problems: string[] = [];
  const s = sections(text, C_HEADS);
  for (const [k] of C_HEADS) if (!s.has(k)) problems.push(`Missing section ${k.toUpperCase()}.`);
  const v = (s.get("verdict") ?? []).join(" ").replace(/[*.`\s]/g, "").toUpperCase();
  const verdict = (["PASS_FOR_HUMAN_REVIEW", "SUSPECTED_ERROR", "UNCERTAIN"] as const).find((x) => v === x) ?? null;
  if (s.has("verdict") && !verdict) problems.push("VERDICT must be exactly PASS_FOR_HUMAN_REVIEW, SUSPECTED_ERROR or UNCERTAIN.");
  const regions: InspectionReport["regions"] = [];
  for (const line of bullets(s.get("regions") ?? [])) {
    const cells = line.split("|").map((c) => c.trim());
    const st = (cells[1] ?? "").toUpperCase().replace(/[^A-Z]/g, "");
    if (cells.length < 2 || !["OK", "ISSUE", "UNCLEAR"].includes(st)) { problems.push(`Unreadable REGIONS line: "${line.slice(0, 60)}".`); continue; }
    // v2 lines: region | status | findings | note. Unknown finding words are kept out; the note keeps the wording.
    const typed = cells.length >= 4;
    const words = typed ? cells[2].toUpperCase().split(/[,;/]+/).map((w) => w.trim().replace(/[\s-]+/g, "_").replace(/[^A-Z_]/g, "")) : [];
    const findings = INSPECTION_FINDINGS.filter((f) => f !== "NONE" && words.includes(f));
    if (st === "ISSUE" && typed && !findings.length) problems.push(`Region "${cells[0].slice(0, 40)}" has an ISSUE but names no finding (${INSPECTION_FINDINGS.slice(0, -1).join(", ")}).`);
    regions.push({ region: cells[0].slice(0, 80), status: st as "OK" | "ISSUE" | "UNCLEAR", findings, note: cells.slice(typed ? 3 : 2).join(" | ").slice(0, 800) });
  }
  for (const [name, re] of inspectionRegionsFor(category)) if (s.has("regions") && !regions.some((r) => re.test(r.region))) problems.push(`REGIONS has no line for "${name}".`);
  const pose = regions.find((r) => /^\W*(pose|camera)/i.test(r.region));
  if (pose && !/\bT\s*:[\s\S]{8,};?[\s\S]*\bG\s*:[\s\S]{8,}/.test(pose.note)) problems.push("The pose line must describe how the piece lies in IMAGE T and in G (\"T: …; G: …\") before judging.");
  if (pose && pose.findings.includes("POSE_CHANGED") && pose.status === "OK") problems.push("The pose line reports POSE_CHANGED but is marked OK.");
  const issues = bullets(s.get("issues") ?? []).filter((l) => !/^none\.?$/i.test(l)).map((l) => l.slice(0, 300));
  if (verdict === "PASS_FOR_HUMAN_REVIEW" && regions.some((r) => r.status === "ISSUE")) problems.push("VERDICT is PASS_FOR_HUMAN_REVIEW but a region has an ISSUE.");
  const ok = problems.length === 0;
  return { ok, problems, report: ok ? { verdict: verdict!, regions, issues, focusAndMaterials: (s.get("focus") ?? []).join(" ").slice(0, 1000) } : null };
}
