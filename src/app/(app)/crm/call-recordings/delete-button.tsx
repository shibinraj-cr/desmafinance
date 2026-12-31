"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

/** Delete one recording for good. The call stays in the list, marked as deleted. */
export function DeleteRecording({ id }: { id: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    if (!window.confirm("Delete this recording for good? It can't be brought back. The phone may still have its own copy.")) return;
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/crm/call-recordings/${id}`, { method: "DELETE" }).catch(() => null);
    setBusy(false);
    if (!res?.ok) return setError("Not deleted. Try again.");
    router.refresh();
  }

  return (
    <div>
      <button
        type="button"
        disabled={busy}
        onClick={() => void remove()}
        className="text-label-sm font-semibold text-error hover:underline disabled:opacity-60"
      >
        Delete
      </button>
      {error && <p className="text-label-sm text-error">{error}</p>}
    </div>
  );
}
