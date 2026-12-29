import type { CSSProperties } from "react";

/**
 * The Lead Pulse HUD colours. The layout sets them on `.lp-scope`; a dialog that
 * portals to <body> sits outside that and must set them itself, or every
 * `var(--lp-*)` in it resolves to nothing.
 */
export const LEAD_PULSE_TOKENS = {
  // Core surfaces — deepened to a near-black warm charcoal and made
  // translucent so the glass `backdrop-filter` reads against the grid.
  "--lp-surface": "#0B0A06",
  "--lp-surface-container": "rgba(28,24,14,0.66)",
  "--lp-surface-container-high": "rgba(40,35,22,0.72)",
  "--lp-surface-container-low": "rgba(20,17,9,0.7)",
  // Opaque fallbacks for places that need a solid fill (chart tooltips,
  // native pickers) — referenced from CSS / _charts.tsx.
  "--lp-surface-solid": "#14110a",
  "--lp-on-surface": "#EDE6D6",
  "--lp-on-surface-variant": "#d1c6ab",
  "--lp-outline": "#9a9078",
  "--lp-outline-variant": "rgba(245,197,24,0.14)",
  // Gold stays the primary accent; cyan/orange/violet are data companions.
  "--lp-primary": "#facc15",
  "--lp-on-primary": "#3c2f00",
  "--lp-cyan": "#33e4ff",
  "--lp-orange": "#ffb693",
  "--lp-accent-2": "#8B7BFF",
  "--lp-error": "#ffb4ab",
  // HUD chrome tokens.
  "--lp-glow": "0 0 0 1px rgba(245,197,24,0.08), 0 0 24px rgba(250,204,21,0.07)",
  "--lp-glass-blur": "10px",
} as CSSProperties;
