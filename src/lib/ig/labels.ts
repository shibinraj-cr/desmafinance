/** DM wording and limits shared by the server and the inbox screen. No database imports: this ships to the browser. */
import type { DmChannel } from "./webhook";

export type DmChannelName = DmChannel;

const ATTACHMENT_LABEL: Record<string, string> = {
  image: "Photo",
  video: "Video",
  audio: "Voice message",
  file: "File",
  share: "Shared post",
  ig_post: "Shared post",
  story_mention: "Mentioned you in their story",
  reel: "Shared reel",
  ig_reel: "Shared reel",
  unsupported: "Message Meta doesn't share with other apps",
};

export function dmAttachmentLabel(type: string | null): string {
  return (type && ATTACHMENT_LABEL[type]) || "Attachment";
}

/** Why a text can't be sent on this channel, or null. Instagram counts BYTES, so emoji and Malayalam cost more. */
export function dmTextProblem(channel: DmChannel, text: string): string | null {
  if (!text.trim()) return "Type a message first.";
  if (channel === "instagram") {
    const bytes = new TextEncoder().encode(text).length;
    return bytes > 1000 ? "Too long for one Instagram message. Shorten it or send it in two parts." : null;
  }
  return text.length > 2000 ? "Too long for one Messenger message. Shorten it or send it in two parts." : null;
}
