// Minimal client-side navigation: pages switch without a reload. Plain links keep working (new tab, copy link).
import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from "react";
import { flushSync } from "react-dom";
import { stillMotion } from "./fx/shader.ts";

const subs = new Set<() => void>();
const notify = () => subs.forEach((f) => f());
window.addEventListener("popstate", notify);

/** Another page (or another project) crosses over with a short transition; small changes on a page do not. */
export function navigate(to: string, replace = false): void {
  const page = (u: URL) => u.pathname + (u.searchParams.get("project") ?? "");
  const changes = page(new URL(to, location.href)) !== page(new URL(location.href));
  const go = () => { history[replace ? "replaceState" : "pushState"](null, "", to); notify(); };
  if (changes && !replace && document.startViewTransition && !stillMotion()) document.startViewTransition(() => flushSync(go)).finished.catch(() => {});
  else go();
}

const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
/** Path and query, e.g. "/?project=…". Re-renders on navigation. */
export const useLocation = () => new URL(useSyncExternalStore(subscribe, () => location.href));

export function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const go = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(href);
  };
  return <a href={href} onClick={go} {...rest} />;
}
