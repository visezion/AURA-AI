# Revenue API

Report real conversions and revenue from your product to AURA. AURA never estimates revenue; only events you send
(or sign-ups on AURA's own landing page, or entries typed in by an admin) are counted. Attribution is last-touch.

## 1. Create a key

Settings > API keys (admin only). The key is shown once; AURA stores only a hash. Scopes: `conversions:write` (this endpoint), `events:write` (`/api/v1/events`, see docs/SDK.md), `events:visit` (publishable keys, visits only).

## 2. Send an event

```bash
curl -X POST https://YOUR-AURA/api/v1/conversions \
  -H "Authorization: Bearer aura_xxxxxxxx..." \
  -H "Content-Type: application/json" \
  -d '{
    "product": "my-product-slug",
    "kind": "purchase",
    "value": 49.00,
    "currency": "USD",
    "externalId": "order_10293",
    "auraRef": "Ab3dE9xZ",
    "utm": { "source": "aura", "medium": "mastodon", "campaign": "launch", "content": "Ab3dE9xZ" },
    "note": "Pro plan, annual"
  }'
```

Refund (value is the positive amount refunded; AURA subtracts it):

```bash
curl -X POST https://YOUR-AURA/api/v1/conversions \
  -H "Authorization: Bearer $AURA_KEY" -H "Content-Type: application/json" \
  -d '{"product":"my-product-slug","kind":"refund","value":49,"externalId":"refund_555"}'
```

### Fields

| field | required | notes |
| --- | --- | --- |
| product | yes | product slug or numeric id; must belong to the key's organization |
| kind | yes | visit, signup, download, trial, activation, purchase, subscription, payment, renewal, cancellation, refund, custom |
| externalId | yes | your own unique id (max 200 chars). Re-sending the same id returns `200 {"duplicate":true,"id":...}` |
| value | no | amount in major units (49.00 not 4900); default 0 |
| currency | no | ISO 4217, default USD. Totals are grouped per currency, never converted |
| occurredAt | no | ISO 8601; not more than 5 minutes in the future, not older than 400 days; default now |
| auraRef | no | the `aura_ref` query parameter your site received from an AURA tracked link (or its code) |
| utm | no | `{source, medium, campaign, content}`; if `content` is an AURA link code it is used when `auraRef` is missing |
| pageId, variant | no | AURA landing page id (must belong to the product) and experiment variant; used by landing experiments |
| note | no | up to 500 chars |

Capture `aura_ref` (and `utm_*`) from the landing URL when a visitor arrives, keep it with the account, and send it
when they convert.

### Responses

- `201 {"duplicate":false,"id":n}` created; `200 {"duplicate":true,"id":n}` already recorded
- `401` missing, unknown or revoked key; `403` key lacks the scope
- `404` product not found; `413` body over 16 KB; `422` validation error; `429` rate limited (120/minute per key)

### Signed requests (verified revenue)

When the key has a signing secret (`whsec_...`, generated on the API keys page and shown once), every request must carry

```
X-Aura-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw request body>")>
```

AURA rejects the request with `401` when the header is missing, the timestamp is more than 300 seconds from its clock,
or the signature does not match. Accepted events are stored as `signed` and shown as verified revenue. Keys without a
signing secret still work; their events count as reported by your server but are not signature-verified.
The same rules apply to `/api/v1/events` (batches up to 100 events, 64 KB). See docs/SDK.md.

## Data retention

Owners choose how long AURA keeps conversions, traffic counters, research evidence and inbound mail (30 to 1825 days,
default 400) on the Revenue page. Older rows are deleted in batches by the daily maintenance run.
