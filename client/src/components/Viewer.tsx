// Interactive 3D view: drag to turn, scroll to zoom. No buttons over the model; downloads sit below the stage.
// Untextured CAD meshes come as plain white, which disappears on the light studio backdrop, so the viewer
// shows them in a neutral grey "CAD clay" finish. This only affects the display, not the downloaded files.
import "@google/model-viewer";
import { useEffect, useRef, useState } from "react";

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "model-viewer": React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement> & Record<string, unknown>;
    }
  }
}

interface ModelViewerMaterial {
  pbrMetallicRoughness: {
    setBaseColorFactor: (rgba: [number, number, number, number]) => void;
    setMetallicFactor: (v: number) => void;
    setRoughnessFactor: (v: number) => void;
  };
}
const CLAY: [number, number, number, number] = [0.42, 0.45, 0.47, 1];

/** Camera positions for inspecting the mesh; "reset" is the opening three-quarter view. */
export const VIEW_ORBITS: Record<string, string> = {
  front: "0deg 90deg 135%", back: "180deg 90deg 135%", side: "90deg 90deg 135%", top: "0deg 0deg 135%", reset: "30deg 72deg 135%",
};

export function Viewer({ src, poster, name, orbit }: { src: string; poster?: string | null; name: string; orbit?: { key: string; n: number } | null }) {
  const mv = useRef<HTMLElement>(null);
  const [loaded, setLoaded] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const el = mv.current;
    if (!el) return;
    setLoaded(0);
    setFailed(false);
    const onProgress = (e: Event) => setLoaded((e as CustomEvent<{ totalProgress: number }>).detail.totalProgress);
    const onError = () => setFailed(true);
    const onLoad = () => {
      const materials = (el as HTMLElement & { model?: { materials: ModelViewerMaterial[] } }).model?.materials ?? [];
      for (const m of materials) {
        m.pbrMetallicRoughness.setBaseColorFactor(CLAY);
        m.pbrMetallicRoughness.setMetallicFactor(0.1);
        m.pbrMetallicRoughness.setRoughnessFactor(0.55);
      }
    };
    el.addEventListener("progress", onProgress);
    el.addEventListener("error", onError);
    el.addEventListener("load", onLoad);
    return () => {
      el.removeEventListener("progress", onProgress);
      el.removeEventListener("error", onError);
      el.removeEventListener("load", onLoad);
    };
  }, [src]);

  // A preset turns the camera and stops the automatic turning; "reset" also re-frames the model.
  useEffect(() => {
    const el = mv.current as (HTMLElement & { cameraOrbit: string; cameraTarget: string; fieldOfView: string; autoRotate: boolean }) | null;
    if (!el || !orbit) return;
    el.autoRotate = false;
    el.cameraTarget = "auto auto auto";
    el.fieldOfView = "auto";
    el.cameraOrbit = VIEW_ORBITS[orbit.key] ?? VIEW_ORBITS.reset;
  }, [orbit]);

  return (
    <div className="viewer">
      {/* 3D Model Viewer Element */}
      <model-viewer
        ref={mv}
        key={src}
        src={src}
        poster={poster ?? undefined}
        alt={`3D model of ${name}`}
        camera-controls=""
        touch-action="pan-y"
        interaction-prompt="auto"
        camera-orbit="30deg 72deg 135%"
        max-camera-orbit="auto auto 300%"
        auto-rotate=""
        auto-rotate-delay="600"
        rotation-per-second="24deg"
        environment-image="neutral"
        tone-mapping="neutral"
        exposure="0.85"
        shadow-intensity="1.1"
        shadow-softness="0.75"
      />

      {loaded < 1 && !failed && (
        <div className="viewer-loading" aria-live="polite">
          <div className="bar"><span style={{ width: `${Math.round(loaded * 100)}%` }} /></div>
          Loading 3D model… {Math.round(loaded * 100)}%
        </div>
      )}
      {failed && <div className="viewer-loading">The model file could not be displayed. Try downloading it instead.</div>}

      <p className="viewer-hint">Drag to turn · Scroll to zoom · Right-drag to move</p>
    </div>
  );
}
