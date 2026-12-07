// App frame: one bar on top with the sections, the page title and its actions; the page fills the rest.
import type { ReactNode } from "react";
import { api } from "../api.ts";
import { Link } from "../router.tsx";
import { Icon, type IconName } from "./Icon.tsx";
import { Logo } from "./Logo.tsx";
import { useThumb } from "./ui.tsx";

type Section = "studio" | "gallery" | "inventory";
const NAV: { id: Section; href: string; label: string; icon: IconName }[] = [
  { id: "studio", href: "/", label: "Studio", icon: "studio" },
  { id: "gallery", href: "/gallery", label: "Gallery", icon: "gallery" },
  { id: "inventory", href: "/inventory", label: "Inventory", icon: "inventory" },
];

export function Shell({ active, title, actions, fill, children }: { active: Section; title?: ReactNode; actions?: ReactNode; /** The page manages its own scrolling areas. */ fill?: boolean; children: ReactNode }) {
  const nav = useThumb<HTMLElement>(active);
  const signOut = async () => {
    await api.send("POST", "/api/admin/logout").catch(() => {});
    window.location.reload();
  };
  return (
    <div className="shell">
      <header className="bar">
        <Link href="/" className="home" aria-label="Start page"><Logo size={26} /></Link>
        <nav className="nav" aria-label="Main" ref={nav}>
          {NAV.map((n) => <Link key={n.id} href={n.href} title={n.label} aria-current={active === n.id ? "page" : undefined}><Icon name={n.icon} size={17} /><span>{n.label}</span></Link>)}
        </nav>
        <div className="bar-title">{title}</div>
        <div className="bar-actions">{actions}<button type="button" className="icon-btn" onClick={() => void signOut()} title="Sign out" aria-label="Sign out"><Icon name="out" size={18} /></button></div>
      </header>
      <main className={fill ? "content fill" : "content"}>{children}</main>
    </div>
  );
}
