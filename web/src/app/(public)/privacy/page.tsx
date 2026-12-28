import type { Metadata } from "next";
import Link from "next/link";
import { installationBrand } from "@/server/branding";
import { ContactLink, LegalPage, Section, linkClass } from "../legal";

export const metadata: Metadata = { title: "Privacy Policy" };

export default async function PrivacyPage() {
  const b = await installationBrand();
  return (
    <LegalPage title="Privacy Policy" updated="28 December 2026" brand={b}>
      <p>
        This policy explains what {b.appName}, the marketing tool {b.companyName} runs for its own products, collects, why, and what you can do about it. It covers
        this {b.appName} site and the apps we register with social media platforms (such as TikTok, Meta, Google/YouTube, LinkedIn, Pinterest and X) so
        {b.appName} can post to our own accounts.
      </p>
      <Section title="What we collect">
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <strong>Team accounts:</strong> name, email address and a hashed password for the people who sign in to {b.appName}.
          </li>
          <li>
            <strong>Connected social accounts:</strong> when a team member connects an account, the platform gives {b.appName} an access token and basic
            profile details (such as the account id, name and avatar). We use the token only to publish our own posts and to read how they perform
            (views, likes, comments, shares).
          </li>
          <li>
            <strong>Content we create:</strong> the posts, articles, pictures and videos {b.appName} makes about our products.
          </li>
          <li>
            <strong>Website visits:</strong> when someone opens a link {b.appName} shared, we count the visit and where it came from, without advertising
            trackers.
          </li>
          <li>
            <strong>Business contacts:</strong> people who contact us, sign up or reply to our messages, with the details they give us. Every email
            we send has an unsubscribe link, and we honour it.
          </li>
        </ul>
      </Section>
      <Section title="What we do not do">
        <ul className="list-disc space-y-1 pl-5">
          <li>We do not sell or rent personal data.</li>
          <li>We do not use data from social platforms for advertising profiles, and we do not share it with data brokers.</li>
          <li>We do not read private messages, and we do not post anywhere a team member has not connected.</li>
        </ul>
      </Section>
      <Section title="Who processes data for us">
        <p>
          {b.appName} runs on our own server. To write text and make media it sends the content it needs (never access tokens or passwords) to an AI
          provider such as Anthropic or OpenAI. Posts are sent to the platform they are published on. Email is sent through our own mail accounts.
        </p>
      </Section>
      <Section title="TikTok">
        <p>
          When our TikTok account is connected, {b.appName} uses TikTok Login Kit with the scope <code>user.info.basic</code> to show which account is
          connected (its id, display name and avatar), and the Content Posting API with <code>video.upload</code> (and <code>video.publish</code> when
          direct posting is turned on) to upload our own videos and check their status. The access and refresh tokens are stored encrypted and used for
          nothing else. Remove access at any time in TikTok under Settings and privacy › Security › Apps and services permissions.
        </p>
      </Section>
      <Section title="Google and YouTube">
        <p>
          When a YouTube channel or Google service (such as Search Console or Business Profile) is connected, {b.appName} uploads our own videos and
          posts and reads basic statistics about them and our site. {b.appName}&apos;s use and transfer of information received from Google APIs to any
          other app adheres to the{" "}
          <a className={linkClass} href="https://developers.google.com/terms/api-services-user-data-policy" target="_blank" rel="noreferrer">
            Google API Services User Data Policy
          </a>
          , including the Limited Use requirements. We do not use Google user data for advertising, we do not sell it, and people read it only with
          consent, for security, or when the law requires it. YouTube uploads are subject to the{" "}
          <a className={linkClass} href="https://www.youtube.com/t/terms" target="_blank" rel="noreferrer">
            YouTube Terms of Service
          </a>{" "}
          and the{" "}
          <a className={linkClass} href="https://policies.google.com/privacy" target="_blank" rel="noreferrer">
            Google Privacy Policy
          </a>
          . You can remove {b.appName}&apos;s access at any time on the{" "}
          <a className={linkClass} href="https://myaccount.google.com/permissions" target="_blank" rel="noreferrer">
            Google security settings page
          </a>
          .
        </p>
      </Section>
      <Section title="How we protect it">
        <p>
          Access tokens and passwords for connected services are stored encrypted. Connections use HTTPS. Only signed-in team members can use {b.appName},
          and each organization&apos;s data is kept apart from every other.
        </p>
      </Section>
      <Section title="How long we keep it">
        <p>
          We keep data while it is needed to run our marketing. When an account is disconnected, {b.appName} deletes its stored token straight away.
          Encrypted backups roll over and old ones are removed.
        </p>
      </Section>
      <Section title="Your choices and rights">
        <p>
          You can ask us to show, correct or delete personal data we hold about you, and you can remove {b.appName}&apos;s access to a social account at any
          time. See{" "}
          <Link className={linkClass} href="/data-deletion">
            Data deletion
          </Link>{" "}
          for the steps. Depending on where you live (for example under the GDPR or CCPA) you may have further rights, which we respect.
        </p>
      </Section>
      <Section title="Contact">
        <p>
          For privacy questions or requests, contact us through{" "}
          <ContactLink brand={b} />
          .
        </p>
      </Section>
      <Section title="Changes">
        <p>We may update this policy. The current version is always on this page, with the date it last changed.</p>
      </Section>
    </LegalPage>
  );
}
