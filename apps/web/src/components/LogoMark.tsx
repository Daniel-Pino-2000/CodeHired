// The brand mark (#2, "Merge"): two branches merging into an upward arrow, on a square in the
// brand color. Colors come from the tokens, so it follows light and dark mode. The same drawing,
// with fixed colors, is public/favicon.svg and the og-image (scripts/og-image.html).
export function LogoMark ({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox='0 0 32 32' aria-hidden='true' focusable='false'>
      <rect width='32' height='32' rx='4' fill='var(--color-brand)' />
      <g fill='none' stroke='var(--color-brand-contrast)' strokeWidth='2.6' strokeLinecap='round' strokeLinejoin='round'>
        <path d='M10.5 25v-4.5c0-3.5 5.5-4.5 5.5-8.5V7.5M21.5 25v-4.5c0-3.5-5.5-4.5-5.5-8.5' />
        <path d='M11.5 11.5L16 7l4.5 4.5' />
      </g>
    </svg>
  )
}
