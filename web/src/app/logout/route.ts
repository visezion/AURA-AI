import { getDb } from "@/db";
import { clearSessionCookie } from "@/server/auth";
import { destroySession } from "@/server/auth-core";
import { redirectTo } from "@/server/redirect";

export async function POST() {
  const token = await clearSessionCookie();
  await destroySession(await getDb(), token);
  return redirectTo("/login", 303);
}
