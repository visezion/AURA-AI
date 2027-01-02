import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { getSession } from "@/server/auth";
import { sameOrigin } from "@/server/migrate/access";
import { rateLimit } from "@/server/rate-limit";
import { TALK_SPEECH_MAX, requestSpeech, talkVoiceOf } from "@/server/talk/voice";

export const dynamic = "force-dynamic";

const fail = (message: string, status: number) => NextResponse.json({ ok: false, message }, { status });

/**
 * One piece of a CMO answer, read aloud by the organisation's Kokoro voice: POST { text } returns audio/wav. A route
 * handler (not a Server Action) because the answer is audio; it checks the session and same-origin rule itself.
 */
export async function POST(request: Request) {
  if (!sameOrigin(request)) return fail("Forbidden", 403);
  const session = await getSession();
  if (!session) return fail("Please sign in again.", 401);
  let text = "";
  try {
    const body = (await request.json()) as { text?: unknown };
    text = typeof body.text === "string" ? body.text.replace(/\s+/g, " ").trim() : "";
  } catch {
    return fail("The request could not be read.", 400);
  }
  if (!text) return fail("Nothing to read.", 400);
  if (text.length > TALK_SPEECH_MAX) return fail("That piece is too long to read at once.", 413);
  const db = await getDb();
  if (!(await rateLimit(db, `talk-voice:${session.user.id}`, 300, 10 * 60))) return fail("The voice has read a lot in the last few minutes. Please wait a little.", 429);
  const r = await requestSpeech(db, { organizationId: session.organization.id, text, voice: talkVoiceOf(session.organization) }, { signal: request.signal });
  if (!r.ok) return fail(r.message, r.status);
  return new NextResponse(new Uint8Array(r.wav), {
    headers: { "content-type": "audio/wav", "content-length": String(r.wav.length), "cache-control": "private, max-age=86400" },
  });
}
