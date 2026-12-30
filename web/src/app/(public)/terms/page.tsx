import type { Metadata } from "next";
import Link from "next/link";
import { installationBrand } from "@/server/branding";
import { LegalPage, Section, linkClass } from "../legal";

export const metadata: Metadata = { title: "Terms of Service" };

export default async function TermsPage() {
  const b = await installationBrand();
  return (
    <LegalPage title="Terms of Service" updated="28 December 2026" brand={b}>
      <Section title={`1. What ${b.appName} is`}>
        <p>
          {b.appName} is a private marketing tool run by {b.companyName} for its own products. It writes posts and articles, makes pictures and short videos, and
          publishes them to social media accounts and websites that {b.companyName} owns or manages. It is not open to the public: only invited team members
          can sign in.
        </p>
      </Section>
      <Section title="2. Connected accounts">
        <p>
          When a team member connects an account (for example TikTok, Facebook, Instagram, Threads, LinkedIn, YouTube, Pinterest, X, Bluesky or
          Mastodon), {b.appName} uses only the access that person approves, and only to publish our own content to that account and to read how those posts
          perform. Access can be removed at any time in {b.appName}&apos;s settings or in the platform&apos;s own settings. See{" "}
          <Link className={linkClass} href="/data-deletion">
            Data deletion
          </Link>
          .
        </p>
      </Section>
      <Section title="3. Platform rules">
        <p>
          Everything {b.appName} publishes must follow the terms and community guidelines of the platform it is posted to. {b.appName} posts only content about our
          own products and never posts on behalf of other people or businesses.
          {" "}By using {b.appName}&apos;s YouTube features you agree to be bound by the{" "}
          <a className={linkClass} href="https://www.youtube.com/t/terms" target="_blank" rel="noreferrer">
            YouTube Terms of Service
          </a>
          .
        </p>
      </Section>
      <Section title="4. Acceptable use">
        <p>
          Team members may not use {b.appName} to send spam, to post misleading, unlawful or infringing content, or to get around any platform&apos;s limits.
          {b.appName} keeps its own posting limits and stops when a platform asks it to.
        </p>
      </Section>
      <Section title="5. Personal data">
        <p>
          How we handle personal data is described in the{" "}
          <Link className={linkClass} href="/privacy">
            Privacy Policy
          </Link>
          . Access tokens are stored encrypted and are never sold or shared.
        </p>
      </Section>
      <Section title="6. No warranty">
        <p>The service is provided as is, without any warranty. We may change, pause or stop it at any time.</p>
      </Section>
      <Section title="7. Changes">
        <p>We may update these terms. The current version is always on this page, with the date it last changed.</p>
      </Section>
    </LegalPage>
  );
}
