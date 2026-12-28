import type { Metadata } from "next";
import Link from "next/link";
import { BrandMark } from "@/components/brand";
import { installationBrand } from "@/server/branding";
import { linkClass } from "../legal";

export const metadata: Metadata = { title: "About" };

/** Public home page for app registrations (Google, TikTok and Meta reviewers need a page that explains the app without signing in). */
export default async function AboutPage() {
  const b = await installationBrand();
  return (
    <article className="space-y-6 text-sm leading-6">
      <div className="space-y-1">
        <BrandMark brand={b} size="lg" />
        <p className="text-stone-500 dark:text-stone-400">
          {b.tagline} by {b.companyName}
        </p>
      </div>
      <p>
        {b.appName} is the marketing tool {b.companyName} uses for its own products. It writes posts and articles, makes pictures and short vertical
        videos, and publishes them on a schedule to the social media accounts and websites we own, so our team does not have to upload each one by hand.
      </p>
      <section className="space-y-2">
        <h2 className="font-semibold">How it uses social media platforms</h2>
        <ul className="list-disc space-y-1 pl-5">
          <li>A team member signs in to {b.appName} and connects one of our accounts with the platform&apos;s official sign-in (OAuth) and approves access.</li>
          <li>{b.appName} publishes our own posts and videos to that account through the platform&apos;s official API, within its posting limits.</li>
          <li>{b.appName} reads the results of those posts (views, likes, comments) to learn what works and plan the next ones.</li>
          <li>Access can be removed at any time in {b.appName} or in the platform&apos;s settings.</li>
        </ul>
      </section>
      <section className="space-y-2">
        <h2 className="font-semibold">Platforms</h2>
        <p>TikTok, YouTube Shorts, Instagram, Facebook Pages, Threads, LinkedIn, Pinterest, X, Bluesky, Mastodon, Telegram, our blog and email.</p>
      </section>
      <p>
        {b.appName} is private: only invited team members can{" "}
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
