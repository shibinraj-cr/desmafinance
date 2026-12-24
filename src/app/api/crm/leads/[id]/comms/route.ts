import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { withApiHandler } from "@/lib/api";
import { HttpError, unauthorized, forbidden, notFound, badRequest } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess, canEditLead } from "@/lib/crm-rbac";
import { recordLeadActivity, type CrmActivityType } from "@/lib/crm-activity";
import { getEmailConfig, sendEmail } from "@/lib/mailer";
import { EMAIL_OPTED_OUT_MESSAGE, isEmailOptedOut } from "@/lib/email-consent";
import { desmaLearnRule, notConsentedMessage } from "@/lib/desma-learn/guards";

export const dynamic = "force-dynamic";
export const runtime = "nodejs"; // nodemailer (SMTP) for the server-side send path

const CALL_OUTCOMES = ["connected", "no_answer", "busy", "wrong_number"] as const;
const OUTCOME_LABEL: Record<string, string> = {
  connected: "Connected",
  no_answer: "No answer",
  busy: "Busy",
  wrong_number: "Wrong number",
};

const CommSchema = z.discriminatedUnion("channel", [
  z.object({
    channel: z.literal("email"),
    subject: z.string().max(300).optional(),
    body: z.string().max(10000).optional(),
  }),
  z.object({
    channel: z.literal("whatsapp"),
    body: z.string().max(10000).optional(),
  }),
  z.object({
    channel: z.literal("call"),
    outcome: z.enum(CALL_OUTCOMES),
    durationSec: z.number().int().min(0).max(86400).optional(),
    note: z.string().max(2000).optional(),
  }),
]);

// POST /api/crm/leads/[id]/comms — log/send a communication.
// Phase 1: deep links (mailto / wa.me / tel) + activity logging. There is no
// email/SMS provider wired in this repo; when one is added (Phase 2) the email
// branch can send server-side and degrade to mailto only when unset.
export const POST = withApiHandler(async (req: Request, { params }: { params: { id: string } }) => {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);

  const lead = await prisma.lead.findUnique({
    where: { id: params.id },
    select: { id: true, assignedToId: true, email: true, phone: true, phoneE164: true },
  });
  if (!lead) throw notFound();
  if (!canEditLead(access, lead, userId)) throw forbidden();

  const data = CommSchema.parse(await req.json().catch(() => null));

  // A DESMA LEARN learner is contacted only by the channels they ticked — by a
  // consultant as much as by an automation (src/lib/desma-learn/guards.ts).
  const desmaLearn = await desmaLearnRule({ leadId: lead.id, phoneE164: lead.phoneE164, email: lead.email });

  if (data.channel === "email") {
    if (!lead.email) throw badRequest("Lead has no email address", "no_email");
    if (desmaLearn && !desmaLearn.allowed.includes("email")) throw new HttpError(403, notConsentedMessage("email", desmaLearn), "not_consented");
    if (await isEmailOptedOut(lead.email)) throw new HttpError(403, EMAIL_OPTED_OUT_MESSAGE, "email_opted_out");
    const subject = data.subject ?? "";
    const body = data.body ?? "";

    // When a sender is configured AND there's actual content, deliver server-side
    // (the message lands in the lead's inbox and the team mailbox's Sent folder).
    // Otherwise fall back to a mailto deep link — and a content-less call (the
    // list-grid quick action) is always just an intent log, never a blank send.
    const cfg = body || subject ? await getEmailConfig() : null;
    if (cfg) {
      try {
        const { messageId } = await sendEmail(cfg, { to: lead.email, subject, text: body });
        await logComm(params.id, userId, "EMAIL_SENT", `Emailed ${lead.email}`, {
          to: lead.email,
          subject,
          body,
          delivery: "gmail",
          messageId,
        });
        return NextResponse.json({ channel: "email", delivery: "gmail", sentTo: lead.email });
      } catch (e) {
        throw badRequest(
          `Couldn't send the email: ${e instanceof Error ? e.message : "unknown error"}`,
          "email_send_failed",
        );
      }
    }

    const mailtoUrl =
      `mailto:${encodeURIComponent(lead.email)}` +
      `?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;

    await logComm(params.id, userId, "EMAIL_SENT", `Emailed ${lead.email}`, {
      to: lead.email,
      subject,
      body,
      delivery: "mailto",
    });
    return NextResponse.json({ channel: "email", mailtoUrl, delivery: "mailto" });
  }

  if (data.channel === "whatsapp") {
    if (!lead.phoneE164) throw badRequest("Lead has no usable phone number", "no_phone");
    if (desmaLearn && !desmaLearn.allowed.includes("whatsapp")) {
      throw new HttpError(403, notConsentedMessage("whatsapp", desmaLearn), "not_consented");
    }
    const text = data.body ?? "";
    const url = `https://wa.me/${lead.phoneE164.replace(/[^0-9]/g, "")}` + (text ? `?text=${encodeURIComponent(text)}` : "");

    // A wa.me link opens the consultant's own WhatsApp — DesGro never sees
    // whether a message actually went, so the timeline says what we KNOW (the
    // chat was opened) and `via: "wa_me"` keeps it distinguishable from a send
    // the Cloud API confirmed. It still counts as an outbound contact: the
    // consultant's business WhatsApp is an accepted first-contact channel.
    await logComm(params.id, userId, "WHATSAPP_SENT", `WhatsApp chat opened to ${lead.phoneE164} (wa.me)`, {
      to: lead.phoneE164,
      message: text,
      via: "wa_me",
    });
    return NextResponse.json({ channel: "whatsapp", url });
  }

  // call
  const outcomeLabel = OUTCOME_LABEL[data.outcome];
  await logComm(
    params.id,
    userId,
    "CALL_LOGGED",
    `Call logged: ${outcomeLabel}${data.durationSec ? ` (${data.durationSec}s)` : ""}`,
    { outcome: data.outcome, durationSec: data.durationSec ?? null, note: data.note ?? null },
  );
  // A call already made is always logged (it is the record of what happened),
  // but a learner who did not agree to calls gets no dialler link.
  const mayCall = !desmaLearn || desmaLearn.allowed.includes("call");
  return NextResponse.json({ channel: "call", telUrl: mayCall && lead.phone ? `tel:${lead.phone}` : null });
});

async function logComm(
  leadId: string,
  actorId: string,
  type: CrmActivityType,
  summary: string,
  metadata: Record<string, unknown>,
) {
  await recordLeadActivity({ leadId, actorId, type, summary, metadata });
}
