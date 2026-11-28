// Fixed header shared by the Studio ("/") and Gallery ("/gallery") pages.
import type { MouseEvent, ReactNode } from "react";
import { api } from "../api.ts";
import { Logo } from "./Logo.tsx";

export function SiteHeader({ active, canExport = false, onExport, children }: {
  active: "studio" | "images" | "gallery";
  /** Export scrolls to the download links of the model open in the Studio. */
  canExport?: boolean;
  onExport?: () => void;
  /** Extra controls at the end of the bar (the Studio's "New model"). */
  children?: ReactNode;
}) {
  const exportClick = (e: MouseEvent) => {
    e.preventDefault();
    if (canExport) onExport?.();
  };
  const signOut = async () => {
    await api.send("POST", "/api/admin/logout").catch(() => {});
    window.location.reload();
  };
  return (
    <header className="topbar">
      <Logo />
      <nav className="topbar-nav">
        <a href="/images" className={`nav-link ${active === "images" ? "active" : ""}`} aria-current={active === "images" ? "page" : undefined}>Studio images</a>
        <a href="/" className={`nav-link ${active === "studio" ? "active" : ""}`} aria-current={active === "studio" ? "page" : undefined}>3D model</a>
        <a href="/gallery" className={`nav-link ${active === "gallery" ? "active" : ""}`} aria-current={active === "gallery" ? "page" : undefined}>Gallery</a>
        {active !== "images" && <a
          href="#export"
          onClick={exportClick}
          className="nav-link"
          aria-disabled={!canExport}
          title={canExport ? "Download the CAD model" : active === "gallery" ? "Open a model, then download it from the Studio" : "Create a model first, then download it here"}
        >
          Export
        </a>}
        {children}
        <button type="button" className="btn ghost sm" onClick={() => void signOut()}>Sign out</button>
      </nav>
    </header>
  );
}
