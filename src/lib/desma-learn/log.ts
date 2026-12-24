/**
 * What a DESMA LEARN log line may say about an error: its name and code only.
 * A Prisma error's message can quote the call's arguments — a phone number or
 * an address — so the message itself is never logged.
 */
export function safeError(e: unknown): { error: string; code?: string } {
  if (!(e instanceof Error)) return { error: typeof e };
  const code = (e as { code?: unknown }).code;
  return typeof code === "string" ? { error: e.name, code } : { error: e.name };
}
