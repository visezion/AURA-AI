# MailBridge real-world validation (Phase 8)

Date: 2026-12-24. Product: MailBridge (github.com/visezion/mailbridge). Everything below was observed in the running system; nothing is estimated unless labelled.

## 1. Verified product facts

Source: the public README (fetched 2026-12-24) and the 52 verified facts in AURA's knowledge base, which were extracted from it with verbatim quotes.

- Self-hosted web app; converts PST, OST, MSG, EML, MBOX (and ZIP archives of these) into output Thunderbird can import, then independently verifies the result against the source.
- Runs on the owner's Linux server; no data leaves it; no Outlook or Windows needed. MIT licence; invokes readpst (GPL-2.0-or-later) as a separate executable.
- Release 1.0.0 is **not yet declared final** (partial acceptance pass of 2026-12-09). PSTs of 1 GB and above, concurrent jobs and a desktop Thunderbird manual import are not yet tested. ANSI PST is supported by the code but untested with a real file.

Not verified and therefore never used in content: pricing, number of users, customer names, performance guarantees, market demand figures.

## 2. Naming conflict investigation

| Name | What it is (from its own public page) | Audience | Overlap with MailBridge |
|---|---|---|---|
| **mailbridge.app** | "MailBridge: Your Other Email Accounts, Inside Gmail" — restores Gmail's "Check mail from other accounts" (a hosted sync service) | Gmail users with other mailboxes | Same exact name and "email" category; different job (ongoing sync into Gmail, hosted) |
| **mailbridge.com** | Page titled "MailBridge"; no description published | Unknown | Same name; purpose not stated — not assessed further |
| **Proton Mail Bridge** | Proton's desktop bridge for using Proton Mail in IMAP clients (found by AURA's competitor discovery) | Proton Mail users | Similar name; different job |
| **mailrefresh** (github.com/gablilli/mailrefresh) | Describes itself as an open-source alternative to "mailbridge" (found by AURA's competitor discovery) | — | Refers to the mailbridge.app service, not to this MailBridge — evidence that the name already points to another product for some readers |

**Risk (inference, not legal advice):** search results and social mentions for "MailBridge" are shared with at least one active hosted product in the same broad category. Content and links can be misattributed; the shorter name is harder to rank for. Whether there is a trademark issue is unknown — no trademark search was done; a lawyer or a trademark-register search (e.g. USPTO, EUIPO, WIPO Global Brand Database) is needed before any decision.

**Evidence-based differentiation options** (the owner decides; AURA does not rename anything):

1. **Keep the name, add a descriptor everywhere:** "MailBridge — verified Outlook-to-Thunderbird migration (self-hosted)". Lowest effort; every published AURA page already leads with this positioning.
2. **Lead with the unique, verifiable trait:** independent verification against the source ("no silent data loss") — none of the name-alikes claims this; it is quoted from the README.
3. **Qualified name for search:** e.g. "MailBridge Migrate" or "MailBridge for Thunderbird" in titles and repository description, so search queries with "Thunderbird", "PST" or "migration" resolve to this product.
4. **Rename** (highest effort): only if a trademark search shows a conflict. AURA can then re-run keyword and content generation under the new name.

## 3. What AURA produced live for MailBridge (this session)

| Area | Result | Status |
|---|---|---|
| SEO content engine | 5 pages written (FAQ, 2 landing pages, tutorial, article) from verified facts; all passed originality (0% overlap), quality and compliance; **2 passed the fact check** and were approved and published on AURA's hosted site; 3 stay as drafts because the strict fact checker flagged 1–2 general statements each | implemented, tested, verified locally |
| Hosted pages | `/p/mailbridge/mailbridge-faq` and `/p/mailbridge/for-it-administrators-and-msps-…` render with canonical URL, one h1, SoftwareApplication + FAQPage JSON-LD, no ratings/testimonials; listed in `/p/mailbridge/sitemap.xml` | verified locally (not public: no public address yet) |
| Creative Studio | Brand kit: 4 images (OG 1200×630, square, story, banner), 2 infographics (observed demand signals, "what you get"), 1 silent 16:9 explainer video (1280×720, H.264) with SRT + VTT subtitles, rendered by FFmpeg | verified locally |
| Business discovery | Wikidata returned universities; AURA scored them 22–25/100 and said plainly that no evidence of need was found (no invented demand). Not good prospects; outreach readiness is off | implemented, verified live (sources), outreach not enabled |
| Earlier phases | Mastodon live post (2026-12-24), market/customer/competitor/SEO research, opportunity scoring | live-verified earlier |

AI cost of today's Phase 8 run: about $0.08 (of the $1/day cap), zero-budget mode on.

## 4. What blocks real-world reach

1. **A public address** (`AURA_PUBLIC_URL` on a server): hosted pages, sitemap, OAuth callbacks (LinkedIn, X, Search Console, TikTok) and outreach unsubscribe links only work publicly.
2. **Outreach** stays off until the owner completes the readiness checklist (sender name, postal address, legal confirmations, SPF/DKIM/DMARC).
3. **Autonomy level 5** (auto-publishing verified pages, auto-creating campaigns) is the owner's decision; the organization is at level 3.
