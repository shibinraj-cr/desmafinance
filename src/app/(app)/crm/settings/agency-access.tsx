"use client";

/**
 * Settings → Agency Access: sign-ins for the outside marketing agency's Meta
 * lead dashboard (/agency). A password is shown once, when it is made.
 */
import { useCallback, useEffect, useState } from "react";

type Login = { id: string; name: string; username: string; active: boolean; lastLoginAt: string | null };
type Secret = { username: string; password: string };

const input = "h-9 w-full px-md rounded-lg border border-outline-variant bg-surface-container-lowest text-body-md text-on-surface";
const ghost = "h-8 px-md rounded-lg border border-outline-variant text-label-sm text-on-surface-variant hover:text-on-surface disabled:opacity-60";

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });

export function AgencyAccessCard() {
  const [logins, setLogins] = useState<Login[] | null>(null);
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [secret, setSecret] = useState<Secret | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [origin, setOrigin] = useState("");

  const load = useCallback(async () => {
    const res = await fetch("/api/crm/agency-logins").catch(() => null);
    if (res?.ok) setLogins((await res.json()).logins);
    else setError("Couldn't load the logins. Reload the page to try again.");
  }, []);
  useEffect(() => {
    setOrigin(window.location.origin);
    void load();
  }, [load]);

  async function send(url: string, body: unknown): Promise<boolean> {
    setBusy(true);
    setError(null);
    setCopied(false);
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    const data = await res?.json().catch(() => null);
    setBusy(false);
    if (!res?.ok) {
      setError(
        data?.error === "validation_error"
          ? "Enter the agency's name, and a username of 3 to 40 letters, numbers, dots or dashes."
          : (data?.message ?? "That didn't work. Try again."),
      );
      return false;
    }
    setSecret(data.password ? data : null);
    await load();
    return true;
  }

  const link = `${origin}/agency`;

  return (
    <div className="rounded-xl border border-outline-variant bg-surface-container-lowest p-lg space-y-md">
      <div>
        <h3 className="text-h3 text-on-surface">Agency access</h3>
        <p className="text-body-sm text-on-surface-variant">
          A separate sign-in for your marketing agency. It opens one page, <span className="font-semibold">{link}</span>, showing Meta leads by
          campaign, stage, status and quality. It never shows names, phone numbers, emails, consultants, notes or amounts, and it can&apos;t open
          the rest of DesGro.
        </p>
      </div>

      {error && <p role="alert" className="text-label-sm text-error">{error}</p>}

      {secret && (
        <div role="status" className="rounded-lg border border-primary p-md space-y-xs">
          <p className="text-label-sm font-semibold text-on-surface">Copy this now. The password won&apos;t be shown again.</p>
          <p className="text-body-md text-on-surface">Username: <code>{secret.username}</code></p>
          <p className="text-body-md text-on-surface">Password: <code>{secret.password}</code></p>
          <button
            className={ghost}
            onClick={() =>
              navigator.clipboard
                .writeText(`${link}\nUsername: ${secret.username}\nPassword: ${secret.password}`)
                .then(() => setCopied(true), () => setError("Couldn't copy. Select the text and copy it."))
            }
          >
            {copied ? "Copied" : "Copy sign-in details"}
          </button>
        </div>
      )}

      {logins && logins.length > 0 && (
        <ul className="divide-y divide-outline-variant border-y border-outline-variant">
          {logins.map((l) => (
            <li key={l.id} className="flex flex-wrap items-center gap-sm py-sm">
              <div className="flex-1 min-w-[12rem]">
                <div className="text-body-md font-semibold text-on-surface">{l.name}{!l.active && " (off)"}</div>
                <div className="text-label-sm text-on-surface-variant">
                  {l.username} · {l.lastLoginAt ? `last signed in ${when(l.lastLoginAt)}` : "never signed in"}
                </div>
              </div>
              <button
                className={ghost}
                disabled={busy}
                onClick={() => {
                  if (window.confirm(`Make a new password for ${l.name}? The old one stops working and they are signed out.`))
                    void send(`/api/crm/agency-logins/${l.id}`, { action: "reset_password" });
                }}
              >
                New password
              </button>
              <button className={ghost} disabled={busy} onClick={() => void send(`/api/crm/agency-logins/${l.id}`, { action: l.active ? "disable" : "enable" })}>
                {l.active ? "Turn off" : "Turn on"}
              </button>
            </li>
          ))}
        </ul>
      )}

      <form
        className="flex flex-wrap items-end gap-sm"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await send("/api/crm/agency-logins", { name, username })) {
            setName("");
            setUsername("");
          }
        }}
      >
        <label className="flex-1 min-w-[12rem] text-label-sm text-on-surface-variant">
          Agency name
          <input className={input} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="flex-1 min-w-[12rem] text-label-sm text-on-surface-variant">
          Username
          <input className={input} value={username} autoCapitalize="none" onChange={(e) => setUsername(e.target.value)} />
        </label>
        <button className="h-9 px-md rounded-lg bg-primary text-on-primary text-label-sm font-semibold disabled:opacity-60" disabled={busy || !name.trim() || !username.trim()}>
          Create login
        </button>
      </form>
    </div>
  );
}
