"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

/** Switch call recording on or off for one BDE. */
export function RecordingSwitch({ userId, name, enabled }: { userId: string; name: string; enabled: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function change() {
    const msg = enabled
      ? `Stop call recording for ${name}? Recordings already in DesGro stay.`
      : `Turn on call recording for ${name}? After they agree in the app, every answered call on this phone is sent to DesGro, personal ones included. They should have signed the work-phone notice first.`;
    if (!window.confirm(msg)) return;
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/crm/call-recorders/${userId}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: !enabled }),
    }).catch(() => null);
    setBusy(false);
    if (!res?.ok) return setError("That didn't save. Try again.");
    router.refresh();
  }

  return (
    <div>
      <button
        type="button"
        disabled={busy}
        onClick={() => void change()}
        className="h-8 whitespace-nowrap rounded-lg border border-outline-variant px-md text-label-sm font-semibold hover:bg-surface-container-low disabled:opacity-60"
      >
        {enabled ? "Turn off" : "Turn on"}
      </button>
      {error && <p className="mt-1 text-label-sm text-error">{error}</p>}
    </div>
  );
}
