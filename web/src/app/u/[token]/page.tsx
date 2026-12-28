import { getSystemDb } from "@/db";
import { ThemeStyle } from "@/components/brand";
import { installationBrand } from "@/server/branding";
import { findLeadByToken } from "@/server/unsubscribe";
import { unsubscribeAction } from "./actions";

export const dynamic = "force-dynamic";

async function Card({ children }: { children: React.ReactNode }) {
  const brand = await installationBrand();
  return (
    <main className="flex min-h-screen items-center justify-center bg-stone-50 p-4">
      <ThemeStyle color={brand.color} />
      <div className="w-full max-w-md rounded-xl border border-stone-200 bg-white p-8 text-center shadow-sm">{children}</div>
    </main>
  );
}

export default async function UnsubscribePage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ done?: string }>;
}) {
  const { token } = await params;
  const { done } = await searchParams;
  const db = await getSystemDb();
  const lead = await findLeadByToken(db, token);

  if (!lead) {
    return (
      <Card>
        <p className="text-stone-700">This link is not valid or has already been used.</p>
      </Card>
    );
  }
  if (done === "1" || lead.status === "unsubscribed") {
    return (
      <Card>
        <h1 className="text-lg font-semibold text-stone-900">You are unsubscribed</h1>
        <p className="mt-2 text-sm text-stone-600">You will not receive further emails from {lead.productName}.</p>
      </Card>
    );
  }
  return (
    <Card>
      <h1 className="text-lg font-semibold text-stone-900">Unsubscribe from {lead.productName}</h1>
      <p className="mt-2 text-sm text-stone-600">Click the button to stop receiving emails.</p>
      <form action={unsubscribeAction} className="mt-6">
        <input type="hidden" name="token" value={token} />
        <button type="submit" className="rounded-lg bg-teal-700 px-5 py-2 text-sm font-medium text-white hover:bg-teal-800">
          Unsubscribe
        </button>
      </form>
    </Card>
  );
}
