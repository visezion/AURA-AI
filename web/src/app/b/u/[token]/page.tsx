import { getSystemDb } from "@/db";
import { ThemeStyle } from "@/components/brand";
import { findOutreachByToken } from "@/server/acquisition/unsubscribe";
import { installationBrand } from "@/server/branding";
import { unsubscribeBusinessAction } from "./actions";

export const dynamic = "force-dynamic";
export const metadata = { title: "Unsubscribe", robots: { index: false, follow: false } };

async function Card({ children }: { children: React.ReactNode }) {
  const brand = await installationBrand();
  return (
    <main className="flex min-h-screen items-center justify-center bg-stone-50 p-4">
      <ThemeStyle color={brand.color} />
      <div className="w-full max-w-md rounded-xl border border-stone-200 bg-white p-8 text-center shadow-sm">{children}</div>
    </main>
  );
}

export default async function BusinessUnsubscribePage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<{ done?: string }> }) {
  const { token } = await params;
  const { done } = await searchParams;
  const msg = await findOutreachByToken(await getSystemDb(), token);
  if (!msg) {
    return (
      <Card>
        <p className="text-stone-700">This link is not valid.</p>
      </Card>
    );
  }
  if (done === "1" || msg.suppressed) {
    return (
      <Card>
        <h1 className="text-lg font-semibold text-stone-900">You are unsubscribed</h1>
        <p className="mt-2 text-sm text-stone-600">We will not contact {msg.toAddress} about {msg.productName} again.</p>
      </Card>
    );
  }
  return (
    <Card>
      <h1 className="text-lg font-semibold text-stone-900">Stop emails about {msg.productName}</h1>
      <p className="mt-2 text-sm text-stone-600">Confirm to make sure {msg.toAddress} is never contacted about this again.</p>
      <form action={unsubscribeBusinessAction} className="mt-6">
        <input type="hidden" name="token" value={token} />
        <button type="submit" className="rounded-lg bg-teal-700 px-5 py-2 text-sm font-medium text-white hover:bg-teal-800">
          Unsubscribe
        </button>
      </form>
    </Card>
  );
}
