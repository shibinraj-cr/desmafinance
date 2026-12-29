/**
 * One inbox list out of several.
 *
 * WhatsApp chats and Instagram / Messenger chats live in different tables and
 * are fetched separately, each newest first and each cut at its own page size.
 * Below the point where one list was cut, chats from it are missing — so rows
 * from the other list are dropped there too. Showing them would read as "this
 * is everything back to March" when WhatsApp stops at yesterday.
 */
export type MergeableRow = { lastMessageAt: string | null };

export function mergeInboxLists<T extends MergeableRow>(lists: { rows: T[]; hasMore: boolean }[]): {
  rows: T[];
  hasMore: boolean;
} {
  const at = (r: MergeableRow) => (r.lastMessageAt ? Date.parse(r.lastMessageAt) : -Infinity);
  let cutoff = -Infinity;
  for (const l of lists) {
    const last = l.rows[l.rows.length - 1];
    if (l.hasMore && last) cutoff = Math.max(cutoff, at(last));
  }
  const rows = lists
    .flatMap((l) => l.rows)
    .filter((r) => at(r) >= cutoff)
    .sort((a, b) => {
      const x = at(a);
      const y = at(b);
      return x === y ? 0 : y > x ? 1 : -1;
    });
  return { rows, hasMore: lists.some((l) => l.hasMore) };
}
