import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { clearSessionCookie } from "@/server/auth";
import { destroySession } from "@/server/auth-core";

export async function POST(request: Request) {
  const token = await clearSessionCookie();
  await destroySession(await getDb(), token);
  return NextResponse.redirect(new URL("/login", request.url), 303);
}
