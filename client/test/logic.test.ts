import assert from "node:assert/strict";
import { test } from "node:test";
import { approvedRuns, checksOf, cost, framesOf, frameState, isBusy, needsAttention } from "../src/studio/logic.ts";
import type { Analysis, Img, Project } from "../src/studio/types.ts";

const img = (o: Partial<Img> = {}): Img => ({ id: "i1", view: "shot1", attempt: 1, status: "ready", stage: "Ready", error: null, note: null, review: "needs_review", sourceId: "s1", url: "/x.png", width: 2048, height: 2048, requested: null, sizeMismatch: null, background: null, model: "m", createdAt: 100, ...o });
const analysis = (o: Partial<Analysis> = {}) => ({ id: "a1", sourceId: "s1", status: "ready", blocker: null, error: null, problems: [], createdAt: 50, run: null, ...o }) as Analysis;
const project = (images: Img[], analyses: Analysis[] = [], active = false): Project => ({
  id: "p", name: "n", category: "ring", active, analyses,
  sources: ["s1", "s2"].map((id) => ({ id, url: `/${id}.png`, width: 1, height: 1, origin: "photo", videoTime: null, label: null })),
  batches: images.map((i) => ({ id: `b-${i.id}`, createdAt: i.createdAt ?? 0, status: "completed", views: [{ view: i.view, viewLabel: "Front", sourceId: i.sourceId, current: i, earlier: [] }] })),
});
const first = (p: Project) => framesOf(p)[0];

test("results of every run are grouped under their frame, newest first; results without a frame keep their own entry", () => {
  const f = framesOf(project([img({ id: "old", createdAt: 1 }), img({ id: "new", createdAt: 9 }), img({ id: "legacy", sourceId: null })]));
  assert.deepEqual(f.map((x) => x.results.map((r) => r.id)), [["new", "old"], [], ["legacy"]]);
  assert.equal(f[1].label, "View 2");
});

test("frame state: work in progress, a stopped run, a failure and the review each have one state", () => {
  assert.equal(frameState(first(project([]))).key, "new");
  assert.equal(frameState(first(project([], [analysis({ status: "analyzing" })]))).key, "busy");
  assert.equal(frameState(first(project([img({ status: "generating", url: null })]))).key, "busy");
  const run = { group: "g", done: true, batchId: null, generated: false, error: null, override: false };
  const blocked = frameState(first(project([img()], [analysis({ createdAt: 200, blocker: "clasp unclear", run })])));
  assert.deepEqual([blocked.key, blocked.reason], ["blocked", "clasp unclear"]);
  assert.equal(frameState(first(project([img({ createdAt: 300 })], [analysis({ createdAt: 200, run })]))).key, "needs_review", "an older stop does not hide a newer result");
  assert.equal(frameState(first(project([img({ status: "failed", url: null, error: "x" })]))).key, "failed");
  assert.equal(frameState(first(project([img({ review: "approved" })]))).key, "approved");
});

test("the page keeps following a run between its analyses and its images", () => {
  const run = { group: "g", done: false, batchId: null, generated: false, error: null, override: false };
  assert.equal(isBusy(project([], [analysis({ createdAt: Date.now(), run })])), true);
  assert.equal(isBusy(project([], [analysis({ createdAt: Date.now() - 3_600_000, run })])), false, "not for ever if the server stopped");
});

test("checks: a wrong shape, a dirty edge, an uncleaned reflection and limited detail all ask for attention", () => {
  const bad = img({
    background: { white: false, mean: 1, outline: { ratio: 0.58, frameAspect: 2.6, resultAspect: 1.5, ok: false, hint: "Taller." }, pure: { applied: true, share: 1, gain: 1, reason: null, dirtyEdges: ["bottom"] } },
    input: { reflection: { contactLine: 53, agreement: "disagree", mapAttached: false, detector: { score: 0.7, contactY: 0.66 } } }, limitedDetail: ["clasp"],
  });
  assert.equal(needsAttention(bad), 4);
  assert.match(checksOf(bad)[0].value, /0\.58/);
  assert.equal(needsAttention(img({ background: { white: true, mean: 255, outline: { ratio: 1, frameAspect: 2, resultAspect: 2, ok: true, hint: null }, pure: { applied: true, share: 1, gain: 1.02, reason: null } } })), 0);
});

test("a passed self-check is information, never shown as an approval", () => {
  const c = checksOf(img({ inspection: { status: "ready", verdict: "PASS_FOR_HUMAN_REVIEW", problems: [], error: null, report: null } }))[0];
  assert.deepEqual([c.tone, c.value], ["info", "No issue found"]);
});

test("only runs with an approved image are offered for export; costs use the server's rupee rate", () => {
  assert.deepEqual(approvedRuns(project([img(), img({ id: "ok", review: "approved" })]).batches).map((r) => [r.id, r.count]), [["b-ok", 1]]);
  assert.equal(cost(0.5, 88), "₹44.00");
  assert.equal(cost(0.0011), "$0.0011");
});
