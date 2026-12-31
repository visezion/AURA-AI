import { and, desc, eq, inArray, ne } from "drizzle-orm";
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
import { MIN_MEASURED, RESULTS_WINDOW_DAYS, angleLabel, chooseAdAngle, adAngleStats, lastAdAngle } from "@/server/creative/ad-results";
import { ASPECTS, IMAGE_ASPECTS } from "@/server/creative/og";
import { publicUrl } from "@/server/creative/storage";
import { ffmpegAvailable } from "@/server/creative/video";
import { archiveAsset } from "./actions";
import { BrandForm, ImageForm, ImportBrandForm, KitForm, VideoForm } from "./forms";

export const metadata: Metadata = { title: "Creative Studio" };
export const dynamic = "force-dynamic";

const GROUPS: { title: string; kinds: Asset["kind"][] }[] = [
  { title: "Post pictures (designed by AI for each post)", kinds: ["social_image"] },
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
  const brand = product?.brand ?? {};
  const brandIds = [brand.logoAssetId, brand.heroAssetId].filter((x): x is number => Number.isSafeInteger(x));
  const brandFiles = product && brandIds.length ? await db.select().from(assets).where(and(eq(assets.organizationId, orgId), inArray(assets.id, brandIds))) : [];
  const logo = brandFiles.find((a) => a.id === brand.logoAssetId);
  const hero = brandFiles.find((a) => a.id === brand.heroAssetId);
  const fontNames = [...new Set([brand.fonts?.heading?.family, brand.fonts?.body?.family].filter(Boolean))];
  const angleStats = product ? await adAngleStats(db, orgId, product.id) : [];
  // rand 1: show the main pick, not a one-in-five re-test.
  const nextAngle = product ? chooseAdAngle(angleStats, await lastAdAngle(db, orgId, product.id), () => 1) : null;

  return (
    <>
      <PageHeader title="Creative Studio" subtitle="Banners, social images, infographics and short ad videos with subtitles, in each product's own brand (logo, colours and fonts from its website) and from verified facts only." />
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
                <div className="mb-4 space-y-3 rounded-lg border border-stone-200 p-3 dark:border-stone-700">
                  <div className="flex flex-wrap items-start gap-4">
                    {logo ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={publicUrl(logo)} alt={`${product.name} logo`} className="h-16 w-auto max-w-48 rounded-md border border-stone-200 bg-stone-50 object-contain p-1 dark:border-stone-700 dark:bg-stone-900" />
                    ) : null}
                    {hero ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={publicUrl(hero)} alt={`${product.name} website image`} className="h-16 w-auto max-w-64 rounded-md border border-stone-200 object-cover dark:border-stone-700" />
                    ) : null}
                    <div className="flex items-center gap-1.5" aria-label="Brand colours">
                      {[rb.primary, rb.accent, rb.background].map((c, i) => (
                        <span key={i} title={c} className="inline-block size-8 rounded-md border border-stone-300 dark:border-stone-600" style={{ background: c }} />
                      ))}
                    </div>
                    <div className="min-w-0 flex-1 text-sm text-stone-600 dark:text-stone-300">
                      {brand.importedAt && !brand.importNote ? (
                        <p>
                          Read from <a className="underline" href={brand.source} target="_blank" rel="noreferrer">{brand.source ? new URL(brand.source).host : "the website"}</a> on {formatDate(new Date(brand.importedAt))}
                          {fontNames.length ? <> · fonts: {fontNames.join(", ")}</> : null}
                          {brand.manual ? " · colours set by hand" : ""}.
                        </p>
                      ) : brand.importNote ? (
                        <p className="text-amber-700 dark:text-amber-400">{brand.importNote}</p>
                      ) : (
                        <p>{product.url ? "Not read from the website yet. It is read automatically before the next image or video, or now with the button." : "Add the product's website on the Products page to use its logo, colours and fonts."}</p>
                      )}
                      <p className="mt-1 text-xs text-stone-500">Images and ad videos use this logo, these colours and fonts, and the site address.</p>
                    </div>
                  </div>
                  {product.url ? <ImportBrandForm productId={product.id} /> : null}
                </div>
                <BrandForm productId={product.id} brand={{ primary: rb.primary, accent: rb.accent, background: rb.background, font: rb.fontKey }} fonts={Object.keys(FONT_STACKS)} />
                <p className="mt-2 text-xs text-stone-500">Accent text must reach a 4.5:1 contrast on the background. Colours saved here are kept when the website is read again automatically; the Import button replaces them.</p>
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
          <Card>
            <CardTitle>Ad openings</CardTitle>
            <p className="mb-3 text-sm text-stone-600 dark:text-stone-300">
              How each opening did on published posts with its ad video in the last {RESULTS_WINDOW_DAYS} days. Score = reactions + 2 × link clicks, per measured post. Every opening is tried on {MIN_MEASURED} measured posts; then the best one is used, and one ad in five re-tests another.
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs uppercase text-stone-500">
                  <tr>
                    <th className="py-1 pr-4 font-medium">Opening</th>
                    <th className="py-1 pr-4 font-medium">Posts</th>
                    <th className="py-1 pr-4 font-medium">Measured</th>
                    <th className="py-1 pr-4 font-medium">Reactions</th>
                    <th className="py-1 pr-4 font-medium">Link clicks</th>
                    <th className="py-1 pr-4 font-medium">Score</th>
                  </tr>
                </thead>
                <tbody>
                  {angleStats.map((a) => (
                    <tr key={a.angle} className={`border-t border-stone-200 dark:border-stone-800 ${nextAngle?.angle === a.angle ? "font-semibold" : ""}`}>
                      <td className="py-1.5 pr-4 first-letter:uppercase">{angleLabel(a.angle)}</td>
                      <td className="py-1.5 pr-4">{a.posts}</td>
                      <td className="py-1.5 pr-4">{a.measured}</td>
                      <td className="py-1.5 pr-4">{a.reactions}</td>
                      <td className="py-1.5 pr-4">{a.clicks}</td>
                      <td className="py-1.5 pr-4">{a.measured ? a.score.toFixed(1) : "–"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {nextAngle ? <p className="mt-3 text-sm">Next ad: {nextAngle.reason}</p> : null}
          </Card>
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
