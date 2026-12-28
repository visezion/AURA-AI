import type { Metadata } from "next";
import { BrandMark, ThemeStyle } from "@/components/brand";
import { brandIcons, installationBrand } from "@/server/branding";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getDb } from "@/db";
import { getSession } from "@/server/auth";
import { userCount } from "@/server/auth-core";
import LoginForm from "./LoginForm";

export async function generateMetadata(): Promise<Metadata> {
  const brand = await installationBrand();
  return { title: { absolute: `Sign in · ${brand.appName}` }, icons: brandIcons(brand) };
}
export const dynamic = "force-dynamic";

export default async function LoginPage() {
  const db = await getDb();
  if ((await userCount(db)) === 0) redirect("/setup");
  if (await getSession()) redirect("/");
  const brand = await installationBrand();
  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center px-5 py-12">
      <ThemeStyle color={brand.color} />
      <div className="mb-6">
        <BrandMark brand={brand} />
      </div>
      <h1 className="mb-1 text-2xl font-semibold tracking-tight">Sign in</h1>
      <p className="mb-6 text-sm text-stone-500 dark:text-stone-400">Use the account for your organization.</p>
      <div className="rounded-xl border border-stone-200 bg-white p-5 shadow-sm dark:border-stone-800 dark:bg-stone-900">
        <LoginForm />
      </div>
      <nav aria-label="Legal" className="mt-6 flex justify-center gap-4 text-xs text-stone-500 dark:text-stone-400">
        <Link href="/about" className="hover:underline">About</Link>
        <Link href="/privacy" className="hover:underline">Privacy</Link>
        <Link href="/terms" className="hover:underline">Terms</Link>
      </nav>
    </main>
  );
}
