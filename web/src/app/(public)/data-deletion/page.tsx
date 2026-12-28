import type { Metadata } from "next";
import Link from "next/link";
import { installationBrand } from "@/server/branding";
import { ContactLink, LegalPage, Section, linkClass } from "../legal";

export const metadata: Metadata = { title: "Data deletion" };

/** Meta (Facebook, Instagram, Threads) and others ask for a page that tells people how to remove their data. */
export default async function DataDeletionPage() {
  const b = await installationBrand();
  return (
    <LegalPage title="Data deletion" updated="28 December 2026" brand={b}>
      <p>
        You can remove {b.appName}&apos;s access to your accounts and have your data deleted at any time. {b.appName} is a private tool, so only people on our team
        connect accounts to it.
      </p>
      <Section title="Remove a connected social account">
        <ol className="list-decimal space-y-1 pl-5">
          <li>Sign in to {b.appName} and open Settings › Connections.</li>
          <li>Press Disconnect next to the account. {b.appName} deletes the stored access token immediately.</li>
        </ol>
      </Section>
      <Section title="Remove access from the platform itself">
        <p>You can also revoke access without signing in to {b.appName}:</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <strong>TikTok:</strong> Settings and privacy › Security › Apps and services permissions › remove the app.
          </li>
          <li>
            <strong>Facebook and Instagram:</strong> Settings › Apps and websites (Facebook) or Settings › Website permissions › Apps and websites
            (Instagram) › remove the app.
          </li>
          <li>
            <strong>Threads:</strong> Settings › Account › Website permissions › remove the app.
          </li>
          <li>
            <strong>Google and YouTube:</strong> myaccount.google.com › Security › Third-party apps with account access › remove access.
          </li>
          <li>
            <strong>LinkedIn, Pinterest and X:</strong> the &quot;Permitted services&quot;, &quot;Apps&quot; or &quot;Connected apps&quot; page in
            the account settings › remove the app.
          </li>
        </ul>
        <p>Once access is revoked, the token {b.appName} held stops working at once and {b.appName} can no longer post or read anything. Press Disconnect in {b.appName} as well to delete the stored token.</p>
      </Section>
      <Section title="Ask us to delete everything">
        <p>
          To have all personal data we hold about you deleted (for example contact details or account information), contact us through{" "}
          <ContactLink brand={b} />{" "}
          and say which account or email address the request is about. We confirm when it is done, normally within 30 days.
        </p>
      </Section>
      <p>
        More detail is in our{" "}
        <Link className={linkClass} href="/privacy">
          Privacy Policy
        </Link>
        .
      </p>
    </LegalPage>
  );
}
