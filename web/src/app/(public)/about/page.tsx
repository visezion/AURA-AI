import type { Metadata } from "next";
import Link from "next/link";
import { linkClass } from "../legal";

export const metadata: Metadata = { title: "About Aura" };

/** Public home page for app registrations (Google, TikTok and Meta reviewers need a page that explains the app without signing in). */
export default function AboutPage() {
  return (
    <article className="space-y-6 text-sm leading-6">
      <div className="flex items-center gap-4">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/brand/aura-logo.svg" alt="Aura logo" width={64} height={64} className="size-16 rounded-2xl" />
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Aura</h1>
          <p className="text-stone-500 dark:text-stone-400">Marketing assistant by Vicezion</p>
        </div>
      </div>
      <p>
        Aura is the marketing tool Vicezion uses for its own products. It writes posts and articles, makes pictures and short vertical videos, and
        publishes them on a schedule to the social media accounts and websites we own, so our team does not have to upload each one by hand.
      </p>
      <section className="space-y-2">
        <h2 className="font-semibold">How it uses social media platforms</h2>
        <ul className="list-disc space-y-1 pl-5">
          <li>A team member signs in to Aura and connects one of our accounts with the platform&apos;s official sign-in (OAuth) and approves access.</li>
          <li>Aura publishes our own posts and videos to that account through the platform&apos;s official API, within its posting limits.</li>
          <li>Aura reads the results of those posts (views, likes, comments) to learn what works and plan the next ones.</li>
          <li>Access can be removed at any time in Aura or in the platform&apos;s settings.</li>
        </ul>
      </section>
      <section className="space-y-2">
        <h2 className="font-semibold">Platforms</h2>
        <p>TikTok, YouTube Shorts, Instagram, Facebook Pages, Threads, LinkedIn, Pinterest, X, Bluesky, Mastodon, Telegram, our blog and email.</p>
      </section>
      <p>
        Aura is private: only invited team members can{" "}
        <Link className={linkClass} href="/login">
          sign in
        </Link>
        . Read our{" "}
        <Link className={linkClass} href="/privacy">
          Privacy Policy
        </Link>
        ,{" "}
        <Link className={linkClass} href="/terms">
          Terms of Service
        </Link>{" "}
        and{" "}
        <Link className={linkClass} href="/data-deletion">
          data deletion
        </Link>{" "}
        steps.
      </p>
    </article>
  );
}
