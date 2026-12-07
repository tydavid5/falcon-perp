export function FalconMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} role="img" aria-label="FalconPerp mark, a falcon ghost" fill="none">
      <path d="M8 28 V15 Q8 7 16 7 Q24 7 24 15 V28 Q20 24.5 16 28 Q12 24.5 8 28 Z" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M16 7 Q17 3 21 2.5" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" />
      <path d="M11 14 L14.5 15.8 M21 14 L17.5 15.8" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M13.6 16.4 L18.4 16.4 L16 21.8 Z" fill="currentColor" />
    </svg>
  );
}
