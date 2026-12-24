import { redirect } from "next/navigation";

export default async function IntelligenceRedirect({ searchParams }: { searchParams: Promise<{ product?: string }> }) {
  const { product } = await searchParams;
  redirect(product ? `/knowledge?product=${encodeURIComponent(product)}` : "/knowledge");
}
