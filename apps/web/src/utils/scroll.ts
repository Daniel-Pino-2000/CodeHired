// Back to the top after a page change: smooth, unless the system asks for less motion
export function scrollToTop () {
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' })
}
