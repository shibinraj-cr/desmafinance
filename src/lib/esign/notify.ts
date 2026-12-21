import { prisma } from "@/lib/prisma";
import { fillTemplate } from "@/lib/crm";
import { recordLeadActivity } from "@/lib/crm-activity";
import { friendlySmtpError, getEmailConfig, sendEmail } from "@/lib/mailer";
import { EMAIL_OPTED_OUT_MESSAGE, isEmailOptedOut } from "@/lib/email-consent";
import { renderTemplatePreview } from "@/lib/wa/cloud-provider";
import { findOrCreateConversationForLead } from "@/lib/wa/mirror";
import { sendWaMessage } from "@/lib/wa/send";
import type { WaTemplateSpec } from "@/lib/wa/template-spec";
import { formatLongDate } from "@/lib/esign/merge-values";
import { agreementWaParams, maskEmail, maskPhone } from "@/lib/esign/requests";

/**
 * Sending a signer their link: an email and, for the client, the template's
 * approved WhatsApp message.
 *
 * Each channel is tried independently and reported separately — one failing
 * never stops the other, and the caller records exactly what reached whom.
 * WhatsApp only ever SENDS an approved template through the existing
 * conversation code; nothing here touches the webhook or WABA settings.
 */

export type ChannelResult = {
  channel: "email" | "whatsapp";
  ok: boolean;
  /** Masked recipient, safe for the audit trail. */
  to: string | null;
  detail?: string;
};

export const DEFAULT_EMAIL_SUBJECT = "Your {agreement} from DESMA is ready to sign";
export const DEFAULT_EMAIL_BODY = [
  "Dear {name},",
  "",
  "Your {agreement} from DESMA International is ready for you to review and sign.",
  "",
  "Open it here:",
  "{link}",
  "",
  "This link is personal to you and works until {expires}. You will be asked for a one-time code before signing.",
  "",
  "If you have any questions, reply to this email or call your DESMA consultant.",
  "",
  "Regards,",
  "DESMA International",
].join("\n");

type NotifyInput = {
  request: { id: string; reference: string; expiresAt: Date; message: string | null; leadId: string | null };
  template: { name: string; emailSubject: string | null; emailBody: string | null; whatsappTemplateName: string | null };
  signer: { id: string; role: string; name: string; email: string | null; phone: string | null };
  link: string;
  token: string;
  /** Staff member sending, or null for an automatic hand-off. */
  actorId: string | null;
};

export async function notifySigner(input: NotifyInput): Promise<ChannelResult[]> {
  const results: ChannelResult[] = [];
  if (input.signer.email) results.push(await sendInviteEmail(input));
  if (input.signer.role === "Client" && input.template.whatsappTemplateName && input.request.leadId) {
    results.push(await sendInviteWhatsApp(input));
  }
  return results;
}

function inviteVars(input: NotifyInput) {
  return {
    name: input.signer.name,
    first_name: input.signer.name.split(/\s+/)[0] ?? input.signer.name,
    agreement: input.template.name,
    reference: input.request.reference,
    link: input.link,
    expires: formatLongDate(input.request.expiresAt),
  };
}

/** The email text: the template's wording (or ours), the staff note, and always the link. */
export function inviteEmail(input: Pick<NotifyInput, "template" | "request" | "signer" | "link">): { subject: string; text: string } {
  const vars = inviteVars(input as NotifyInput);
  const subject = fillTemplate(input.template.emailSubject || DEFAULT_EMAIL_SUBJECT, vars).replace(/\s+/g, " ").trim();
  let text = fillTemplate(input.template.emailBody || DEFAULT_EMAIL_BODY, vars);
  // A custom body that forgot {link} would send an email the client cannot act on.
  if (!text.includes(input.link)) text += `\n\nOpen and sign your agreement here:\n${input.link}`;
  if (input.request.message?.trim()) text = `${input.request.message.trim()}\n\n${text}`;
  return { subject, text };
}

async function sendInviteEmail(input: NotifyInput): Promise<ChannelResult> {
  const to = input.signer.email!;
  const base = { channel: "email" as const, to: maskEmail(to) };
  const cfg = await getEmailConfig().catch(() => null);
  if (!cfg) return { ...base, ok: false, detail: "Email is not set up (CRM → Settings → Integrations)." };
  // An address that may not be emailed is never sent the invite (the signing
  // link can be shared another way the person agreed to).
  if (await isEmailOptedOut(to)) return { ...base, ok: false, detail: EMAIL_OPTED_OUT_MESSAGE };
  const { subject, text } = inviteEmail(input);
  try {
    const { messageId } = await sendEmail(cfg, { to, subject, text });
    if (input.request.leadId) {
      // Logged like any CRM email so it shows on the timeline and counts
      // against the daily Gmail quota ("delivery: gmail").
      await recordLeadActivity({
        leadId: input.request.leadId,
        actorId: input.actorId,
        type: "EMAIL_SENT",
        summary: `Agreement sent for signature: ${input.request.reference}`,
        metadata: { channel: "email", via: "esign", delivery: "gmail", to, messageId, esignRequestId: input.request.id },
      });
    }
    return { ...base, ok: true };
  } catch (e) {
    return { ...base, ok: false, detail: friendlySmtpError(e) };
  }
}

async function sendInviteWhatsApp(input: NotifyInput): Promise<ChannelResult> {
  const name = input.template.whatsappTemplateName!;
  const lead = await prisma.lead.findUnique({
    where: { id: input.request.leadId! },
    select: { id: true, phoneE164: true, assignedToId: true, whatsappOptedOutAt: true, whatsappUndeliverableAt: true },
  });
  const base = { channel: "whatsapp" as const, to: maskPhone(lead?.phoneE164) };
  if (!lead?.phoneE164) return { ...base, ok: false, detail: "The lead has no phone number." };
  if (lead.whatsappOptedOutAt) return { ...base, ok: false, detail: "The client opted out of WhatsApp messages." };
  if (lead.whatsappUndeliverableAt) return { ...base, ok: false, detail: "This number is marked as not on WhatsApp." };

  const tpl = await prisma.waTemplate.findFirst({
    where: { name, status: "APPROVED" },
    select: { name: true, language: true, spec: true },
  });
  if (!tpl) return { ...base, ok: false, detail: `WhatsApp template "${name}" is not approved by Meta yet.` };
  const spec = tpl.spec as unknown as WaTemplateSpec | null;
  if (!spec?.body) return { ...base, ok: false, detail: `WhatsApp template "${name}" has no saved wording in DesGro; sync templates first.` };

  const vals = {
    clientName: input.signer.name,
    agreementName: input.template.name,
    link: input.link,
    token: input.token,
    expires: formatLongDate(input.request.expiresAt),
  };
  const params = agreementWaParams(spec, vals);
  if (!params) {
    return { ...base, ok: false, detail: `WhatsApp template "${name}" has placeholders an agreement cannot fill.` };
  }

  const conv = await findOrCreateConversationForLead({ id: lead.id, phoneE164: lead.phoneE164, assignedToId: lead.assignedToId });
  if (!conv.ok) return { ...base, ok: false, detail: "This number's WhatsApp thread belongs to another lead." };

  // The inbox copy shows the link without its token: the token is a
  // credential and should live only in the message the client received.
  const masked = agreementWaParams(spec, { ...vals, link: input.link.replace(input.token, "••••"), token: "••••" }) ?? params;
  const out = await sendWaMessage({
    conversationId: conv.conversationId,
    sentById: input.actorId,
    template: `${tpl.name}:${tpl.language}`,
    templateParams: params,
    renderedBody: renderTemplatePreview(spec.body, masked),
  });
  if (out.ok) return { ...base, ok: true };
  return {
    ...base,
    ok: false,
    detail:
      out.reason === "unsupported"
        ? "WhatsApp Cloud API is not switched on, so WhatsApp could not be used."
        : out.detail || "WhatsApp did not accept the message.",
  };
}

/** Email a DESMA signer that it is their turn, with a link into DesGro (not a credential). */
export async function notifyInternalSigner(input: {
  request: { id: string; reference: string; expiresAt: Date };
  template: { name: string };
  signer: { name: string; email: string | null };
  clientName: string;
  link: string;
}): Promise<ChannelResult[]> {
  if (!input.signer.email) return [];
  const base = { channel: "email" as const, to: maskEmail(input.signer.email) };
  const cfg = await getEmailConfig().catch(() => null);
  if (!cfg) return [{ ...base, ok: false, detail: "Email is not set up (CRM → Settings → Integrations)." }];
  const first = input.signer.name.split(/\s+/)[0] ?? input.signer.name;
  try {
    await sendEmail(cfg, {
      to: input.signer.email,
      subject: `Please sign: ${input.template.name} for ${input.clientName}`,
      text: [
        `Hi ${first},`,
        "",
        `The ${input.template.name} for ${input.clientName} needs DESMA's part before it goes to the client.`,
        "",
        "Open it in DesGro, fill in DESMA's fields and sign:",
        input.link,
        "",
        `The client receives their link as soon as you finish. It has to be done by ${formatLongDate(input.request.expiresAt)}.`,
      ].join("\n"),
    });
    return [{ ...base, ok: true }];
  } catch (e) {
    return [{ ...base, ok: false, detail: friendlySmtpError(e) }];
  }
}

/** The one-time code that opens a signing session. */
export async function sendOtpEmail(to: string, name: string, code: string, agreementName: string): Promise<void> {
  const cfg = await getEmailConfig().catch(() => null);
  if (!cfg) throw new Error("Email is not set up.");
  await sendEmail(cfg, {
    to,
    subject: `${code} is your DESMA signing code`,
    text: [
      `Dear ${name},`,
      "",
      `Your one-time code to open and sign your ${agreementName} is:`,
      "",
      code,
      "",
      "It works for 10 minutes. If you did not ask for it, ignore this email — nobody can sign without it.",
      "",
      "DESMA International",
    ].join("\n"),
  });
}

/**
 * The signed-copy email. The candidate's name is in the subject so a shared
 * inbox (hello@desma.in gets every signed agreement) can tell them apart.
 */
export function signedCopyEmail(input: {
  templateName: string;
  candidateName: string | null;
  recipientName: string;
  verifyUrl: string;
}): { subject: string; text: string } {
  const candidate = input.candidateName?.replace(/\s+/g, " ").trim();
  const agreement = candidate ? `${input.templateName} for ${candidate}` : input.templateName;
  return {
    subject: `Signed: ${agreement}`,
    text: [
      `Dear ${input.recipientName || "Sir/Madam"},`,
      "",
      `The ${agreement} has been signed by everyone. The signed copy is attached; its last page is the certificate of completion.`,
      "",
      `Anyone can confirm the file is genuine and unchanged at: ${input.verifyUrl}`,
      "",
      "DESMA International",
    ].join("\n"),
  };
}

/** Everyone gets the signed agreement, with the certificate inside. */
export async function sendSignedCopies(input: {
  reference: string;
  templateName: string;
  /** The client who signed; null when the agreement has no client signer or lead. */
  candidateName: string | null;
  recipients: Array<{ name: string; email: string }>;
  pdf: Uint8Array;
  verifyUrl: string;
}): Promise<ChannelResult[]> {
  const cfg = await getEmailConfig().catch(() => null);
  const out: ChannelResult[] = [];
  const seen = new Set<string>();
  for (const r of input.recipients) {
    const key = r.email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const base = { channel: "email" as const, to: maskEmail(r.email) };
    if (!cfg) {
      out.push({ ...base, ok: false, detail: "Email is not set up." });
      continue;
    }
    try {
      await sendEmail(cfg, {
        to: r.email,
        ...signedCopyEmail({
          templateName: input.templateName,
          candidateName: input.candidateName,
          recipientName: r.name,
          verifyUrl: input.verifyUrl,
        }),
        attachments: [{ filename: `${input.reference.replace(/[\\/:*?"<>|]+/g, "-")}.pdf`, content: Buffer.from(input.pdf), contentType: "application/pdf" }],
      });
      out.push({ ...base, ok: true });
    } catch (e) {
      out.push({ ...base, ok: false, detail: friendlySmtpError(e) });
    }
  }
  return out;
}
