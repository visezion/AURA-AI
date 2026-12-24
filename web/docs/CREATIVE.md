# Creative Studio

Route: `/creative` (admins generate; everyone in the organization can view).

## What is generated
- **Images** (PNG via `next/og`, i.e. satori + resvg, no extra dependency): templates `headline`, `feature` (up to 3 verified features), `stat` (a real number plus a mandatory source line), `steps`. Sizes: OG 1200x630, square 1080x1080, story 1080x1920, banner 1500x500. Colours come from `products.brand` (primary/accent/background); the fallback palette and any low-contrast accent are corrected so text is at least 4.5:1.
- **Infographics and diagrams** (dependency-free SVG, all text escaped): observed demand-signals bar chart (labelled "observed signals, not search volume"), funnel from real stage counts (needs a source), how-it-works flow.
- **Videos**: 15-40 s silent explainers from 4-6 slides, crossfaded, H.264 + yuv420p MP4 in 16:9, 9:16 and 1:1. Subtitles are sidecar WebVTT and SRT files stored as `subtitle` assets (the gallery wires the VTT as a `<track>`). No music or voice: no licensed audio is available.
- **Copy**: one AI call writes slide captions strictly from the product brief and verified knowledge. Any output containing a number that is not in the verified facts is discarded and replaced by plain captions built from the tagline/description. Optional translation (Latin-script languages only, because the bundled image font cannot draw other scripts); numbers must be unchanged.

The standard kit (`assets` intel task, agent `creative`, needs `asset_generation` = allow) creates OG, square, story and banner headline images, a features image if 3 verified features exist, a demand-signals infographic if keywords have signals, and a 16:9 video if ffmpeg exists. Assets whose spec hash already exists are skipped. Each run records a decision.

## Storage and serving
Files live at `<AURA_DATA_DIR or ./.data>/assets/<organizationId>/<sha256>.<ext>`, written atomically (temp file + rename). Only `<sha256>.(png|svg|mp4|vtt|srt)` names are ever opened, so path traversal is impossible. `/media/<org>/<file>` is public (marketing material, unguessable names), serves only `ready` assets, with correct content-type, immutable cache, `nosniff`, a sandboxing CSP (for SVG) and Range support (video seeking). The route must be listed as public in `src/proxy.ts` (`/media/`).

## FFmpeg
Detected at runtime with `ffmpeg -version` (cached; override binary with `AURA_FFMPEG`). If missing, video generation returns "FFmpeg not available" and creates nothing. It is run with `spawn` and an args array (never a shell), a timeout, in a temp folder under the org's storage that is always removed. The production Docker image must include ffmpeg with libx264.

## Why not Remotion
Remotion renders React through headless Chromium: heavy in memory, image size and cold start for a small job queue. Its licence is also restrictive: per the licence text in the Remotion repository (LICENSE.md, checked 2026-12), the free licence covers individuals, for-profit organizations with up to 3 employees, non-profits and evaluation; larger for-profit companies need a paid Company License. (remotion.dev/license pages only link to the "License & Pricing" page; the thresholds above come from the repository text. Re-check before any change.) ffmpeg plus satori covers our needs with no per-seat licence.

## Adding an image or video generation provider later
Add it behind a function that takes a validated spec and returns bytes, stored through `saveAsset` with `license: "generated"` and the provider in `spec`. Requirements: an API with commercial-use terms for the output, credentials stored like other connector secrets, budget checks through the AI gateway, authorization via `authorize(..., "asset_generation")`, and the same no-fabrication rules (no real people, no third-party logos). Never drive a consumer subscription (a chat or web app login) programmatically.
