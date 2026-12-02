export function BrandMark({ size = 32 }: { size?: number }) {
  return (
    <svg viewBox="0 0 36 36" width={size} height={size} className="shrink-0" aria-hidden="true" focusable="false">
      <rect x="2" y="2" width="32" height="32" rx="10" fill="#2256d8" />
      <rect x="10" y="19" width="4" height="8" rx="2" fill="#fff" opacity=".6" />
      <rect x="16" y="15" width="4" height="12" rx="2" fill="#fff" opacity=".8" />
      <rect x="22" y="10" width="4" height="17" rx="2" fill="#fff" />
    </svg>
  );
}

export function BrandLogo({ size }: { size?: number }) {
  return (
    <span className="inline-flex items-center gap-2.5 text-[#0b1f3a]">
      <BrandMark size={size} />
      <span className="text-[17px] font-bold tracking-tight">Financial <span className="text-[#2359b8]">Brain</span></span>
    </span>
  );
}
