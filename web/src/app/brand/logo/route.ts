import { promises as fs } from "node:fs";
import path from "node:path";
import { orgDir } from "@/server/creative/storage";
import { installationBrand } from "@/server/branding";

export const dynamic = "force-dynamic";

const LOGO_FILE = /^brand-logo\.(png|jpg|webp)$/;

/** The uploaded logo (Settings › Branding), public so developer portals, favicons and the public pages can use it. Falls back to Aura's logo. */
export async function GET() {
  const { raw, organizationId } = await installationBrand();
  const logo = raw.logo;
  let bytes: Buffer | null = null;
  if (logo && /^image\/(png|jpeg|webp)$/.test(logo.mime)) {
    if (logo.file && LOGO_FILE.test(logo.file) && organizationId) {
      bytes = await fs.readFile(path.join(orgDir(organizationId), logo.file)).catch(() => null);
    } else if (logo.data) {
      bytes = Buffer.from(logo.data, "base64");
    }
  }
  // Relative Location: behind a proxy the request URL is the internal address.
  if (!bytes || !logo) return new Response(null, { status: 302, headers: { Location: "/brand/aura-logo-1024.png", "Cache-Control": "no-store" } });
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": logo.mime,
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
