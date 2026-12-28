import { installationBrand } from "@/server/branding";

export const dynamic = "force-dynamic";

/** The uploaded logo (Settings › Branding), public so developer portals and the public pages can use it. Falls back to Aura's logo. */
export async function GET() {
  const { raw } = await installationBrand();
  const logo = raw.logo;
  // Relative Location: behind a proxy the request URL is the internal address.
  if (!logo || !/^image\/(png|jpeg|webp)$/.test(logo.mime)) return new Response(null, { status: 302, headers: { Location: "/brand/aura-logo-1024.png" } });
  return new Response(Buffer.from(logo.data, "base64"), {
    headers: {
      "Content-Type": logo.mime,
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
