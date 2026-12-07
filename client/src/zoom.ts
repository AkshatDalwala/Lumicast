// Scale logic of the full-size image viewer. "100%" means one image pixel per CSS pixel; browser zoom and display
// scaling can still change how many physical screen pixels that is. Nothing here resizes image data: the browser
// draws the stored full-resolution file at the chosen size with its normal (smooth, not pixelated) scaling.

export type ZoomMode = "fit" | "100" | "200";
export const ZOOM_MODES: { mode: ZoomMode; label: string; title: string }[] = [
  { mode: "fit", label: "Fit", title: "Fit the whole image in the window (never enlarged)" },
  { mode: "100", label: "100%", title: "Actual image pixels: one image pixel per CSS pixel" },
  { mode: "200", label: "200%", title: "Enlarged to 200%: no additional image detail" },
];

export const ENLARGED_NOTE = "Enlarged beyond native size; no additional image detail.";

export interface Size { w: number; h: number }

/** Display scale for a mode. Fit shrinks a large image to the box and never enlarges a small one. */
export function zoomScale(mode: ZoomMode, natural: Size, box: Size): number {
  if (mode === "100") return 1;
  if (mode === "200") return 2;
  if (!natural.w || !natural.h || !box.w || !box.h) return 1;
  return Math.min(1, box.w / natural.w, box.h / natural.h);
}

/** CSS size at which the image is drawn. */
export const displaySize = (scale: number, natural: Size): Size => ({ w: Math.round(natural.w * scale), h: Math.round(natural.h * scale) });

export const scaleLabel = (scale: number) => `${Math.round(scale * 100)}%`;

/** The note shown when the image is drawn larger than its own pixels. */
export const enlargedNote = (scale: number) => (scale > 1.001 ? ENLARGED_NOTE : null);
