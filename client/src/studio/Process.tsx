// What is happening to a frame right now. The steps are the states the server reports, and the clock is real time;
// there is no invented percentage.
import { useEffect, useState } from "react";
import { Icon } from "../components/Icon.tsx";
import { isWorking, type Frame } from "./logic.ts";

const STEPS = [
  { at: "waiting", label: "In the queue", hint: "Starts as soon as the image before it is done." },
  { at: "generating", label: "Making the image", hint: "The model is drawing this frame on white. This is the long step." },
  { at: "saving", label: "Whitening and saving", hint: "The background is brought to pure white and the file is stored." },
] as const;

/** Index of the running step, or -1 when nothing runs. */
export function stepOf(f: Frame): number {
  const img = f.results[0];
  return img && isWorking(img) ? STEPS.findIndex((s) => s.at === img.status) : -1;
}
export const stepLabel = (f: Frame, fallback: string) => STEPS[stepOf(f)]?.label ?? fallback;

export function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const s = Math.max(0, Math.floor((now - since) / 1000));
  return <time>{Math.floor(s / 60)}:{String(s % 60).padStart(2, "0")}</time>;
}

export function Timeline({ frame }: { frame: Frame }) {
  const now = stepOf(frame);
  if (now < 0) return null;
  return (
    <ol className="timeline">
      {STEPS.map((s, i) => (
        <li key={s.at} className={i < now ? "done" : i === now ? "now" : ""} aria-current={i === now ? "step" : undefined}>
          <span className="node">{i < now && <Icon name="check" size={13} />}</span>
          <div><b>{s.label}</b>{i === now && <small>{s.hint}</small>}</div>
        </li>
      ))}
    </ol>
  );
}
