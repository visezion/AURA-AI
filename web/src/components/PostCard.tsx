import { CalendarClock, CheckCircle2, Trash2, Undo2 } from "lucide-react";
import { deletePost, markPublished, schedulePost, unschedulePost, updatePostBody } from "@/app/actions";
import type { Post } from "@/db/schema";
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

const SOURCE_LABEL = { manual: "Written by you", template: "Template draft", ai: "Written by Claude" } as const;

export function PostCard({ post, productName }: { post: Post; productName?: string }) {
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

      {post.status === "published" ? (
        <p className="whitespace-pre-wrap text-sm leading-relaxed text-stone-800 dark:text-stone-200">{post.body}</p>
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
            <span>{post.body.length} characters</span>
            <SubmitButton className={btnGhost} pendingText="Saving…">
              Save text
            </SubmitButton>
          </div>
        </form>
      )}

      <footer className="mt-3 flex flex-wrap items-center gap-2 border-t border-stone-100 pt-3 dark:border-stone-800">
        <CopyButton text={post.body} className={btnGhost} />
        {post.status !== "published" && (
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
        {post.status !== "published" && (
          <form action={markPublished.bind(null, post.id)}>
            <SubmitButton className={btnGhost}>
              <CheckCircle2 className="size-4" aria-hidden /> I posted it
            </SubmitButton>
          </form>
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
