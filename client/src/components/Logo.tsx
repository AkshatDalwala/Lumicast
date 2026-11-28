export function Logo({ sub }: { sub?: string }) {
  return (
    <a className="logo" href="/" aria-label="Lumicast home">
      <span className="logo-word">LUMICAST</span>
      {sub && <span className="logo-sub">{sub}</span>}
    </a>
  );
}
