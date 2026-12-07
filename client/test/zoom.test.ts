import assert from "node:assert/strict";
import { test } from "node:test";
import { displaySize, enlargedNote, ENLARGED_NOTE, scaleLabel, zoomScale } from "../src/zoom.ts";

const native2k = { w: 2048, h: 2048 };

test("fit shrinks a 2K result to the window and never enlarges a small image", () => {
  assert.equal(zoomScale("fit", native2k, { w: 1000, h: 800 }), 800 / 2048);
  assert.deepEqual(displaySize(zoomScale("fit", native2k, { w: 1000, h: 800 }), native2k), { w: 800, h: 800 });
  assert.equal(zoomScale("fit", { w: 600, h: 400 }, { w: 1600, h: 900 }), 1, "a small image is shown at its own pixels, not blown up");
  assert.equal(enlargedNote(zoomScale("fit", native2k, { w: 4000, h: 4000 })), null);
});

test("100% is one image pixel per CSS pixel; 200% is labelled as enlargement without new detail", () => {
  assert.equal(zoomScale("100", native2k, { w: 800, h: 600 }), 1);
  assert.deepEqual(displaySize(1, native2k), { w: 2048, h: 2048 });
  assert.equal(scaleLabel(1), "100%");
  assert.equal(enlargedNote(1), null, "no note at native size");
  assert.equal(zoomScale("200", native2k, { w: 800, h: 600 }), 2);
  assert.deepEqual(displaySize(2, { w: 2048, h: 1536 }), { w: 4096, h: 3072 });
  assert.equal(enlargedNote(2), ENLARGED_NOTE);
  assert.equal(ENLARGED_NOTE, "Enlarged beyond native size; no additional image detail.");
});
