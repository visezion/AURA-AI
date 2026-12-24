# AURA events API, browser snippet and server SDK

Everything here records real events only. AURA never generates traffic, sign-ups or revenue. Attribution is
last-touch (the tracked link or UTM an event carried) and does not prove causation.

## Keys

Settings > API keys (admin).

| key | prefix | scopes | use |
| --- | --- | --- | --- |
| server key | `aura_` | `conversions:write`, `events:write` | your backend; keep it secret; optional signing secret |
| publishable key | `aura_pk_` | `events:visit` only | your web page; it can only count a visit for a product of your organisation |

A **signing secret** (`whsec_...`) can be generated for server keys. It is shown once and stored encrypted. When set, every
request needs `X-Aura-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`; requests more than 300
seconds off AURA's clock, or with a wrong signature, get `401`. Signed events are stored as verified.

## POST /api/v1/events

One event or `{ "events": [ ... ] }` (1 to 100, body up to 64 KB). 120 requests per minute per key.

| field | required | notes |
| --- | --- | --- |
| product | yes | product slug or numeric id |
| kind | yes | visit, signup, download, trial, activation, purchase, subscription, payment, renewal, cancellation, refund, custom |
| externalId | yes, except `visit` | your own id; the same id is never recorded twice |
| value, currency | no | major units; currencies are never converted |
| occurredAt | no | ISO 8601, at most 5 minutes ahead and 400 days back |
| auraRef, utm | no | attribution from the landing URL |
| page | no | path, used by `visit` events |
| pageId, variant | no | AURA landing page and experiment variant |
| note | no | up to 500 chars |

`visit` events are added to a daily counter (path, utm source/medium/campaign). No per-visitor row exists.

Responses: single event `201 {"duplicate":false,"id":n}`, `200 {"duplicate":true,"id":n}`, visit `202 {"visit":true}`.
Batch: `200 {"created":n,"duplicates":n,"visits":n,"errors":n,"results":[...]}` with one entry per event.
Errors: `401` bad key or signature, `403` missing scope, `404` product, `413` too large, `422` validation, `429` rate limit.

### curl

```bash
BODY='{"product":"my-product","kind":"purchase","value":49,"currency":"USD","externalId":"order_10293","auraRef":"Ab3dE9xZ"}'
# Unsigned key:
curl -X POST https://YOUR-AURA/api/v1/events -H "Authorization: Bearer $AURA_KEY" -H "Content-Type: application/json" -d "$BODY"
# Signed key:
T=$(date +%s)
SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "$AURA_SIGNING_SECRET" -hex | sed 's/^.* //')
curl -X POST https://YOUR-AURA/api/v1/events -H "Authorization: Bearer $AURA_KEY" -H "Content-Type: application/json" \
  -H "X-Aura-Signature: t=$T,v1=$SIG" -d "$BODY"
```

## Server SDK (Node 18+, one file, no dependencies)

Copy `sdk/aura-node.ts` into your project.

```ts
import { Aura } from "./aura-node";

const aura = new Aura({
  baseUrl: "https://YOUR-AURA",
  apiKey: process.env.AURA_KEY!,
  signingSecret: process.env.AURA_SIGNING_SECRET, // optional; signs every request automatically
  product: "my-product",
});

await aura.track({ kind: "signup", externalId: `user_${user.id}`, auraRef: cookies.aura_ref });
await aura.track({ kind: "purchase", externalId: `order_${order.id}`, value: 49, currency: "USD" });
await aura.trackBatch([
  { kind: "renewal", externalId: "inv_1", value: 49 },
  { kind: "cancellation", externalId: "sub_9" },
]);
```

Retries (429 and 5xx, with exponential backoff) are safe because `externalId` is required for every non-visit event.
Other 4xx errors throw an `AuraError` immediately.

## Browser snippet (visit counter)

```html
<script async src="https://YOUR-AURA/sdk/aura.js" data-key="aura_pk_..." data-product="my-product"></script>
```

It sends one `navigator.sendBeacon` per page view with the path, `utm_source/medium/campaign` and the referrer host.
It sets no cookie, uses no storage, reads no IP and builds no fingerprint; it does nothing when the browser sends Do Not
Track. AURA ignores bots and, when the product has a website URL, accepts a beacon only from that site's origin.
Your site's Content-Security-Policy is yours: allow `script-src` and `connect-src` for your AURA host.
The snippet is under 1 KB.
