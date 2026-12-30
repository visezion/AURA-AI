import { CalendarClock, CheckCircle2, ExternalLink, ThumbsDown, ThumbsUp, Trash2, Undo2 } from "lucide-react";
import { deletePost, markPublished, schedulePost, setPostMedia, unschedulePost, updatePostBody } from "@/app/actions";
import { markPostExample } from "@/app/(app)/teach/actions";
import type { Channel, Post } from "@/db/schema";
import { CHANNEL_LABELS } from "@/lib/copy";
import { parsePostMedia } from "@/server/connectors/media";
import type { MediaChoice, PostMediaView } from "@/server/creative/post-media-view";
import { ConfirmButton, CopyButton, SubmitButton } from "./client";
import {
  ChannelBadge,
  StatusBadge,
  btnDanger,
  btnGhost,
  btnSecondary,
  formatDateTime,
  input,
  toLocalInput,
} from "./ui";

const SOURCE_LABEL = { manual: "Written by you", template: "Template draft", ai: "Written by AI" } as const;

const LOCKED = new Set<string>(["published", "simulated", "publishing"]);
const CAN_SCHEDULE = new Set<string>(["draft", "scheduled", "manual", "failed"]);
const CAN_MARK = new Set<string>(["draft", "scheduled", "manual"]);

/** `example`: whether the owner marked this post "more like this" (like) or "never like this" (dislike). */
export function PostCard({
  post,
  productName,
  media,
  choices = [],
  example = null,
}: {
  post: Post;
  productName?: string;
  media?: PostMediaView;
  choices?: MediaChoice[];
  example?: "like" | "dislike" | null;
}) {
  const text = parsePostMedia(post.body).text;
  const options = choices.filter((c) => c.productId === post.productId || c.productId === null);
  const defaultWhen = post.scheduledAt ?? nextMorning();
  return (
    <article className="rounded-xl border border-stone-200 bg-white p-4 shadow-sm dark:border-stone-800 dark:bg-stone-900">
      <header className="mb-3 flex flex-wrap items-center gap-2 text-xs text-stone-500 dark:text-stone-400">
        <ChannelBadge channel={post.channel} />
        <StatusBadge status={post.status} />
        {productName && <span className="font-medium text-stone-700 dark:text-stone-300">{productName}</span>}
        <span>· {SOURCE_LABEL[post.source]}</span>
        {post.status === "scheduled" && post.scheduledAt && (
          <span className="ml-auto inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-300">
            <CalendarClock className="size-3.5" aria-hidden /> {formatDateTime(post.scheduledAt)}
          </span>
        )}
        {post.status === "published" && post.publishedAt && (
          <span className="ml-auto">Posted {formatDateTime(post.publishedAt)}</span>
        )}
      </header>

      {post.status === "simulated" && (
        <p className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-200">
          Simulated (safe testing) — not posted
        </p>
      )}
      {(post.status === "failed" || post.status === "manual") && post.lastError && (
        <p role="status" className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800 dark:bg-red-950 dark:text-red-200">
          {post.status === "manual" ? "Needs manual posting: " : "Failed: "}
          {post.lastError}
        </p>
      )}
      {post.externalUrl && (
        <p className="mb-3 text-xs">
          <a href={post.externalUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-teal-700 hover:underline dark:text-teal-400">
            View on {CHANNEL_LABELS[post.channel as Channel] ?? post.channel} <ExternalLink className="size-3.5" aria-hidden />
          </a>
        </p>
      )}

      {LOCKED.has(post.status) ? (
        <p className="whitespace-pre-wrap text-sm leading-relaxed text-stone-800 dark:text-stone-200">{text}</p>
      ) : (
        <form action={updatePostBody.bind(null, post.id)} className="space-y-2">
          <label className="sr-only" htmlFor={`body-${post.id}`}>
            Post text
          </label>
          <textarea
            id={`body-${post.id}`}
            name="body"
            defaultValue={post.body}
            rows={Math.min(12, Math.max(3, post.body.split("\n").length + 1))}
            className={`${input} font-[inherit] leading-relaxed`}
          />
          <div className="flex justify-between text-xs text-stone-400">
            <span>{text.length} characters</span>
            <SubmitButton className={btnGhost} pendingText="Saving…">
              Save text
            </SubmitButton>
          </div>
        </form>
      )}

      {media && (
        <div className="mt-3 flex items-start gap-3">
          {media.kind === "video" ? (
            <video src={media.url} controls preload="metadata" className="max-h-40 rounded-lg border border-stone-200 dark:border-stone-700" />
          ) : (
            // eslint-disable-next-line @next/next/no-img-element -- served by AURA's own tenant-checked /media route
            <img src={media.url} alt={media.title} className="max-h-40 rounded-lg border border-stone-200 dark:border-stone-700" />
          )}
          <p className="text-xs text-stone-500 dark:text-stone-400">
            Attached {media.kind}: {media.title}
          </p>
        </div>
      )}
      {!LOCKED.has(post.status) && (media || options.length > 0) && (
        <form action={setPostMedia.bind(null, post.id)} className="mt-2 flex flex-wrap items-center gap-2">
          <label className="sr-only" htmlFor={`media-${post.id}`}>
            Image or video
          </label>
          <select id={`media-${post.id}`} name="assetId" defaultValue={media?.id ?? ""} className={`${input} w-auto max-w-xs py-1.5`}>
            <option value="">No image or video</option>
            {media && !options.some((o) => o.id === media.id) && <option value={media.id}>{media.title}</option>}
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.kind === "video" ? "Video: " : ""}
                {o.title}
              </option>
            ))}
          </select>
          <SubmitButton className={btnGhost} pendingText="Saving…">
            {media ? "Change or remove" : "Attach"}
          </SubmitButton>
        </form>
      )}

      <footer className="mt-3 flex flex-wrap items-center gap-2 border-t border-stone-100 pt-3 dark:border-stone-800">
        <CopyButton text={text} className={btnGhost} />
        {CAN_SCHEDULE.has(post.status) && (
          <form action={schedulePost.bind(null, post.id)} className="flex items-center gap-2">
            <label className="sr-only" htmlFor={`when-${post.id}`}>
              Schedule for
            </label>
            <input
              id={`when-${post.id}`}
              type="datetime-local"
              name="scheduledAt"
              defaultValue={toLocalInput(defaultWhen)}
              className={`${input} w-auto py-1.5`}
              required
            />
            <SubmitButton className={btnSecondary}>{post.status === "scheduled" ? "Reschedule" : "Schedule"}</SubmitButton>
          </form>
        )}
        {post.status === "scheduled" && (
          <form action={unschedulePost.bind(null, post.id)}>
            <SubmitButton className={btnGhost}>
              <Undo2 className="size-4" aria-hidden /> Back to draft
            </SubmitButton>
          </form>
        )}
        {CAN_MARK.has(post.status) && (
          <form action={markPublished.bind(null, post.id)}>
            <SubmitButton className={btnGhost}>
              <CheckCircle2 className="size-4" aria-hidden /> I posted it
            </SubmitButton>
          </form>
        )}
        {text.trim() && (
          <>
            <form action={markPostExample.bind(null, post.id, "like")}>
              <SubmitButton
                className={`${btnGhost} ${example === "like" ? "bg-teal-50 text-teal-800 dark:bg-teal-950 dark:text-teal-200" : ""}`}
                pressed={example === "like"}
                title="Aura will copy the tone and structure of this post"
              >
                <ThumbsUp className="size-4" aria-hidden /> More like this
              </SubmitButton>
            </form>
            <form action={markPostExample.bind(null, post.id, "dislike")}>
              <SubmitButton
                className={`${btnGhost} ${example === "dislike" ? "bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-200" : ""}`}
                pressed={example === "dislike"}
                title="Aura will avoid writing like this"
              >
                <ThumbsDown className="size-4" aria-hidden /> Never like this
              </SubmitButton>
            </form>
          </>
        )}
        <form action={deletePost.bind(null, post.id)} className="ml-auto">
          <ConfirmButton className={btnDanger} message="Delete this post?">
            <Trash2 className="size-4" aria-hidden />
            <span className="sr-only">Delete</span>
          </ConfirmButton>
        </form>
      </footer>
    </article>
  );
}

function nextMorning(): Date {
  const d = new Date(Date.now() + 86_400_000);
  d.setHours(9, 0, 0, 0);
  return d;
}
