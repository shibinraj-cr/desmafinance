import { recordLeadActivity } from "../crm-activity";
import type { DmChannel } from "./webhook";

/** The timeline entry for a reply sent from the CRM inbox on Instagram / Messenger. */
export async function recordDmSent(a: { leadId: string; actorId: string; channel: DmChannel; mid: string | null }): Promise<void> {
  await recordLeadActivity({
    leadId: a.leadId,
    actorId: a.actorId,
    type: "DM_SENT",
    summary: `${a.channel === "messenger" ? "Messenger" : "Instagram"} message sent`,
    metadata: { channel: a.channel, via: "inbox", providerMessageId: a.mid },
  });
}
