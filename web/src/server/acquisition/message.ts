import { publicBase } from "../agents/util";
import { unsubscribeToken } from "./tokens";

export const FOOTER_MARK = "\n\n-- \n";

export const unsubscribePageUrl = (messageId: number) => `${publicBase()}/b/u/${unsubscribeToken(messageId)}`;
/** Target of the List-Unsubscribe header: accepts the one-click POST (RFC 8058) without a session. */
export const unsubscribePostUrl = (messageId: number) => `${publicBase()}/api/b/u/${unsubscribeToken(messageId)}`;

export function buildFooter(f: { senderName: string; postalAddress: string; website: string; messageId: number }): string {
  const site = f.website ? ` on ${f.website.replace(/^https?:\/\//, "")}` : "";
  return [
    `${f.senderName}`,
    f.postalAddress.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(", "),
    `You are receiving this because this address is published as a public business contact${site}. This is a one-off business enquiry, not a mailing list.`,
    `Unsubscribe (we will not contact you again): ${unsubscribePageUrl(f.messageId)}`,
  ].join("\n");
}

/** The part of a stored body before the compliance footer (what a person may edit). */
export function mainText(body: string): string {
  const i = body.indexOf(FOOTER_MARK);
  return (i >= 0 ? body.slice(0, i) : body).trim();
}

export function composeBody(main: string, footer: string): string {
  return `${main.trim()}${FOOTER_MARK}${footer}`;
}

export const wordCount = (s: string) => (s.trim().match(/\S+/g) ?? []).length;
