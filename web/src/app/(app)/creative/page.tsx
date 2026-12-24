import { and, desc, eq, ne } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { CopyButton } from "@/components/client";
import { Card, CardTitle, Empty, PageHeader, btnDanger, formatDate } from "@/components/ui";
import { getDb } from "@/db";
import { assets, products, type Asset } from "@/db/schema";
import { hasRole } from "@/server/auth-core";
import { requireSession } from "@/server/auth";
import { FONT_STACKS, resolveBrand } from "@/server/creative/brand";
import { LANGUAGES } from "@/server/creative/copy";
import { ASPECTS, IMAGE_ASPECTS } from "@/server/creative/og";
import { publicUrl } from "@/server/creative/storage";
import { ffmpegAvailable } from "@/server/creative/video";
import { archiveAsset } from "./actions";
import { BrandForm, ImageForm, KitForm, VideoForm } from "./forms";

export const metadata: Metadata = { title: "Creative Studio" };
export const dynamic = "force-dynamic";

const GROUPS: { title: string; kinds: Asset["kind"][] }[] = [
  { title: "Images and banners", kinds: ["og_image", "banner"] },
  { title: "Infographics and diagrams", kinds: ["infographic", "diagram"] },
  { title: "Videos", kinds: ["video"] },
];

function AssetCard({ a, subs, canAdmin }: { a: Asset; subs: Asset[]; canAdmin: boolean }) {
  const url = publicUrl(a);
  return (
    <Card>
      <div className="space-y-2">
        {a.kind === "video" ? (
          <video controls preload="metadata" className="w-full rounded-md bg-black" src={url}>
            {subs.filter((s) => s.path.endsWith(".vtt")).map((s) => (
              <track key={s.id} kind="subtitles" src={publicUrl(s)} srcLang={s.language} label={LANGUAGES[s.language] ?? s.language} default />
            ))}
          </video>
        ) : (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={url} alt={a.title} className="w-full rounded-md border border-stone-200 dark:border-stone-700" loading="lazy" />
        )}
        <p className="text-sm font-medium">{a.title}</p>
        <p className="text-xs text-stone-500">
          {a.width && a.height ? `${a.width}x${a.height} · ` : ""}{Math.ceil(a.sizeBytes / 1024)} KB · {a.license} · {formatDate(a.createdAt)}
        </p>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <a href={url} download className="underline">Download</a>
          {subs.map((s) => (
            <a key={s.id} href={publicUrl(s)} download className="underline">{s.path.endsWith(".vtt") ? "Subtitles (VTT)" : "Subtitles (SRT)"}</a>
          ))}
          <CopyButton text={url} className="rounded border border-stone-300 px-2 py-0.5 text-xs dark:border-stone-700" />
          {canAdmin && (
            <form action={archiveAsset} className="ml-auto">
              <input type="hidden" name="assetId" value={a.id} />
              <button className={btnDanger}>Archive</button>
            </form>
          )}
        </div>
      </div>
    </Card>
  );
}

export default async function CreativePage({ searchParams }: { searchParams: Promise<{ product?: string }> }) {
  const s = await requireSession();
  const sp = await searchParams;
  const db = await getDb();
  const orgId = s.organization.id;
  const list = await db.select().from(products).where(eq(products.organizationId, orgId)).orderBy(products.name);
  const product = list.find((p) => String(p.id) === sp.product) ?? list[0];
  const canAdmin = hasRole(s.role, "admin");
  const rows = product
    ? await db
        .select()
        .from(assets)
        .where(and(eq(assets.organizationId, orgId), eq(assets.productId, product.id), ne(assets.status, "archived")))
        .orderBy(desc(assets.createdAt))
        .limit(120)
    : [];
  const ffmpeg = await ffmpegAvailable();
  const rb = resolveBrand(product?.brand);

  return (
    <>
      <PageHeader title="Creative Studio" subtitle="Banners, social images, infographics and short silent videos with subtitles. Generated from your brand and verified facts only." />
      {!product ? (
        <Empty>Add a product first.</Empty>
      ) : (
        <div className="space-y-6">
          <nav className="flex flex-wrap gap-2" aria-label="Product">
            {list.map((p) => (
              <Link key={p.id} href={`/creative?product=${p.id}`} className={`rounded-full border px-3 py-1 text-sm ${p.id === product.id ? "border-teal-700 bg-teal-700 text-white" : "border-stone-300 dark:border-stone-700"}`}>
                {p.name}
              </Link>
            ))}
          </nav>
          {canAdmin ? (
            <>
              <Card>
                <CardTitle>Brand</CardTitle>
                <BrandForm productId={product.id} brand={{ primary: rb.primary, accent: rb.accent, background: rb.background, font: rb.fontKey }} fonts={Object.keys(FONT_STACKS)} />
                <p className="mt-2 text-xs text-stone-500">Accent text must reach a 4.5:1 contrast on the background. Images use a bundled font; the font choice applies to SVG infographics.</p>
              </Card>
              <Card>
                <CardTitle>Generate</CardTitle>
                <div className="space-y-5">
                  <KitForm productId={product.id} />
                  <ImageForm productId={product.id} aspects={IMAGE_ASPECTS.map((k) => ({ key: k, label: ASPECTS[k].label }))} />
                  <VideoForm productId={product.id} languages={Object.entries(LANGUAGES)} ffmpeg={ffmpeg} />
                </div>
              </Card>
            </>
          ) : (
            <Empty>Admins can change the brand and generate assets.</Empty>
          )}
          {rows.length === 0 && <Empty>No assets yet. Generate the standard kit to get started.</Empty>}
          {GROUPS.map((g) => {
            const items = rows.filter((a) => g.kinds.includes(a.kind));
            if (!items.length) return null;
            return (
              <section key={g.title} aria-label={g.title}>
                <h2 className="mb-2 text-lg font-semibold">{g.title}</h2>
                <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                  {items.map((a) => (
                    <AssetCard key={a.id} a={a} canAdmin={canAdmin} subs={rows.filter((x) => x.kind === "subtitle" && (x.spec as { forVideoSha?: string }).forVideoSha === a.sha256)} />
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}
