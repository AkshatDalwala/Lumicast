// What the studio API returns (see server/src/studio.ts projectPublic / imagePublic and studio-routes.ts).
export type Category = "ring" | "earrings" | "pendant" | "necklace" | "bracelet" | "other";
export type Review = "needs_review" | "approved" | "rejected";
export type Framing = "tight" | "preserve";

export interface StudioConfig {
  ready: boolean; reason: string | null; model: string; imageSize: string; defaultFraming?: Framing;
  maxOutputs: number; maxSources: number; editSizes?: string[]; pricePerImageUsd?: number | null;
}
/** One image of a request as sent (no image data). */
export interface SentPart { id?: string; role: "target" | "supporting" | "inventory" | "generated" | "crop" | "mask"; label: string; crop?: { x: number; y: number; width: number; height: number }; sourceId?: string; refId?: string; refRole?: string; mime: string; width: number | null; height: number | null; bytes: number; sha256: string; sent: string }
export interface Inspection {
  status: string; verdict: string | null; problems: string[]; error: string | null;
  report: { verdict: string; regions: { region: string; status: "OK" | "ISSUE" | "UNCLEAR"; findings?: string[]; note: string }[]; issues: string[]; focusAndMaterials: string } | null;
}
export interface InspectionPreview { model: string; systemInstruction: { version: string }; prompt: string; parts: SentPart[]; cropsNote: string | null; estimate: { usd: number | null } }
export interface ReflectionRecord { contactLine?: number | null; agreement: "agree" | "disagree" | "model_none" | "no_map" | "local_loop"; mapAttached: boolean; inputCleaned?: boolean; loop?: "both" | "front"; detector: { score: number; contactY: number | null } | null }
export interface Background {
  white: boolean; mean: number; retry?: { imageId: string | null; reason: string };
  pure?: { applied: boolean; share: number; gain: number; reason: string | null; bands?: string[]; dirtyEdges?: string[] };
  outline?: { ratio: number; frameAspect: number; resultAspect: number; ok: boolean; hint: string | null } | null;
}
export interface Img {
  id: string; view: string; attempt: number; status: "waiting" | "generating" | "saving" | "ready" | "failed" | "rejected" | "unknown";
  stage: string; error: string | null; note: string | null; review: Review; sourceId: string | null; url: string | null; width: number | null; height: number | null;
  requested: { size: string; aspect: string } | null; sizeMismatch: string | null; background: Background | null; modelUrl?: string | null; sentInputUrl?: string | null;
  model: string; modelVersion?: string | null; promptVersion?: string; estCostUsd?: number | null; references?: RefSet | null; createdAt?: number;
  analysisId?: string | null; framing?: Framing | null; experimental?: boolean; limitedDetail?: string[]; inspectAfter?: boolean; inspection?: Inspection | null;
  input?: { parts?: SentPart[]; reflection?: ReflectionRecord; autoRetryOf?: string } | null;
}
export interface RunPreview {
  views: { sourceId: string; label: string | null; parts: SentPart[]; sourceWarnings: string[] }[];
  model: string; versions: { generation: string }; generationConfig: unknown; totalEstimateUsd: number | null; possibleRetryUsd?: number; paidRequests: number;
}
export interface Analysis {
  run?: { group: string; done: boolean; batchId: string | null; generated: boolean; error: string | null; override: boolean } | null;
  id: string; sourceId: string; references: RefSet | null; status: string; effectiveStatus: string | null; unresolved?: string[];
  report: { coverage: { region: string; status: "CLEAR" | "CLARIFIED" | "INSUFFICIENT" | "NOT_VISIBLE"; images: string[]; note: string; unverified?: string }[]; ambiguities: string; notes?: string[] } | null;
  problems: string[]; rawText: string | null; error: string | null; blocker: string | null; parts: SentPart[] | null;
  model: string; modelVersion: string | null; promptVersion: string; estCostUsd: number | null; costFromUsageUsd: number | null; createdAt: number;
}
export interface BatchView { view: string; viewLabel: string; sourceId: string | null; current: Img; earlier: Img[] }
export interface Batch { id: string; createdAt: number; status: string; views: BatchView[] }
export interface Source { id: string; url: string; width: number | null; height: number | null; origin: string; videoTime: number | null; label: string | null; crop?: { of: string; from: string } | null; quality?: { detailRatio: number; warnings: string[] } | null }
export interface RefPub { id: string; kind: string; role: string; productCode: string | null; description: string; thumbUrl: string; view: string | null }
export interface RefSet { mode: string; note: string | null; refs: RefPub[] }
export interface RefProposal { mode: string; note: string | null; max: number; proposed: RefPub[]; candidates: RefPub[] }
export interface SpendPart { usd: number; possibleUsd: number; analyses: number; images: number; inspections: number }
export interface Spend { project: SpendPart; all: SpendPart; inrPerUsd: number; pricesChecked: string }
export interface Project {
  id: string; name: string; category: Category; sources: Source[]; active: boolean; batches: Batch[]; analyses?: Analysis[]; spend?: Spend;
  inventory?: { productId: string; productCode: string; confirmedAt: string | null; metal: string | null } | null;
}
export interface ProjectRow { id: string; name: string; category?: Category; createdAt: number; thumbnail: string | null; images: number }
