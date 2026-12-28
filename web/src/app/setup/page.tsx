import { Sparkles } from "lucide-react";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getDb } from "@/db";
import { userCount } from "@/server/auth-core";
import { ThemeStyle } from "@/components/brand";
import { installationBrand } from "@/server/branding";
import SetupForm from "./SetupForm";

export const metadata: Metadata = { title: "Set up Aura" };
export const dynamic = "force-dynamic";

export default async function SetupPage() {
  const db = await getDb();
  if ((await userCount(db)) > 0) redirect("/login");
  const brand = await installationBrand();
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-5 py-12">
      <ThemeStyle color={brand.color} />
      <div className="mb-6 flex items-center gap-2">
        <span className="grid size-9 place-items-center rounded-lg bg-teal-700 text-white">
          <Sparkles className="size-5" aria-hidden />
        </span>
        <span className="text-xl font-semibold tracking-tight">Aura</span>
      </div>
      <h1 className="mb-1 text-2xl font-semibold tracking-tight">Create the owner account</h1>
      <p className="mb-6 text-sm text-stone-500 dark:text-stone-400">
        This is a fresh installation. The owner can invite others and change settings later.
      </p>
      <div className="rounded-xl border border-stone-200 bg-white p-5 shadow-sm dark:border-stone-800 dark:bg-stone-900">
        <SetupForm />
      </div>
    </main>
  );
}
