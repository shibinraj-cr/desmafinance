import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { del, get, head, issueSignedToken, presignUrl } from "@vercel/blob";
import { prisma } from "./prisma";
import { normalizePhone } from "./crm";
import { canSeePage, type Permissions } from "./rbac";
import type { CrmAccess } from "./crm-rbac";
import { MARKETING_ADMIN_ROLE_NAME } from "./crm-uncontacted-alarm";
import { pickThreadLead } from "./wa/thread-lead";
import { MAX_RECORDING_BYTES, SYNC_WINDOW_MS, audioExtension, recordingSince } from "./call-recording";

/** Database and storage half of the call recordings; the rules are in call-recording.ts. */

export const CALL_RECORDINGS_PAGE = "/crm/call-recordings";

/** Hears every recording and may delete one: CRM admins, the Marketing Admin, or a role granted the page. */
export function canReviewCalls(access: CrmAccess, perms: Permissions): boolean {
  return (
    access.canManageCrm ||
    access.isSupervisor ||
    perms.roleName === MARKETING_ADMIN_ROLE_NAME ||
    canSeePage(perms, CALL_RECORDINGS_PAGE)
  );
}

export type IncomingCall = { phone: string | null; direction: "incoming" | "outgoing"; startedAt: Date; durationSec: number };

/** The lead each number belongs to: this BDE's own lead first, else the one a WhatsApp chat would be filed under. */
async function leadsForNumbers(phones: string[], userId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!phones.length) return out;
  const leads = await prisma.lead.findMany({
    where: { OR: [{ phoneE164: { in: phones } }, { altPhoneE164: { in: phones } }] },
    select: {
      id: true,
      assignedToId: true,
      createdAt: true,
      phoneE164: true,
      altPhoneE164: true,
      status: { select: { code: true } },
    },
  });
  for (const phone of phones) {
    const all = leads
      .filter((l) => l.phoneE164 === phone || l.altPhoneE164 === phone)
      .map((l) => ({ id: l.id, assignedToId: l.assignedToId, createdAt: l.createdAt, statusCode: l.status?.code ?? null }));
    const lead = pickThreadLead(all.filter((l) => l.assignedToId === userId)) ?? pickThreadLead(all);
    if (lead) out.set(phone, lead.id);
  }
  return out;
}

/**
 * File the phone's recent calls and return the ones whose recording is still
 * wanted. Calls from before the BDE agreed are dropped, and so is an unanswered
 * call with someone who isn't a lead: there is nothing in it for the CRM.
 */
export async function syncCalls(userId: string, since: Date, calls: IncomingCall[], now = new Date()) {
  const floor = new Date(Math.max(since.getTime(), now.getTime() - SYNC_WINDOW_MS));
  const recent = calls
    .filter((c) => c.startedAt >= floor && c.startedAt.getTime() <= now.getTime() + 10 * 60_000)
    .map((c) => ({ ...c, phoneE164: normalizePhone(c.phone) }));

  const leadOf = await leadsForNumbers(
    Array.from(new Set(recent.map((c) => c.phoneE164).filter((p): p is string => !!p))),
    userId,
  );
  await prisma.phoneCall.createMany({
    data: recent
      .map((c) => ({
        userId,
        direction: c.direction,
        phone: c.phone,
        phoneE164: c.phoneE164,
        startedAt: c.startedAt,
        durationSec: c.durationSec,
        leadId: (c.phoneE164 && leadOf.get(c.phoneE164)) || null,
        status: c.durationSec > 0 ? "waiting" : "unanswered",
      }))
      .filter((c) => c.durationSec > 0 || c.leadId),
    skipDuplicates: true,
  });

  const wanted = await prisma.phoneCall.findMany({
    where: { userId, startedAt: { gte: floor }, status: { in: ["waiting", "missing"] } },
    select: { id: true, startedAt: true },
  });
  return wanted.map((c) => ({ id: c.id, startedAt: c.startedAt.getTime() }));
}

/** Give calls from unknown numbers their lead once somebody has added one. */
export async function linkNewLeads(): Promise<void> {
  const open = await prisma.phoneCall.findMany({
    where: { leadId: null, phoneE164: { not: null }, status: { not: "deleted" } },
    orderBy: { startedAt: "desc" },
    take: 500,
    select: { userId: true, phoneE164: true },
    distinct: ["userId", "phoneE164"],
  });
  const byUser = new Map<string, string[]>();
  for (const c of open) byUser.set(c.userId, [...(byUser.get(c.userId) ?? []), c.phoneE164!]);
  for (const [userId, phones] of Array.from(byUser)) {
    for (const [phoneE164, leadId] of Array.from(await leadsForNumbers(phones, userId))) {
      await prisma.phoneCall.updateMany({ where: { userId, phoneE164, leadId: null }, data: { leadId } });
    }
  }
}

/**
 * A link the phone can PUT one recording to, straight into private storage (a
 * request to us is capped at 4.5 MB). The headers go along so that a change in
 * the storage API needs a server release, not a new app on every phone.
 */
export async function recordingUpload(call: { id: string; blobPathname: string | null }, contentType: string, sizeBytes: number) {
  const ext = audioExtension(contentType);
  if (!ext) return null;
  // A retry replaces its own half-finished file instead of leaving a stray one.
  const reuse = call.blobPathname?.endsWith(`.${ext}`) ? call.blobPathname : null;
  const pathname = reuse ?? `call-recordings/${call.id}/${randomUUID()}.${ext}`;
  const validUntil = Date.now() + 60 * 60 * 1000;
  const limits = { allowedContentTypes: [contentType], maximumSizeInBytes: Math.min(sizeBytes, MAX_RECORDING_BYTES) };
  const signed = await issueSignedToken({ pathname, operations: ["put"], validUntil, ...limits });
  const { presignedUrl } = await presignUrl(signed, {
    operation: "put",
    pathname,
    access: "private",
    validUntil,
    allowOverwrite: true,
    addRandomSuffix: false,
    ...limits,
  });
  await prisma.phoneCall.update({ where: { id: call.id }, data: { blobPathname: pathname, contentType } });
  return {
    url: presignedUrl,
    headers: { "x-vercel-blob-access": "private", "x-content-type": contentType, "x-api-version": "12" },
  };
}

/** Size of the stored file, or null when it isn't there. */
export async function storedSize(pathname: string): Promise<number | null> {
  try {
    return (await head(pathname)).size;
  } catch {
    return null;
  }
}

export async function openRecording(pathname: string, range: { start: number; end: number }) {
  const r = await get(pathname, { access: "private", headers: { range: `bytes=${range.start}-${range.end}` } });
  return r?.stream ?? null;
}

/**
 * Remove a recording for good; the call itself stays on record. Storage first:
 * if that fails the call must not claim the audio is gone.
 */
export async function deleteRecording(call: { id: string; blobPathname: string | null }, byUserId: string): Promise<void> {
  if (call.blobPathname) await del(call.blobPathname);
  await prisma.$transaction([
    prisma.phoneCall.update({
      where: { id: call.id },
      data: { status: "deleted", blobPathname: null, sizeBytes: null, deletedAt: new Date(), deletedById: byUserId },
    }),
    prisma.callRecordingAccess.create({ data: { callId: call.id, userId: byUserId, action: "delete" } }),
  ]);
}

/**
 * Tell whoever switched recording on for this BDE. At most one unread
 * notification per BDE and kind, so a phone with recording off doesn't fill the
 * list. Best effort: it never fails the phone's request.
 */
export async function notifyRecorderOwner(bdeId: string, kind: "call_recording_missing" | "call_delete_request"): Promise<void> {
  try {
    const recorder = await prisma.callRecorder.findUnique({
      where: { userId: bdeId },
      select: {
        enabledById: true,
        user: { select: { username: true, leadPulseRole: { select: { displayName: true } } } },
      },
    });
    if (!recorder?.enabledById) return;
    const view = kind === "call_recording_missing" ? "missing" : "requests";
    const linkUrl = `${CALL_RECORDINGS_PAGE}?view=${view}&bde=${bdeId}`;
    const unread = await prisma.crmNotification.count({
      where: { userId: recorder.enabledById, kind, linkUrl, readAt: null },
    });
    if (unread) return;
    const name = recorder.user.leadPulseRole?.displayName ?? recorder.user.username;
    await prisma.crmNotification.create({
      data: {
        userId: recorder.enabledById,
        kind,
        linkUrl,
        ...(kind === "call_recording_missing"
          ? { title: "A call has no recording", body: `${name}'s phone has an answered call without a recording. Check that call recording is still on.` }
          : { title: "Delete a personal call?", body: `${name} says a recorded call was personal and asks to have it deleted.` }),
      },
    });
  } catch {
    /* the call is on file either way */
  }
}

/** The signed-in person's switch, for every phone endpoint. */
export async function recorderFor(userId: string) {
  const recorder = await prisma.callRecorder.findUnique({ where: { userId } });
  return { recorder, since: recordingSince(recorder) };
}

export const callListInclude = {
  user: { select: { username: true, leadPulseRole: { select: { displayName: true } } } },
  lead: { select: { id: true, candidateName: true } },
} satisfies Prisma.PhoneCallInclude;
