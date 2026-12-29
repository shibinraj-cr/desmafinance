"use client";

/**
 * One line above the Leads table for whoever hands out leads: is the Meta
 * round-robin on, who gets the next lead, who is paused, and Pause / Resume
 * without a trip to Settings. Fetches once and again after an action (no
 * polling). Hidden when the round-robin is off with nobody in it, or when its
 * status can't be read.
 */
import { Fragment, useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import {
  fetchRotation,
  postRotation,
  smallBtn,
  type RotationAction,
  type RotationStatusView,
} from "../settings/meta-rotation";

const Dot = () => <span aria-hidden>·</span>;

export function RotationStrip() {
  const [s, setS] = useState<RotationStatusView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const pauseBtnRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();

  useEffect(() => {
    let live = true;
    void fetchRotation().then((x) => {
      if (live) setS(x);
    });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    function onDown(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setMenuOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  if (!s || (!s.enabled && s.members.length === 0)) return null;

  async function act(body: RotationAction) {
    setBusy(true);
    setError(null);
    const res = await postRotation(body);
    if (res.ok) {
      setS(res.status);
    } else {
      setError(res.message);
      const fresh = await fetchRotation();
      if (fresh) setS(fresh);
    }
    setBusy(false);
    setMenuOpen(false);
    // Back to the button the menu came from, not the page body.
    setTimeout(() => pauseBtnRef.current?.focus(), 0);
  }

  const next = s.members.find((m) => m.nextUp);
  const paused = s.members.filter((m) => m.status === "paused_today" || m.status === "paused");
  const pausable = s.members.filter((m) => m.status === "available");

  return (
    <div className="flex flex-wrap items-center gap-x-xs gap-y-xs rounded-lg border border-outline-variant bg-surface-container-lowest px-md py-xs text-label-sm text-on-surface-variant">
      <span className="material-symbols-outlined text-on-surface-variant" style={{ fontSize: 18 }} aria-hidden>
        autorenew
      </span>
      <span className="font-semibold text-on-surface">Round-robin {s.enabled ? "on" : "off"}</span>

      {!s.enabled ? (
        <>
          <Dot />
          <span>new Meta leads follow tab rules or arrive unassigned</span>
        </>
      ) : s.allTabsRule ? (
        <>
          <Dot />
          <span>
            every Meta lead goes to <span className="font-medium text-on-surface">{s.allTabsRule.assigneeName}</span> by an
            &quot;All tabs&quot; rule, so nothing is shared out
          </span>
        </>
      ) : (
        <>
          <Dot />
          <span>
            Next:{" "}
            {next ? (
              <span className="font-medium text-on-surface">{next.displayName}</span>
            ) : (
              <span className="font-medium text-error">nobody available</span>
            )}
          </span>

          {paused.map((m) => (
            <Fragment key={m.userId}>
              <Dot />
              <span>
                {m.displayName} {m.status === "paused_today" ? "paused today" : "paused"}
              </span>
              <button
                type="button"
                className={smallBtn}
                disabled={busy}
                onClick={() => void act({ action: "resume", userId: m.userId })}
                aria-label={`Resume ${m.displayName}`}
              >
                Resume
              </button>
            </Fragment>
          ))}

          {pausable.length > 0 && (
            <>
              <Dot />
              <div ref={menuRef} className="relative">
                <button
                  ref={pauseBtnRef}
                  type="button"
                  className={smallBtn}
                  disabled={busy}
                  aria-expanded={menuOpen}
                  aria-controls={menuOpen ? menuId : undefined}
                  onClick={() => setMenuOpen((v) => !v)}
                >
                  Pause…
                </button>
                {menuOpen && (
                  <div
                    id={menuId}
                    role="group"
                    aria-label="Pause a consultant"
                    className="absolute left-0 z-40 mt-1 w-max max-w-[90vw] rounded-xl border border-outline-variant bg-surface p-xs shadow-2xl"
                  >
                    {pausable.map((m) => (
                      <div key={m.userId} className="flex items-center gap-xs px-xs py-xs">
                        <span className="flex-1 pr-sm text-on-surface">{m.displayName}</span>
                        <button
                          type="button"
                          className={smallBtn}
                          disabled={busy}
                          onClick={() => void act({ action: "pause", userId: m.userId, mode: "today" })}
                          aria-label={`Pause ${m.displayName} for today`}
                        >
                          Pause today
                        </button>
                        <button
                          type="button"
                          className={smallBtn}
                          disabled={busy}
                          onClick={() => void act({ action: "pause", userId: m.userId, mode: "until_resumed" })}
                          aria-label={`Pause ${m.displayName} until resumed`}
                        >
                          Pause until resumed
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </>
      )}

      {s.canManage && (
        <>
          <Dot />
          <Link href="/crm/settings#capture" className="font-semibold text-primary hover:underline">
            Settings
          </Link>
        </>
      )}
      {error && (
        <span className="text-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
