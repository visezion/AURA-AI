import type { Metadata } from "next";

export const metadata: Metadata = { title: "Terms of Service" };

/** Public terms for this Aura installation, linked from app registrations (TikTok, Meta and others) that require one. */
export default function TermsPage() {
  return (
    <main className="mx-auto max-w-2xl px-5 py-12 text-stone-800 dark:text-stone-200">
      <h1 className="mb-2 text-2xl font-semibold tracking-tight">Terms of Service</h1>
      <p className="mb-8 text-sm text-stone-500 dark:text-stone-400">AURA AI by Vicezion</p>
      <div className="space-y-5 text-sm leading-6">
        <section>
          <h2 className="mb-1 font-semibold">1. What this service is</h2>
          <p>
            Aura is a private marketing tool run by Vicezion for its own products. It creates posts, pictures and short videos and publishes them to
            social media accounts that Vicezion owns or manages. It is not open to the public; only invited team members can sign in.
          </p>
        </section>
        <section>
          <h2 className="mb-1 font-semibold">2. Connected accounts</h2>
          <p>
            When a team member connects an account (for example TikTok, Facebook or LinkedIn), Aura uses the access that person approves only to publish
            our own content to that account and to read the results of those posts. Access can be removed at any time in Aura&apos;s settings or in the
            platform&apos;s own app settings.
          </p>
        </section>
        <section>
          <h2 className="mb-1 font-semibold">3. Platform rules</h2>
          <p>
            Everything Aura publishes must follow the rules of the platform it is posted to, including TikTok&apos;s Terms of Service and Community
            Guidelines. Aura only posts content about our own products and does not post on behalf of anyone else.
          </p>
        </section>
        <section>
          <h2 className="mb-1 font-semibold">4. Your data</h2>
          <p>
            How we handle personal data is described in our{" "}
            <a className="text-teal-700 underline dark:text-teal-400" href="https://vicezion.com/">
              privacy policy
            </a>
            . Access tokens are stored encrypted and are never sold or shared.
          </p>
        </section>
        <section>
          <h2 className="mb-1 font-semibold">5. No warranty</h2>
          <p>The service is provided as is, without any warranty. We may change or stop it at any time.</p>
        </section>
        <section>
          <h2 className="mb-1 font-semibold">6. Changes</h2>
          <p>We may update these terms. The current version is always on this page.</p>
        </section>
      </div>
    </main>
  );
}
