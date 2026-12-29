import { HudClock } from "./_hud-clock";
import { LEAD_PULSE_TOKENS } from "./_theme";

/**
 * Lead Pulse uses the dark "Futuristic HUD" skin (deep charcoal background,
 * glassmorphism cards, gold accents + glow) instead of the light Finance
 * theme. Scope the dark surfaces with a `.lp-scope` wrapper that overrides the
 * background and default text colour for everything inside Lead Pulse and
 * carries the `--lp-*` design tokens consumed by the HUD rules in globals.css.
 *
 * The site-level SideNav stays as-is (already dark) — only the main canvas
 * needs the override. The ambient grid + corner glows are painted by
 * `.lp-scope::before/::after` (globals.css); content sits above them.
 */
export default function LeadPulseLayout({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="min-h-full lp-scope"
      style={{
        ...LEAD_PULSE_TOKENS,
        backgroundColor: "var(--lp-surface)",
        color: "var(--lp-on-surface)",
      }}
    >
      {/* HUD header band — cosmetic. Module wordmark + pulsing LIVE pill + clock. */}
      <div className="lp-hud-header">
        <div className="flex items-baseline gap-[10px] min-w-0">
          <span className="lp-hud-title">Marketing</span>
          <span className="lp-hud-sub">Lead Pulse · OS</span>
        </div>
        <div className="flex items-center gap-[10px] flex-shrink-0">
          <span className="lp-hud-live">
            <span className="lp-hud-live-dot" aria-hidden />
            Live
          </span>
          <HudClock />
        </div>
      </div>
      {children}
    </div>
  );
}
