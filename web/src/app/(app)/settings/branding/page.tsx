import type { Metadata } from "next";
import Link from "next/link";
import { ConfirmButton } from "@/components/client";
import { Card, PageHeader, btnSecondary } from "@/components/ui";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { DEFAULT_COLOR, SOCIAL_LABELS, resolveBrand } from "@/server/branding";
import { BrandingForm } from "./BrandingForm";
import { resetBranding } from "./actions";

export const metadata: Metadata = { title: "Branding" };
export const dynamic = "force-dynamic";

export default async function BrandingPage() {
  const s = await requireSession("viewer");
  const raw = s.organization.branding ?? {};
  const brand = resolveBrand(raw, s.organization.name);
  const canEdit = hasRole(s.role, "admin");

  return (
    <>
      <PageHeader
        title="Branding"
        subtitle="Your name, logo, colour and links. They are used across the app, the sign-in page and the public pages developer portals check (About, Privacy, Terms, Data deletion)."
      />
      <div className="space-y-6">
        <Card>
          <BrandingForm
            canEdit={canEdit}
            initial={{
              appName: raw.appName ?? "",
              companyName: raw.companyName ?? "",
              tagline: raw.tagline ?? "",
              primaryColor: brand.color ?? DEFAULT_COLOR,
              websiteUrl: raw.websiteUrl ?? "",
              contact: raw.contact ?? "",
              logoUrl: brand.customLogo ? brand.logoUrl : null,
              socialLabels: SOCIAL_LABELS,
              socialLinks: raw.socialLinks ?? {},
            }}
          />
        </Card>
        <Card>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <p className="min-w-0 flex-1 text-stone-600 dark:text-stone-300">
              See the result on the public pages:{" "}
              {["/about", "/privacy", "/terms", "/data-deletion"].map((p, i) => (
                <span key={p}>
                  {i > 0 && " · "}
                  <Link href={p} target="_blank" className="text-teal-700 underline dark:text-teal-400">
                    {p}
                  </Link>
                </span>
              ))}
            </p>
            {canEdit && (
              <form action={resetBranding}>
                <ConfirmButton className={btnSecondary} message="Go back to Aura's own name, logo and colour? Your social links and contact are cleared too.">
                  Reset to defaults
                </ConfirmButton>
              </form>
            )}
          </div>
        </Card>
      </div>
    </>
  );
}
