import { useId } from "react";

/** The AURA "A" mark: two strokes meeting at a peak with a swooping crossbar, in a cyan to blue to violet gradient. Decorative. */
export function AuraMark({ size = 28, className = "" }: { size?: number; className?: string }) {
  const id = useId();
  return (
    <svg className={`aura-mark ${className}`} width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={`${id}-g`} x1="4" y1="28" x2="28" y2="4" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#19e6c1" />
          <stop offset="0.5" stopColor="#3b82f6" />
          <stop offset="1" stopColor="#8b5cf6" />
        </linearGradient>
      </defs>
      <path d="M5 27 L16 5 L27 27" fill="none" stroke={`url(#${id}-g)`} strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M10.2 20.5 C14 17.4 18.6 17.4 22.2 20.8" fill="none" stroke={`url(#${id}-g)`} strokeWidth="2.6" strokeLinecap="round" />
    </svg>
  );
}
