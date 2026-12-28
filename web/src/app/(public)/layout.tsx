import Link from "next/link";

/** Public pages that app registrations (TikTok, Meta, Google, LinkedIn, Pinterest, X…) ask for: home, privacy, terms, data deletion. */
export default function PublicLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col text-stone-800 dark:text-stone-200">
      <header className="border-b border-stone-200 dark:border-stone-800">
        <div className="mx-auto flex max-w-3xl items-center justify-between px-5 py-4">
          <Link href="/about" className="flex items-center gap-2">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/brand/aura-logo.svg" alt="" width={32} height={32} className="size-8 rounded-lg" />
            <span className="text-lg font-semibold tracking-tight">Aura</span>
          </Link>
          <Link href="/login" className="text-sm font-medium text-teal-700 hover:underline dark:text-teal-400">
            Sign in
          </Link>
        </div>
      </header>
      <main className="mx-auto w-full max-w-3xl flex-1 px-5 py-10">{children}</main>
      <footer className="border-t border-stone-200 dark:border-stone-800">
        <nav aria-label="Legal" className="mx-auto flex max-w-3xl flex-wrap gap-x-5 gap-y-2 px-5 py-6 text-sm text-stone-500 dark:text-stone-400">
          <span>© {new Date().getFullYear()} Vicezion</span>
          <Link href="/about" className="hover:underline">About</Link>
          <Link href="/privacy" className="hover:underline">Privacy Policy</Link>
          <Link href="/terms" className="hover:underline">Terms of Service</Link>
          <Link href="/data-deletion" className="hover:underline">Data deletion</Link>
        </nav>
      </footer>
    </div>
  );
}
