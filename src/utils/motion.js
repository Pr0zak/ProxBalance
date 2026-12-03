/**
 * 'smooth', or 'auto' when the user asked the system for reduced motion.
 * For scrollIntoView / scrollTo; CSS animations are handled in input.css.
 */
export function scrollBehavior() {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  } catch {
    return 'smooth';
  }
}
