import { connectorFetch, healthFromError, toBlob } from "./http";
import { ConnectorError, mediaKind, readWholeMedia, type HealthResult, type PublishInput, type PublishMedia, type PublishResult, type PublishingConnector } from "./types";

/**
 * Telegram Bot API (official). Sources: core.telegram.org/bots/api (sendMessage, sendPhoto, sendVideo, getChat,
 * getChatMember, getChatMemberCount). Posts to a channel where the owner made the bot an administrator that may
 * post messages. Uploads come from AURA's storage (no public address needed).
 */
const API = "https://api.telegram.org";
const SERVICE = "Telegram";
export const TELEGRAM_TEXT_MAX = 4096;
export const TELEGRAM_CAPTION_MAX = 1024;

type TgResult<T> = { ok: boolean; result?: T; description?: string; error_code?: number; parameters?: { retry_after?: number } };
type TgMessage = { message_id: number; chat?: { username?: string } };

/** "@name", a numeric id like -1001234567890, or a t.me link, as the Bot API's chat_id. */
export function telegramChatId(raw: string): string {
  const t = raw.trim();
  const link = t.match(/^(?:https?:\/\/)?t\.me\/([A-Za-z0-9_]{4,})\/?$/);
  if (link) return `@${link[1]}`;
  if (/^-?\d{5,}$/.test(t)) return t;
  return t.startsWith("@") ? t : `@${t}`;
}

export function createTelegramConnector(opts: { botToken: string; chatId: string }): PublishingConnector {
  const chatId = telegramChatId(opts.chatId);
  const base = `${API}/bot${opts.botToken}`;

  async function call<T>(method: string, body: Record<string, unknown> | FormData, sends = false, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
    const form = body instanceof FormData;
    const res = await connectorFetch(SERVICE, `${base}/${method}`, {
      method: "POST",
      headers: form ? {} : { "Content-Type": "application/json" },
      body: form ? body : JSON.stringify(body),
      sends,
      signal,
      timeoutMs,
    });
    const j = (await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }))) as TgResult<T>;
    if (j.ok && j.result !== undefined) return j.result;
    const why = (j.description ?? `HTTP ${res.status}`).slice(0, 300);
    if (res.status === 429 || j.error_code === 429) throw new ConnectorError(`Telegram rate limit reached; will retry${j.parameters?.retry_after ? ` in ${j.parameters.retry_after}s` : " later"}.`, true);
    if (res.status === 401 || j.error_code === 401) throw new ConnectorError(`Telegram rejected the bot token — create a new token with @BotFather and reconnect. (${why})`, false, false, true);
    if (res.status >= 500) throw new ConnectorError(`Telegram is unavailable (HTTP ${res.status}).`, true);
    throw new ConnectorError(`Telegram refused: ${why}.`, false);
  }

  const link = (m: TgMessage) => {
    const user = m.chat?.username ?? (chatId.startsWith("@") ? chatId.slice(1) : "");
    return user ? `https://t.me/${user}/${m.message_id}` : "";
  };

  async function sendMedia(media: PublishMedia, caption: string, signal?: AbortSignal): Promise<TgMessage> {
    const video = mediaKind(media) === "video";
    const bytes = await readWholeMedia(media, video ? 50 * 1024 * 1024 : 10 * 1024 * 1024);
    const form = new FormData();
    form.append("chat_id", chatId);
    if (caption) form.append("caption", caption);
    if (video) form.append("supports_streaming", "true");
    form.append(video ? "video" : "photo", toBlob(bytes, media.mime), `${media.assetId}.${media.mime.split("/")[1] ?? "bin"}`);
    return call<TgMessage>(video ? "sendVideo" : "sendPhoto", form, true, signal, 180_000);
  }

  return {
    capabilities: { publish: true, metrics: false, email: false },

    async check(): Promise<HealthResult> {
      try {
        const me = await call<{ id: number; username?: string }>("getMe", {});
        const chat = await call<{ title?: string; username?: string; type?: string }>("getChat", { chat_id: chatId });
        const member = await call<{ status?: string; can_post_messages?: boolean }>("getChatMember", { chat_id: chatId, user_id: me.id });
        const canPost = member.status === "creator" || (member.status === "administrator" && (chat.type !== "channel" || member.can_post_messages !== false));
        if (!canPost) return { ok: false, status: "restricted", error: `Make @${me.username ?? "the bot"} an administrator of ${chat.title ?? chatId} with permission to post messages.` };
        return { ok: true, status: "operational", accountLabel: `${chat.title ?? chatId}${chat.username ? ` (@${chat.username})` : ""} via @${me.username ?? "bot"}` };
      } catch (err) {
        return healthFromError(err);
      }
    },

    async publish(input: PublishInput, signal?: AbortSignal): Promise<PublishResult> {
      const text = input.text.trim().slice(0, TELEGRAM_TEXT_MAX);
      if (input.media) {
        // A caption stops at 1,024 characters: longer text follows as its own message right after the media.
        const fits = text.length <= TELEGRAM_CAPTION_MAX;
        const m = await sendMedia(input.media, fits ? text : "", signal);
        if (fits) return { externalId: String(m.message_id), url: link(m), mediaNote: "attached" };
        const t = await call<TgMessage>("sendMessage", { chat_id: chatId, text }, true, signal);
        return { externalId: String(t.message_id), url: link(t), mediaNote: "attached (sent just before the text)" };
      }
      const m = await call<TgMessage>("sendMessage", { chat_id: chatId, text, link_preview_options: { is_disabled: false } }, true, signal);
      return { externalId: String(m.message_id), url: link(m) };
    },

    /** The Bot API cannot read channel posts back; a message it accepted is reported as existing. */
    async getStatus() {
      return { exists: true };
    },

    async getAudience() {
      const n = await call<number>("getChatMemberCount", { chat_id: chatId });
      return { followers: n, account: chatId };
    },
  };
}
