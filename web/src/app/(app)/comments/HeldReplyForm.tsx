"use client";

import { useActionState } from "react";
import { SubmitButton } from "@/components/client";
import { btnPrimary, input } from "@/components/ui";
import { sendHeldReply, type CommentActionState } from "./actions";

export function HeldReplyForm({ id, draft, canSend }: { id: number; draft: string; canSend: boolean }) {
  const [state, action] = useActionState<CommentActionState, FormData>(sendHeldReply, null);
  return (
    <form action={action} className="mt-2 space-y-2">
      <input type="hidden" name="id" value={id} />
      <textarea name="reply" defaultValue={draft} rows={3} className={input} aria-label="Reply" disabled={!canSend} />
      <div className="flex items-center gap-3">
        {canSend && (
          <SubmitButton className={btnPrimary} pendingText="Posting…">
            Send reply
          </SubmitButton>
        )}
        {state && <span className={`text-sm ${state.ok ? "text-emerald-700 dark:text-emerald-400" : "text-red-700 dark:text-red-400"}`}>{state.message}</span>}
      </div>
    </form>
  );
}
