import type { CSSProperties } from "react";
import { timeAgo } from "../api.ts";
import { Link } from "../router.tsx";
import type { ProjectRow } from "../studio/types.ts";
import { Icon } from "./Icon.tsx";

export function ProjectCard({ p, i = 0 }: { p: ProjectRow; /** Place in the list: cards arrive one after another. */ i?: number }) {
  return (
    <Link className="card" href={`/?project=${p.id}`} style={{ "--i": Math.min(i, 16) } as CSSProperties}>
      <span className="card-img">{p.thumbnail ? <img src={p.thumbnail} alt="" loading="lazy" /> : <Icon name="image" size={26} />}</span>
      <span className="card-meta"><b>{p.name}</b><small>{p.images ? `${p.images} image${p.images === 1 ? "" : "s"}` : "Not generated"} · {timeAgo(p.createdAt)}</small></span>
    </Link>
  );
}

export const CardSkeletons = ({ n = 10 }: { n?: number }) => (
  <ul className="cards" role="status" aria-label="Loading">{Array.from({ length: n }, (_, i) => <li key={i} className="skeleton" style={{ "--i": i } as CSSProperties} />)}</ul>
);
