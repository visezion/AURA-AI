import { Sparkles } from "lucide-react";
import type { Brand } from "@/server/branding";
import { themeCss } from "@/server/branding";

/** Replaces the teal accent with the owner's colour (Settings › Branding). Renders nothing for the default colour. */
export function ThemeStyle({ color }: { color: string }) {
  const css = themeCss(color);
  return css ? <style dangerouslySetInnerHTML={{ __html: css }} /> : null;
}

/** Logo plus product name, used in the sidebar, the sign-in page and the public pages. */
export function BrandMark({ brand, size = "md" }: { brand: Brand; size?: "sm" | "md" | "lg" }) {
  const box = size === "lg" ? "size-16 rounded-2xl" : size === "md" ? "size-9 rounded-lg" : "size-8 rounded-lg";
  const text = size === "lg" ? "text-2xl" : size === "md" ? "text-xl" : "text-lg";
  return (
    <span className="flex items-center gap-2">
      {brand.customLogo ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={brand.logoUrl} alt="" className={`${box} object-contain`} />
      ) : (
        <span className={`grid ${box} place-items-center bg-teal-700 text-white`}>
          <Sparkles className={size === "lg" ? "size-8" : "size-5"} aria-hidden />
        </span>
      )}
      <span className={`${text} font-semibold tracking-tight`}>{brand.appName}</span>
    </span>
  );
}
