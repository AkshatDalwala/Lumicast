/** A brilliant seen from above: the table and its eight mains. */
export function Logo({ size = 30 }: { size?: number }) {
  return (
    <svg className="logo" width={size} height={size} viewBox="0 0 32 32" role="img" aria-label="Image Generator" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
      <path d="M11 2.8h10L29.2 11v10L21 29.2H11L2.8 21V11z" />
      <path d="M16 8l5.7 2.3L24 16l-2.3 5.7L16 24l-5.7-2.3L8 16l2.3-5.7z" fill="currentColor" />
      <path d="M11 2.8 16 8l5-5.2M29.2 11 24 16l5.2 5M21 29.2 16 24l-5 5.2M2.8 21 8 16l-5.2-5" strokeWidth="1.1" />
    </svg>
  );
}
