import type { Metadata } from "next";
import Link from "next/link";
import { LegalPage, Section, linkClass } from "../legal";

export const metadata: Metadata = { title: "Privacy Policy" };

export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy Policy" updated="28 December 2026">
      <p>
        This policy explains what Aura, the marketing tool Vicezion runs for its own products, collects, why, and what you can do about it. It covers
        this Aura site and the apps we register with social media platforms (such as TikTok, Meta, Google/YouTube, LinkedIn, Pinterest and X) so
        Aura can post to our own accounts.
      </p>
      <Section title="What we collect">
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <strong>Team accounts:</strong> name, email address and a hashed password for the people who sign in to Aura.
          </li>
          <li>
            <strong>Connected social accounts:</strong> when a team member connects an account, the platform gives Aura an access token and basic
            profile details (such as the account id, name and avatar). We use the token only to publish our own posts and to read how they perform
            (views, likes, comments, shares).
          </li>
          <li>
            <strong>Content we create:</strong> the posts, articles, pictures and videos Aura makes about our products.
          </li>
          <li>
            <strong>Website visits:</strong> when someone opens a link Aura shared, we count the visit and where it came from, without advertising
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
          Aura runs on our own server. To write text and make media it sends the content it needs (never access tokens or passwords) to an AI
          provider such as Anthropic or OpenAI. Posts are sent to the platform they are published on. Email is sent through our own mail accounts.
        </p>
      </Section>
      <Section title="How we protect it">
        <p>
          Access tokens and passwords for connected services are stored encrypted. Connections use HTTPS. Only signed-in team members can use Aura,
          and each organization&apos;s data is kept apart from every other.
        </p>
      </Section>
      <Section title="How long we keep it">
        <p>
          We keep data while it is needed to run our marketing. When an account is disconnected, Aura deletes its stored token straight away.
          Encrypted backups roll over and old ones are removed.
        </p>
      </Section>
      <Section title="Your choices and rights">
        <p>
          You can ask us to show, correct or delete personal data we hold about you, and you can remove Aura&apos;s access to a social account at any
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
          <a className={linkClass} href="https://vicezion.com/">
            vicezion.com
          </a>
          .
        </p>
      </Section>
      <Section title="Changes">
        <p>We may update this policy. The current version is always on this page, with the date it last changed.</p>
      </Section>
    </LegalPage>
  );
}
