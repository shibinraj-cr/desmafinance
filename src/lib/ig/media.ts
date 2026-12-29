/**
 * Reading a DM attachment from Meta's CDN on the CRM's behalf.
 *
 * The stored link is provider data, so only Meta's own file hosts are fetched,
 * redirects included — otherwise this would read whatever our server can reach.
 * No token goes with it; the link carries its own signature, and expires.
 */
const META_MEDIA_HOSTS = ["fbcdn.net", "cdninstagram.com", "fbsbx.com"];
const MAX_REDIRECTS = 3;

export function isMetaMediaUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port || url.username) return false;
  return META_MEDIA_HOSTS.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`));
}

/** The file, or null when the link is not Meta's or no longer works. */
export async function openDmMedia(url: string, range: string | null): Promise<Response | null> {
  let next = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isMetaMediaUrl(next)) return null;
    const res = await fetch(next, {
      headers: range ? { range } : {},
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(25_000),
    }).catch(() => null);
    if (!res) return null;
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!location) return res.ok && res.body ? res : null;
    next = new URL(location, next).toString();
  }
  return null;
}
