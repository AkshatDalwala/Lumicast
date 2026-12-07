// The large image area: the result alone, next to the frame (or another version), or under a drag slider. A loupe
// follows the pointer. Only displays stored files; nothing here changes an image.
import { useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { Icon } from "../components/Icon.tsx";
import { Develop } from "../fx/Develop.tsx";
import type { Shot } from "./FullSize.tsx";

export type StageMode = "single" | "side" | "slider";
const LENS = 240, POWER = 3;

/** An image that fits its box, with the loupe while `loupe` is on; a click opens the full-size viewer.
 *  `reveal`: the image was just made, so a beam of light uncovers it once it has loaded. */
function Picture({ shot, loupe, reveal, glint, onOpen, onRevealed }: { shot: Shot; loupe: boolean; reveal?: boolean; glint?: boolean; onOpen: () => void; onRevealed?: () => void }) {
  const img = useRef<HTMLImageElement>(null);
  const [lens, setLens] = useState<CSSProperties | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [fresh] = useState(!!reveal);
  const move = (e: PointerEvent) => {
    const el = img.current;
    if (!loupe || !el || e.pointerType === "touch") return setLens(null);
    const r = el.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    if (x < 0 || y < 0 || x > r.width || y > r.height) return setLens(null);
    const p = el.parentElement!.getBoundingClientRect();
    setLens({ width: LENS, height: LENS, left: e.clientX - p.left - LENS / 2, top: e.clientY - p.top - LENS / 2, backgroundImage: `url("${shot.url}")`, backgroundSize: `${r.width * POWER}px ${r.height * POWER}px`, backgroundPosition: `${LENS / 2 - x * POWER}px ${LENS / 2 - y * POWER}px` });
  };
  return (
    <button type="button" className={`pic ${loupe ? "loupe" : ""} ${loaded ? (fresh ? "reveal" : "in") : "wait"} ${glint ? "glint" : ""}`} onClick={onOpen} onPointerMove={move} onPointerLeave={() => setLens(null)} aria-label={`${shot.label}: open full size`}>
      <img ref={img} src={shot.url} alt={shot.label} draggable={false} onLoad={() => { setLoaded(true); if (fresh) onRevealed?.(); }} onError={() => setLoaded(true)} />
      {loupe && lens && <span className="lens" style={lens} aria-hidden="true" />}
    </button>
  );
}

/** Drag (or arrow keys) to reveal the frame under the result. */
function Slider({ before, after }: { before: Shot; after: Shot }) {
  const [at, setAt] = useState(50);
  return (
    <div className="wipe" style={{ "--at": `${at}%` } as CSSProperties}>
      <img src={after.url} alt={after.label} draggable={false} />
      <img className="wipe-before" src={before.url} alt={before.label} draggable={false} />
      <span className="wipe-line" aria-hidden="true"><i><Icon name="left" size={14} /><Icon name="right" size={14} /></i></span>
      <input type="range" min={0} max={100} step={0.5} value={at} onChange={(e) => setAt(Number(e.target.value))} aria-label={`Reveal: ${before.label} on the left, ${after.label} on the right`} />
    </div>
  );
}

export function Stage({ mode, main, other, loupe, working, reveal, glint, onOpen, onRevealed }: { mode: StageMode; main: Shot; other: Shot | null; loupe: boolean; /** `main` is a frame whose image is being made. */ working?: boolean; reveal?: boolean; glint?: boolean; onOpen: (shots: Shot[]) => void; onRevealed?: () => void }) {
  if (working) return <div className="stage n1"><figure><Develop url={main.url} label={main.label} /></figure></div>;
  if (mode === "single" || !other) return <div className="stage n1"><figure><Picture shot={main} loupe={loupe} reveal={reveal} glint={glint} onRevealed={onRevealed} onOpen={() => onOpen([main])} /></figure></div>;
  if (mode === "slider") return <div className="stage n1"><Slider before={other} after={main} /></div>;
  return (
    <div className="stage n2">
      <figure><Picture shot={other} loupe={loupe} onOpen={() => onOpen([other, main])} /><figcaption>{other.label}</figcaption></figure>
      <figure><Picture shot={main} loupe={loupe} reveal={reveal} glint={glint} onRevealed={onRevealed} onOpen={() => onOpen([other, main])} /><figcaption>{main.label}</figcaption></figure>
    </div>
  );
}
