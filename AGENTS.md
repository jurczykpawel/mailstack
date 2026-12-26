# mailstack

A universal, secure **form-to-email + transactional email sender** running on a
Cloudflare Worker (D1 + SES) or Node (SQLite + SES/SMTP). Self-owned alternative to Web3Forms: your forms POST here, the Worker
validates and renders a branded email, and sends it via **Amazon SES** or **SMTP**. Multi-tenant by
design — each "brand" has its own sender, fixed recipient, origin allowlist, and theme.

Stack: TypeScript (strict), `aws4fetch` for SES SigV4, Nodemailer for SMTP, Kysely with
D1/SQLite for logging and atomic guards. Worker entry: `src/worker.ts` (the `src/index.ts` app plus the `Internal` entrypoint for the panel Worker's service binding, profile a); Node entry:
`src/runtime/node-api.ts`. Installation, keys, policies, event setup, retention and
ntfy operations are documented in [README.md](README.md).

## Development rule: Mailstack is a sender, nothing more

Owner decision (2026-11-05), binding for every change: Mailstack renders a configured template and
sends the email. It does not enforce business rules or the logic of the systems that call it
(Sellf, forms, other products) — like a post office that does not check whether a ZUS form or a
contest entry is filled in correctly. Each integration would otherwise require Mailstack to know
and track that system's rules.

- Any logic that guards another system's rules (cross-event deduplication, "send only if X happened",
  validating business consistency of amounts/statuses, ordering between events) is an exception and
  needs the owner's explicit approval before implementation. Default: the sending system decides
  what to send and when; Mailstack sends exactly what it receives.
- Allowed by default: template rendering and escaping, recipient/payload validation needed to send
  safely, authentication, anti-abuse guards, idempotency of the same request, logging and delivery events.
- Example: the Sellf license key is sent only from `license.issued`; Sellf guarantees one event per
  license, Mailstack does not deduplicate between `purchase.completed` and `license.issued`.

## Deployment and data boundaries

See [architecture](docs/architecture.md) for profiles (a) API/panel Workers + D1,
(b) Worker API + Node panel, and (c) Node API/panel + SQLite. Profile (a) still needs
VPS egress and backup services. Workers Free is subject to CPU and shared account
D1/cron limits; no feature is disabled solely by `cloudflare.plan: "free"`.
The API has one minute cron; the panel Worker has none. Keep cron enabled for
completion of erase and queued work; `202` is acceptance only. Scheduling changes
can take several minutes to propagate. Never promise completion in the HTTP request.

Only the operator browser opens archived content in panel workflows. Never mount
content private keys on an API or panel server. The API owns transit private keys
and opens operation envelopes, not archived email. Owner-side offline CLI recovery
is separate. Erasure publishes the independent B2 register before deleting data;
restore must verify the full register and reapply erasures before reopening traffic.
See [backup](docs/backup.md) and [internal API](docs/internal-api.md).

## Public API

Base URL is wherever the Worker is deployed (e.g. `https://mail.example.com`).

### `GET /health`
Liveness check.
```json
{ "ok": true, "service": "mailstack", "version": "1.0.0", "commit": "dev", "config": "<sha256 of the bundled configuration>" }
```

### `OPTIONS /v1/send`
CORS preflight. The brand is resolved from `?brand=<id>` if present, otherwise from the
first brand whose allowlist contains the `Origin`. If the origin is allowed → `204` with:
```
Access-Control-Allow-Origin: <origin>
Access-Control-Allow-Methods: POST, OPTIONS
Access-Control-Allow-Headers: content-type, authorization
Access-Control-Max-Age: 86400
```
Otherwise `403` (no CORS headers).

### `POST /v1/send`
Main handler. Responds with JSON `{ success: boolean, message?: string, code?: string, id?: string, idempotent?: true }`. The
`Access-Control-Allow-Origin` header is echoed only when the origin is allowed for the brand.

Request body is **flat JSON**: a few control keys plus arbitrary content fields.

| Control key | Meaning |
|---|---|
| `brand` | Brand id (`acme`, `demo`, ...); falls back to `?brand=<id>` when empty or omitted. Different nonempty body and query brands return `400 brand mismatch`. |
| `cf-turnstile-response` | Cloudflare Turnstile token (public mode) |
| `altcha` | Base64 ALTCHA solution for brands with `captcha: "altcha"` |
| `botcheck` | honeypot — must be empty/absent |
| `access_key` | reserved (prefer the bearer header for trusted mode) |
| `subject` | subject override (trusted mode only) |
| `to` | recipient override (trusted mode only, validated) |
| `replyTo` | Reply-To override (trusted mode only, validated) |
| `template` | email type to render (trusted mode only); public is always `contact` |
| `locale` | language preference only for brands with `mailTemplates.languages`; otherwise content. Exact tag → base → available default; public confirmation resolves independently. |
| `autoreply` | `0`/`false`/`no`/`off`/empty turns the submitter confirmation off for this request; it cannot turn on a confirmation the brand has disabled (`brand.autoReply`). See [Auto-reply](#auto-reply). |
| `ref` | trusted correlation string (1-128 characters) |
| `resendOf` | trusted: approved source jobs only with an enabled extension; otherwise `400 not_supported`; public: ignored |
| `attachments` | trusted client with `attachments: true`: array of `{ filename, contentType, contentBase64 }`; public: ignored |
| `content` | trusted client with `rawContent: true`: `{markdown}` or `{html, text?}` (16 KiB each) replacing the template body; public: ignored. See [request content](docs/templates.md#request-content) |
| `markup` | trusted JSON-LD directives; ignored in public mode |
| `nonce`, `product` | controls only for public brands with `requireNonce: true`; otherwise content |
| `_meta` | reserved, ignored as content |

Everything else (`name`, `email`, `phone`, `message`, `type`, `topic`, `person`, `gdpr`,
or any custom key) is treated as a **content field** and fed to the selected template.
See [Templates](#templates) for the per-type fields.

## Two modes

### Public mode (browser forms)
No bearer token (or an invalid one). The Worker enforces **all** of:
1. **Origin allowlist** — `Origin` must be in `brand.allowedOrigins`, or the API returns 403
   with `verification failed` for brands with `requireNonce: true` and `origin not allowed` otherwise.
2. **Honeypot** — a non-empty `botcheck` returns `200 {success:true}` and sends nothing.
3. **Captcha** — Turnstile by default, or ALTCHA when `brand.captcha` is `altcha`.
   ALTCHA challenges from `GET /altcha/challenge?brand=<id>` expire after 10 minutes;
   the expiry is included in the signed salt (`?expires=<unix-seconds>`). Missing,
   invalid, or elapsed expiry returns `403 verification failed`. A verified solution
   is atomically recorded in D1 before sending. Subsequent uses return the same 403.
   Missing storage or write errors also return 403. Trusted mode skips guards.
4. **Rate limit** — D1 fixed window, 8 requests/hour per `brand`+IP, else `429`.
   The rate limiter degrades open when storage is missing or fails; captcha is still required.
5. **Fixed recipient** — mail always goes to `brand.to`; any `to`/`from` in the body is ignored (anti-relay).

ALTCHA records expire at the signed validity timestamp. Fetch and solve a new challenge
for each submission, including retries after a delivery failure. Atomic insertion allows
only one concurrent submission to consume the same solution.

On success, a `contact` submission may also send a confirmation back to the submitter — see
[Auto-reply](#auto-reply).

```bash
curl -X POST https://mail.example.com/v1/send \
  -H 'content-type: application/json' \
  -H 'origin: https://acme.example' \
  -d '{
    "brand": "acme",
    "name": "Jane Smith",
    "email": "jane@example.com",
    "type": "Consultation",
    "message": "Please get in touch.",
    "cf-turnstile-response": "<token-from-widget>"
  }'
# -> { "success": true }
```

### Trusted mode (server-to-server / transactional)
Send `Authorization: Bearer <token>` with the full `API_KEY` (free core) or a Mailstack Pro
client with `send` scope and allowed brand/template. This skips public guards and allows:
- a `template` selection (any registered type — see [Templates](#templates); public is
  always pinned to `contact`),
- a `subject` override,
- a validated `to` override (full key always; Pro clients with `recipientOverride: true`; valid email(s), capped to 5),
- a validated `replyTo` override.

Transactional example (payment receipt):

```bash
curl -X POST https://mail.example.com/v1/send \
  -H 'content-type: application/json' \
  -H "authorization: Bearer $MAILSTACK_API_KEY" \
  -d '{
    "brand": "acme",
    "template": "payment",
    "to": "buyer@example.com",
    "name": "Jane Smith",
    "amount": "149.00",
    "currency": "USD",
    "item": "Pro Plan",
    "orderId": "ORD-7788",
    "date": "2026-06-10",
    "invoiceUrl": "https://example.com/fv/ORD-7788.pdf"
  }'
# -> { "success": true }   (subject: "Potwierdzenie płatności - ORD-7788")
```

Error responses:

| Status | Body | When |
|---|---|---|
| 400 | `unknown brand` / `invalid JSON` / `invalid recipient` / `unknown template` | bad input |
| 403 | `origin not allowed` / `verification failed` | public-mode gate failed |
| 503 | `verification failed` | Nonce storage is unavailable or throws an error while consuming a required nonce. |
| 413 | `payload too large` | body > 64 KiB (10 MiB for attachment-enabled send clients) |
| 415 | `attachment type not allowed`, code `attachment_type` | MIME type outside attachment allowlist |
| 422 | `invalid attachment`, code `attachment_invalid` | invalid attachment shape, name, base64, signature or decoded limits |
| 403 | `license required`, code `license_required` | scoped key whose license was refused |
| 429 | `rate limit exceeded` | public-mode rate limit hit |
| 502 | `send failed` | SES returned a non-2xx response |

## Brands config

Brands live under `brands` in the external `mailstack.json` selected by `MAILSTACK_CONFIG`, keyed by short id:

```ts
interface Brand {
  id: string; name: string;
  from: string;            // verified SES sender, e.g. "Foo <info@foo.example>"
  to: string[];            // fixed public recipient(s)
  allowedOrigins: string[];
  subjectPrefix: string;
  theme: { accent: string; accent2?: string; logoUrl?: string; siteUrl: string; address?: string; phone?: string;
    background?: string; headingFont?: "sans" | "serif"; buttonRadius?: number; labelColor?: string; };
  captcha?: "turnstile" | "altcha";
  turnstileAction?: string;
  requireNonce?: boolean;
  products?: string[];
  autoReply?: boolean;         // enables the contact auto-reply (default false); requests may only turn it off. See Auto-reply.
  autoReplyTemplate?: string;  // template used for the auto-reply (default "received")
}
```

Example brands in `config/mailstack.example.json`: `acme` (auto-reply on) and `demo`. Copy the JSON outside the repository and export `MAILSTACK_CONFIG`. Node 24+ runs the TypeScript CLI directly: `node scripts/mailstack.ts config check <file>` or `config import-brands <legacy-brands.ts>` (JSON stdout; trusted local input).

The zod schema in `src/core/config/schema.ts` validates brands and logging at boot with JSON-path errors. legacyApiKey, sender and events.ses are optional validated sections; `clients` is validated by Mailstack Pro; alerts is reserved and uninterpreted. Node uses `loadNodeConfig()`; Worker setup bundles validated JSON and records `BUILD_CONFIG_SHA` in Wrangler vars. The custom build verifies the input hash. `includeSecrets` needs an audit sink at boot; both runtime loaders currently reject it; keep includeSecrets false. Tests/typecheck generate the example bundle; rerun setup with the external config before building.

For a complete validated JSON example and legacy migration commands, see
[configuration](README.md#complete-configuration-example) and
[registry migration](README.md#migrating-a-legacy-brand-registry). Logging levels,
precedence, `secretFields`, `subjectRoles` and policy constraints are described under
[logging policies](README.md#logging-policies). Defaults stay `resend: "off"`; execution requires the extension capability documented in README.

### API keys: free core vs Mailstack Pro

The free core (`src/clients.ts`) authenticates ONE full key: `API_KEY` / `legacyApiKey`
(scope `send` plus `hook:<id>` for sources with `legacyKey: true`, all brands/templates, `to` override allowed). Free options:
`enabled`, `env`, `attachments`, `rawContent`, `signatureSecretEnv` (Sellf signature on the full key).
Restricting `scopes`/`brands`/`templates`/`recipientOverride` fails validation
(`additional or restricted API keys require Mailstack Pro`).

Additional keys (`clients`), restrictions, `rate`, `resendCallback` and the `panel` client
live in Mailstack Pro (`mailstack-pro/src/keys.ts`, CLI `node scripts/client.ts create`).
Pro registers a `KeyProvider` through the extension `keys(config)` hook; `authenticate`
checks the full key first, then asks the provider. A valid scoped token without a valid
license may come back as `{denied: 'license', client}`; the core swaps in the configured
client, answers `403 license_required` on send, hooks and every internal route except
`GET /internal/v2/capabilities` (panel scope + assertion), which reports
`license.state: invalid` and all Pro features `disabled: license` (`src/core/capabilities.ts`;
also protocol range, platform, feature reasons, limits, `backupWindowDays`, job stats and
derived public transit keys (never the private `TRANSIT_KEYS` secret);
`cloudflare.plan: "free"` keeps every feature, selects the API operation budget
and sets `backupWindowDays` to 7).
The full key never depends on licensing. `clients` without a key provider stops
Node startup and `npm run setup`; a configured extension that fails to import or
initialize is only marked unavailable (`createExtensionHost` in
`src/core/extension-host.ts`), leaving the full key working (N7). Extension schema comes from Kysely-builder
`migrations` with a checksummed manifest and the `ext_migrations` ledger, plus `reconcile`
with an `ext_reconcile` generation (`src/core/ext-migrations.ts`; README Extensions). The Worker gets Pro keys only from a build with
`MAILSTACK_PRO_PATH` in `.env` (generated `src/core/pro.generated.ts`, license cache in D1,
secret `MAILSTACK_LICENSE`, `proCommit` in `/health`); see README.
Core still enforces the returned principal (`permits`, `recipientOverride`, `attachments`)
in send/sources/panel; core tests use `test/fixtures/keys.ts` as a stand-in provider.

### How to add a brand
1. Append an entry to `brands` in the external JSON with a new id.
2. Set `from` to a **verified SES sender** (domain/identity must be verified in the
   account region, `SES_REGION`).
3. Set `to` to the fixed inbox, list the site's `allowedOrigins`, and fill `theme`.
4. Add a test in `test/brands.test.ts` if you want, then `npm run typecheck && npm run test`.
5. Redeploy.

No code changes are needed elsewhere — `getBrand` / `findBrandByOrigin` read the loaded configuration in `src/core/config/index.ts`.

### Form nonce

Brands can opt into `requireNonce: true` with a nonempty `products` selection.
`GET /altcha/challenge?brand=<id>&product=<name>` from an allowed origin returns
`{altcha, nonce}` instead of the flat ALTCHA challenge. Submit the solution and nonce;
the nonce is valid for ten minutes and is consumed before captcha verification.
The nonce product becomes `type`; fetch a fresh pair for every attempt. Trusted sends
skip this check. See [form instructions](README.md#public-forms-using-altcha) for
product matching, errors and the scope of the `nonce`/`product` control fields.

## Templates

Template copy, form kinds, languages, source overlays and rollback are documented in [README](README.md#template-copy-and-optional-languages). Presentation is configuration data; renderers do not recognize brand or source system names.

Besides the eight types, configuration may define **named templates** (`mailTemplates.custom.<id>`,
global or per brand) with a Markdown body and `[[button]]`, `[[fields]]`, `[[code]]`, `[[note]]`,
`[[items]]`, `[[totals]]` components, or an HTML body reduced to an allow list by parse5
(`layout: "none"` sends a complete document). Built-in bodies accept a `markdown` block.
Clients with `rawContent: true` may send their own body in `content`. Fields are escaped
for text, attributes and URLs; amounts arrive formatted, nothing is calculated. Syntax,
limits and examples: [docs/templates.md](docs/templates.md#named-templates).

mailstack can send different **kinds** of email, all sharing one per-brand look. The
chrome (header band with logo/accent + footer with address/phone/site) lives in a single
**layout** (`src/templates/layout.ts`); each **template type** only produces its own
content. The type is chosen by the `template` control key — **public requests are always
pinned to `contact`**; only trusted requests may pick another type.

The "Sent by Mailstack" footer links to the site in the email's language (`/pl` for Polish and
no language, `/` otherwise). `mailTemplates.poweredBy: false` (root or brand, brand wins;
compiled into `plans.hideFooter`) removes it only while the key provider's `licensed()` (Pro
license cache) confirms the license; capabilities report `layout.poweredBy`. See
[footer](docs/templates.md#footer).

Every value is HTML-escaped. Subjects/headings follow the existing brand conventions; new
copy uses hyphens and colons (no em-dashes). Without presentation patches, the built-in recipes retain the legacy output.
See [template configuration](docs/templates.md) before changing text or languages.

| `template` | Purpose | Content fields (all optional unless noted) |
|---|---|---|
| `contact` *(public)* | Contact-form submission | any fields → rendered as a label/value table; `message` → its own block; `type` tweaks the subject. Reply-To = submitter `email`. |
| `welcome` | Onboarding / welcome | `name`, `intro`, `body`, `ctaUrl`, `ctaLabel` |
| `received` | "We got your message" ack | `name`, `refId`, `summary` |
| `bank-transfer` | Bank transfer instructions/reminder | `orderId`, `holder`, `account`, `bank`, `title`, `amount`, `currency`, `deadline`, `orderUrl`, optional `reminder`; `orderUrl` is secret |
| `payment` | Payment confirmation | `amount` (shown), `currency` (default `PLN`), `item`/`description`, `orderId`, `date`, `invoiceUrl` (→ "Pobierz fakturę" button), `name` |
| `license` | License delivery | `name`, `productName`, `tier`, `domain`, `licenseKey`, `activationUrl`, `instructions`; `licenseKey` and `activationUrl` are secret |
| `refund` | Refund confirmation | required `amount`, `currency`, `productName`, `transactionId`, `paymentId`, `refundId`, `isFullRefund`, `totalRefunded`, `refundedAt`; optional `reason` |
| `notice` | Generic catch-all | `heading`, `paragraphs` (string or array of strings), `ctaUrl`, `ctaLabel`, `subject` (subject override) |

Notes:
- **Reply-To:** `contact` replies to the submitter's `email`; all other types reply to the
  brand inbox (`brand.to[0]`) so a recipient's reply reaches the brand. Trusted requests may
  override with `replyTo`.
- **Subject:** each type computes its own subject; a trusted `subject` override always wins.
- `notice.paragraphs` may be a JSON array (joined into blocks) or a string with blank-line
  separators.

### How to add a template type
1. Create `src/templates/types/<id>.ts` exporting a `TemplateDef` (`id`, optional
   `publicAllowed`, `subject(brand, data)`, `render(brand, data) => { heading, bodyHtml,
   bodyText, previewText?, jsonLd? }`, optional `secretFields` and `subjectRoles`). Build HTML with the shared helpers from `../layout`
   (`escapeHtml`, `paragraph`, `summaryTable`, `ctaButton`/`ctaText`) so it stays on-brand —
   do **not** re-create the header/footer chrome.
2. Register it in the `TEMPLATES` map in `src/templates/index.ts`. Also update the presentation manifest/recipes and
   their configuration contracts when adding a configurable type.
3. Leave `publicAllowed` falsy unless the type is safe for unauthenticated browser use
   (only `contact` is). The handler pins public requests to `contact` regardless.
4. Add a test in `test/template-types.test.ts`, then `npm run typecheck && npm run test`.

### Auto-reply

A public **contact** submission can optionally send a confirmation back to the person who
submitted (a "we received your message" email), in addition to the main email to
`brand.to`.

- **When it fires:** public mode + `contact` template + a syntactically valid submitter
  `email`, and only **after the main email was sent successfully**. Trusted/transactional
  sends never auto-reply.
- **Enable/disable:** the brand enables it with `brand.autoReply: true` (default `false`).
  A request can only turn it off: `autoreply` `0`/`false`/`no`/`off`/empty disables it for
  that submission; `1`/`true`/`yes`/`on` does not enable it for a brand with `autoReply`
  off. The demo `acme` brand defaults to **on**; `demo` is off.
- **What it sends:** the `received` template (override per brand with
  `brand.autoReplyTemplate`), themed for the brand, `from: brand.from`, `to:` the
  submitter, `replyTo: brand.to[0]` so their reply reaches the brand inbox. Its text comes
  from configuration only: no submitted field is rendered (the greeting always uses the
  variant without a name, `greetingWithoutName`). The only summary is the product of a
  verified form nonce (brands with `requireNonce`), which is always one of `brand.products`.
- **Non-blocking + best-effort:** dispatched via the Worker's `ctx.waitUntil`, so it never
  delays the response; if the auto-reply send fails it is swallowed (the submission already
  succeeded → the user still gets `{success:true}`). It is a single direct send and never
  triggers another auto-reply.

```bash
# Opt a single submission out of the brand's default auto-reply:
curl -X POST https://mail.example.com/v1/send \
  -H 'content-type: application/json' -H 'origin: https://acme.example' \
  -d '{ "brand":"acme", "email":"jane@example.com", "message":"...",
        "autoreply":"0", "cf-turnstile-response":"<token>" }'
```

## Email markup (schema.org / Gmail)

Emails can carry **schema.org markup** — a `<script type="application/ld+json">` block in the
`<head>` — so Gmail (and, partially, Yahoo) render **action buttons** in the message bar
(GitHub-style), **Promotions-tab annotations** (deal badge, promo code), or **reservation**
cards. It is not an SMTP header; clients that don't support it ignore it (graceful degradation).

> **Allowlisting caveat:** markup renders to *arbitrary* recipients only after you register the
> sender with Google (sample to `schema.whitelisting+sample@gmail.com`; needs DKIM/SPF, volume,
> low spam). It renders to **your own inbox** and in Google's **Email Markup Tester** with no
> registration — enough to develop and verify. Outlook uses a different format; Apple Mail: none.

### Adding markup

Send a reserved `markup` control key — **trusted mode only** (`Authorization: Bearer <API_KEY>`);
it is ignored for public browser requests, like `to`/`template`. The value is an **array of
directives**, each tagged with `kind`:

```jsonc
{
  "brand": "acme", "template": "payment", "to": "buyer@example.com",
  "amount": "149.00", "orderId": "ORD-7788",
  "markup": [
    { "kind": "viewAction", "name": "See order", "url": "https://acme.example/o/ORD-7788" },
    { "kind": "discountOffer", "discountCode": "WELCOME10", "description": "10% off", "availabilityEnds": "2026-08-01" },
    { "kind": "schema", "type": "ParcelDelivery", "props": { "trackingNumber": "1Z999" } },
    { "kind": "raw", "value": { "@type": "FlightReservation", "reservationId": "ABC123" } }
  ]
}
```

| `kind` | Produces | Key fields |
|---|---|---|
| `viewAction` | `EmailMessage` → `ViewAction` (go-to button) | `name`, `url` (http/https) |
| `confirmAction` | `EmailMessage` → `ConfirmAction` + `HttpActionHandler` (one-click) | `name`, `url` |
| `trackAction` | `ParcelDelivery` + `TrackAction` | `url`, `carrier`, `expectedArrivalUntil`, `orderNumber`, `merchant`, `deliveryAddress` ({streetAddress,addressLocality,addressRegion,addressCountry,postalCode}), `itemShipped` (name string or {name,url,image,sku}) — Gmail's real ParcelDelivery spec requires all of these, not just a url; optional `trackingNumber` |
| `discountOffer` | `DiscountOffer` (Promotions tab) | `discountCode`; optional `description`, `availabilityStarts/Ends` |
| `promotionCard` | `PromotionCard` (image card) | `images` (http/https, ≥1) or `image`; optional `name`, `url` |
| `organization` | `Organization` (logo) | `name`, `logo` (url) |
| `schema` | `{ "@type": <type>, ...props }` | `type`, `props` — any schema.org type |
| `raw` | passthrough of a full JSON-LD object | `value` (plain object with a string `@type`) |

Invalid or unknown directives are **dropped** (fail-soft) — the email still sends. Non-http(s)
action URLs are rejected. Caps: ≤ 5 blocks, ≤ 16 KB total, bounded nesting depth.

### Template auto-markup and the merge rule

A template may derive markup from its own data. Today the **`payment`** template emits a
`ViewAction` when the request carries an `orderUrl` ("Zobacz zamówienie") or `invoiceUrl`
("Pobierz fakturę"). This applies to Sellf emails too, since they render through the same path.

Control is **per request**, no config flags:

- **Omit** `markup` → the template may add its own markup.
- **Include** `markup` (any array) → your blocks win wholesale; template auto-markup is suppressed.
- `"markup": []` → no markup at all for this email.

To make a template emit its own markup, build blocks with the helpers in `src/markup` and return
them as `RenderedBody.jsonLd` (see `src/templates/types/payment.ts`).

## Sellf webhook (`/v1/hooks/sellf`)

`POST /v1/hooks/sellf` turns Sellf webhook events into branded emails to the customer,
using the shared templates, including bank-transfer instructions.

- **Auth: Bearer required.** Sellf uses the full API key or a Pro client with `hook:sellf`
  scope. `legacyApiKey.signatureSecretEnv` (free) or a Pro client's signature reference additionally require a valid
  `X-Sellf-Signature` (see Send logging and idempotency below). Missing/invalid
  credentials return `401 {success:false,message:"unauthorized"}`.
- **Brand:** `?brand=<id>`, defaults to `sources.sellf.defaultBrand` or the first brand in the registry. Unknown brand → `400 {success:false,message:"unknown brand"}`.
- **Body and response:** see the [Sellf event contract](README.md#sellf-event-contract).
  Malformed JSON is 400; invalid envelopes are 400 `invalid_envelope`. Mapped events
  with missing template-required output return 422 `invalid_event_data` (template
  keys only; recipient errors use their input path) before recording or sending.
  Mailstack validates authentication, recipient and template completion; Sellf owns
  refund status, totals, full/partial consistency, currency and amount business rules.
  Amount transforms accept safe integer minor units and render with a decimal dot.
  Notice/welcome product interpolation is optional; payment/refund require product.
- **Unsupported:** `subscription.created/updated/canceled/trial_ending/renewal_upcoming`,
  `invoice.paid/payment_failed` and `license.revoked` return 422 `unsupported_event`
  with the event name, for complete and incomplete data alike. Disable these events
  in the sender; retry does not fix this permanent configuration error. Other unknown
  events return 200 `{success:true,ignored:"<event>"}` without an id.
- **Delivery:** awaits the shared pipeline and uses `deliveryResponse(result, true)`.
  First success includes `id` when recorded; duplicates return that id and
  `idempotent:true`. Level none has no id but retains deduplication. A lost ACK can be
  retried with the identical event. Keep 409 in_progress/outcome_unknown/conflict,
  502 send_failed and 503 log_unavailable decisions as documented in README.

### Event → template mapping

Defined in `docs/sources/sellf.json`, consumed by `src/sources.ts`. Omitting
`sources` installs this preset; an explicit source registry replaces it. See
[configurable sources](README.md#configurable-webhook-sources) for closed operations.

| Sellf event | Template | Key mapping |
|---|---|---|
| `purchase.completed` | `payment` | customer.email, product.name, order.amount (minor), currency, order UUID or PI/CS, timestamp; bank_transfer renders received payment; licenses[] ignored; no keys |
| `refund.issued` | `refund` | customer.email, product.name, refund.amount (minor), refund.currency, payment CS or PI |
| `waitlist.signup` | `notice` | customer.email, product.name |
| `lead.captured` | `welcome` | customer.email, product.name; no CTA |
| `access.expired` | `notice` | customer.email, product.name |
| `order.placed` / `order.payment_reminder` | `bank-transfer` | customer.email, order.orderId, transfer holder/account/bank/title, amount/currency, paymentDeadline, payUrl; key/ref: orderId |
| `order.cancelled` | `notice` | customer.email, order.orderId, cancelReason and optional cancelReasonText; key/ref: orderId |
| `order.participants_needed` | `notice` | customer.email, product.name, order.orderId, reminder.stage (1/2), participantsUrl; key: orderId + stage, ref: orderId |
| `access.granted` | `welcome` | every grantSource; customer.email, product.name, access.id; key/ref: access.id |
| `license.issued` | `license` | customer.email, product.id/name, licenseKey, license.id; key: license.id, ref: license.orderId/order/id |

Only `license.issued` sends keys; purchases ignore `licenses[]`. Sellf selects where to emit/subscribe
to `access.granted`; every received event sends welcome. Source actions may add mapped `requiredFields`;
refs and identity selections also accept `join`. See README for explicit source
registry upgrades and the 24-hour idempotency window.

Source `invoice.paid` amounts are major and its subscription has only an ID, without
status/period. Source revocation has license.email/id/order/revokedAt and optional
expiry, without token or dispute reason/status. Stripe disputes notify only through
revoked license rows; no rows means no notification. Renewal/revocation support is
not implemented. The README table lists every explicitly unsupported event.

### Add a new event mapping
Edit `docs/sources/sellf.json` and the example configuration, selecting an existing
template and covering its `requiredFields`. Use only closed field mappings; license keys are sent exclusively by `license.issued`.
Remove a reject action only after implementing a complete consumer contract.
Recommend only `purchase.completed` and `refund.issued` for purchase/refund emails;
enable other supported events only when needed, and disable all rejected events.
Add handler regressions and run typecheck/tests.

### Example

```bash
curl -X POST "https://mail.example.com/v1/hooks/sellf?brand=acme" \
  -H 'content-type: application/json' \
  -H "authorization: Bearer $MAILSTACK_API_KEY" \
  -d '{
    "event": "purchase.completed",
    "timestamp": "2026-06-10T09:30:00.000Z",
    "data": {
      "customer": { "email": "buyer@example.com", "firstName": "Jane", "lastName": "Smith" },
      "product": { "name": "Pro Plan" },
      "order": { "amount": 4999, "currency": "usd", "sessionId": "cs_test_123" }
    }
  }'
# -> { "success": true }   (payment email, subject "Potwierdzenie płatności - cs_test_123")
```

## Security model

- **Origin allowlist (public mode):** only listed origins may submit; CORS reflects the
  exact origin, never `*`.
- **Turnstile:** every public submission is verified server-side against Cloudflare; the
  verifier fails closed on network/parse errors. Hostname must exactly match a host from
  `brand.allowedOrigins`, configured `turnstileAction` must match, and Siteverify times out after 5 seconds.
- **Honeypot:** a filled `botcheck` field is silently dropped (looks like success to bots).
- **Fixed recipient / anti-relay:** the recipient is always `brand.to` from server config
  in public mode. `to`/`from` in the request body are ignored, so the endpoint can never be
  used as an open relay. Covered by a regression test.
- **Rate limit:** D1-backed fixed window (8/hour per brand+IP). Degrades open when
  storage is missing or fails; public requests still require captcha. ALTCHA single-use
  recording remains fail-closed and returns 403 when storage is unavailable.
- **Bearer compare:** trusted-mode token is compared in constant time.
- **Output escaping:** every field value is HTML-escaped before rendering (no stored/reflected XSS).
- **Template markup:** Markdown is rendered by our renderer from `marked` tokens (HTML in
  Markdown is shown as text); HTML from configuration or `content` is parsed by parse5 and
  only allowed elements/attributes are serialized; URLs from fields must be http(s), fields
  inside literal URLs are percent-encoded. `content` needs `rawContent: true`, is capped at
  16 KiB, archived as a placeholder below `full` and never replayed. The panel shows archived
  HTML in an empty-sandbox iframe behind `default-src 'none'`.
- **Markup safety:** JSON-LD is embedded via a JSON-safe serializer that escapes `<` (neutralizes
  a `</script>` breakout) and U+2028/U+2029; action URLs must be http(s); markup is trusted-mode
  only and capped in count/size (never injectable by public requests).
- **Size/shape guards:** body capped at 64 KiB (10 MiB for attachment-enabled send clients), ~40 fields, 5000 chars/value; non-object JSON rejected.
- **No secrets in code:** SES/Turnstile/API credentials are read from `env` at runtime only.

## Delivery events and operations

`POST /v1/events/ses` accepts signed SNS subscription confirmations and SES events.
Configure exact `events.ses.topicArns` and `accountIds`, the runtime keyring and
`SES_CONFIGURATION_SET`; see [SES/SNS setup](README.md#ses-events).
When an extension defines `onEvent`, each delivery transition and each new SES event of a
message row is also written to `domain_events` in the same atomic batch as the status
change (unique `cause` per transition or SNS notification; `ref_digest` only for
consumers with `eventRef`). Without a consumer or at level `none` nothing extra is written.
Stored events reach `onEvent` only through the fan-out (no job row; cursor in
`ext_event_cursor` moved conditionally; Worker runs it after the send and on the minute cron,
Node's job clock within a second); only events without a row (level `none`, unavailable
storage) are delivered once from memory.
`onEvent(event, ctx, resume)` returns `{ack: true, writes}` (deliveries, committed in one
batch with the cursor, one event per step), or
`{partial: <last endpoint>, writes}` to be called again with `resume`; an exception,
5-second timeout or other result keeps the cursor. On the Worker each invocation counts
its D1 calls (`src/core/budget.ts`; 40 of Free's 50, 990 on `paid`) and claims a job
step only while its declared `ops` fit. An extension `queue` keeps work in its own table
under its own lease and token (Pro webhook deliveries); its `due` query joins the one-read
idle probe and `capabilities.jobs` counts it. A configured extension unavailable for
initialization or schema holds erasure (pending, no attempt) and retention deletion;
erasure jobs are claimed before all others. Retention deletes events confirmed by every
consumer after 24 h and unconfirmed ones after 7 days, recording `ext_event_gaps` and
moving the cursor (`capabilities.jobs.events_dropped`); erasure deletes the subject's
events. `capabilities.features.events` reports `durable` or the reason. Node SMTP records
local relay acceptance; downstream delivery events and DSN polling are not included.

Use [Docker installation](README.md#run-with-docker-node--sqlite) for Node/SQLite.
Keys are managed with [npm run keys](README.md#content-and-index-keys); the API receives
public content keys and index keys, while private content keys stay outside its volume.
Retention runs hourly (Worker: the single minute cron, minute 17 UTC runs only retention and other minutes only jobs; Node first after 30 seconds). Node makes
startup/daily SQLite snapshots and keeps seven. See [retention and snapshots](README.md#retention-and-snapshots)
and [ntfy alerts](README.md#ntfy-alerts) for storage lifecycle and notification setup.

## Secrets

Set with `npx wrangler secret put <NAME>` (values live only in Cloudflare, never in git):

```bash
npx wrangler secret put SES_ACCESS_KEY_ID      # AWS IAM access key id (scope to ses:SendEmail)
npx wrangler secret put SES_SECRET_ACCESS_KEY  # AWS IAM secret access key
npx wrangler secret put TURNSTILE_SECRET       # Cloudflare Turnstile secret key
npx wrangler secret put API_KEY                # long random bearer for trusted mode
npx wrangler secret put ALTCHA_HMAC_KEY        # ALTCHA brands
npx wrangler secret put CONTENT_PUBLIC_KEYS    # public JWK set from npm run keys
npx wrangler secret put INDEX_KEYS             # index-key array from npm run keys
npx wrangler secret put B2_KEY_ID              # erasure register (with B2_ENDPOINT, B2_BUCKET, B2_APP_KEY, BACKUP_AGE_RECIPIENT; docs/backup.md)
npx wrangler secret put PANEL_ASSERTION_KEYS   # Pro panel: profile a binding or profile b internal route, JSON [{kid, key}]
npx wrangler secret put TRANSIT_KEYS           # Pro panel transit envelopes; never content private keys
npx wrangler secret put TOMBSTONE_REGISTRY_ID  # initialized B2 erasure register
npx wrangler secret put MAILSTACK_LICENSE     # Pro license
npx wrangler secret put PRO_WEBHOOK_KEYS      # Pro encrypted endpoint secrets
npx wrangler secret put EGRESS_KEYS           # Worker outbound callbacks through VPS egress
npx wrangler secret put EGRESS_ACCESS_CLIENT_ID
npx wrangler secret put EGRESS_ACCESS_CLIENT_SECRET
```

For the full B2 register settings, initialization and key permissions see
[backup.md](docs/backup.md); for egress configuration and key boundaries see
[architecture.md](docs/architecture.md#network-and-egress).

For local `npx wrangler dev`, copy `.dev.vars.example` → `.dev.vars` and fill placeholders
(`.dev.vars` is gitignored). The non-secret `SES_REGION` lives in `wrangler.toml [vars]`.

## Deploy notes

1. **Create the D1 databases** with `npx wrangler d1 create mailstack` and
   `npx wrangler d1 create mailstack-preview`, then put their ids in `.env`
   (`MAILSTACK_D1_ID` / `MAILSTACK_D1_PREVIEW_ID`). Run `npm run setup`, then
   `npx wrangler d1 migrations apply DB --local` for a fresh development database.
   Use the shared upgrader through `npm run release` for remote installation/upgrades.
2. **Verify the SES sender(s)** (domain or email identity) in the SES console for the
   region in `SES_REGION` (default `eu-west-1`), and move the account out of the SES
   sandbox so it can mail arbitrary recipients.
3. **Set the secrets** (see above).
4. **Release:** `npm run release` (setup, shared remote schema upgrade, then deploy). The guard runs before setup, fetches `origin/main`,
   and requires a clean tree plus HEAD equal to `origin/main` or tagged and reachable
   from it. A Worker other than `mailstack` (`MAILSTACK_WORKER_NAME`, e.g. staging) only needs
   a clean tree on any branch. It passes HEAD as `BUILD_COMMIT` to Wrangler. Export `MAILSTACK_HEALTH_URL`
   (the full `/health` URL) to verify the deployed commit; without it the check is
   explicitly skipped. `/health.version` comes from package.json; commit defaults to `dev`.
   `npm run release` performs: setup from the external config (+ `MAILSTACK_PRO_PATH`),
   migration manifest check, `npm run migrate:worker` (shared upgrader), manifest recheck, then the
   guarded deploy of the same files; no example generator (`npm test`/typecheck) in between.
   Release tags `v*` run checks and publish the container image; the private-config
   Worker deploy workflow is deferred. See README for release tags and local Compose.
   With Mailstack Pro, `MAILSTACK_EGRESS_URL` in `.env` (plus secrets `EGRESS_KEYS`, `EGRESS_ACCESS_CLIENT_ID`,
   `EGRESS_ACCESS_CLIENT_SECRET`) points webhooks and resend source at the `egress` service of the panel's Compose,
   behind a Tunnel + Access (Pro README). Without all four they stay `disabled` (`platform:secure_egress_unavailable`).
   **Configuration only:** `npm run config:push` (README "Changing the configuration only") deploys an
   edited `MAILSTACK_CONFIG` with the deployed code: the checkout must equal `/health` `commit`/`proCommit`,
   the previous configuration comes from the checkout's last setup (or `--from`) and must match `/health`
   `config`; it prints changed renders, deploys after confirmation (`--yes`), checks the new `config` in
   `/health` and rolls back to the replaced version on failure. Schema changes need `npm run release`;
   `MAILSTACK_CONFIG_POST_PUSH` runs after success.
5. **Custom domain:** add a route / custom domain (e.g. `mail.example.com`) to the Worker
   in the Cloudflare dashboard or via `wrangler`.
   Optional `MAILSTACK_INTERNAL_ROUTE` adds a second domain serving `/internal/v2/*` and `/internal/ext/pro/*`
   for the panel (needs Pro keys, `PANEL_ASSERTION_KEYS`, Cloudflare Access in front and
   `MAILSTACK_ACCESS_TEAM_DOMAIN` + `MAILSTACK_ACCESS_AUD` so the Worker checks the Access JWT).
   A public `MAILSTACK_ROUTE` disables `workers.dev` and preview URLs. Profile (a) uses the `Internal`
   service binding with no permanent internal route. See [internal API](docs/internal-api.md).
6. **Frontends:** point each site's form at `POST /v1/send` with the right `brand`, and add
   the Cloudflare Turnstile widget so a `cf-turnstile-response` token is included.

## Code layout

```
src/
  index.ts             router (health, /v1/send + CORS preflight, /v1/hooks/sellf, /internal/v2 + /internal/ext on INTERNAL_HOST, brand logo asset)
  worker.ts            Worker entrypoint and Internal service binding
  clients.ts           full-key authentication and Pro key-provider boundary
  send.ts              POST /v1/send handler: modes, validation, template select, anti-relay, auto-reply; shared renderAndSend + bearer helpers
  sources.ts           generic POST /v1/hooks/<id> engine; Sellf preset in docs/sources/sellf.json
  turnstile.ts         Turnstile siteverify (injectable)
  ses.ts               Amazon SES v2 send via aws4fetch (injectable)
  core/extension-host.ts runtime-neutral extension host (ExtensionDb sandbox + batch, routes, onEvent, beforeDelete, features)
  core/config/         strict schema, Node/Worker loaders, brand lookups, generated bundle
  templates.ts         back-compat shim (re-exports escapeHtml/humanizeLabel/renderEmail)
  templates/
    layout.ts          shared brand chrome + helpers (escapeHtml, paragraph, summaryTable, ctaButton)
    index.ts           template registry + getTemplate + legacy renderEmail wrapper
    config-schema.ts   presentation/language schema
    config.ts          boot compilation of bounded template plans
    locale.ts          exact/base/default presentation resolution
    prepare.ts         bounded HTML/text rendering and archive metadata
    types/contact.ts   contact form (publicAllowed) — the original behavior
    types/welcome.ts   onboarding / welcome
    types/received.ts  submission acknowledgement
    types/payment.ts   payment confirmation
    types/notice.ts    generic catch-all
    types/license.ts   standalone license delivery
    types/refund.ts    refund confirmation
    types/bank-transfer.ts bank transfer instructions/reminder
    markdown.ts        Markdown and component renderer, order rows
    html.ts            parse5 allow list, HTML field holes, generated text
    custom.ts          named templates, request content
  markup/              schema.org email markup (JSON-LD)
    builders.ts        typed builders (viewAction, discountOffer, ...) + generic schema()/raw()
    serialize.ts       safe JSON-in-<script> serialization (neutralizes </script>) + head assembly
    index.ts           buildBlocks() — validate/fail-soft/cap; re-exports builders + serialize
  runtime/             Node listener, SMTP/SES selection, maintenance and SQLite setup
  events/              SNS verification and SES event normalization
  core/store/          Kysely D1/SQLite drivers, migrations, audit and backup
  core/logging/        policy resolution, projection and delivery logging
  core/retention.ts    expiry cleanup and stale-send reconciliation
  core/jobs.ts         leased, budgeted background jobs and queue drain
  core/events.ts       durable event fanout, cursors and gap retention
  core/erase.ts        bounded erasure job with fixed scope
  core/offsite.ts      independent B2 erasure register and verification
  core/access.ts       Access JWT verification for internal HTTPS
  core/panel.ts        shared token/assertion-v2 authorization
  core/transit.ts      one-use transit envelope verification
  core/capabilities.ts protocol, features, limits and backup window
  adapters/            SMTP sender and ntfy notifier
  ratelimit.ts         store-backed fixed-window limiter
  cors.ts              origin allowlist + CORS headers
  types.ts             shared types (Env, Brand, TemplateDef, SendDeps, ...)
test/                  vitest suites (pure functions + handler with mocked deps)
```

Side effects (Turnstile verify, SES send, clock) are injected via a `SendDeps` object so
the handler is unit-testable without network or the Workers runtime.

## Commands

```bash
npm install
npm run typecheck   # tsc --noEmit
npm run test        # vitest run
npm run dev         # npx wrangler dev (needs .dev.vars + D1 preview id)
npm run release     # setup, shared remote schema upgrade, guarded deploy
npm run deploy      # guarded deploy only; use release for remote install/upgrade
```

## TODO (infra/deploy)

- Copy `.env.example` → `.env` and set `MAILSTACK_D1_ID` / `MAILSTACK_D1_PREVIEW_ID` (+ optional `MAILSTACK_ROUTE`).
- Run `npm run setup` — generates `wrangler.toml` from `.env` and bundles the external `MAILSTACK_CONFIG` and creates `src/assets/logo.ts` from its example.
- Edit the external JSON with your real brand(s). (Don't edit the generated `wrangler.toml` — change `.env` instead.)
- Set the provider, captcha and logging keys described in README, plus trusted credentials.
- Verify SES senders (domain/email identity for each `from` address) and leave the SES sandbox.
- Add a custom domain/route for the Worker.
- Replace `src/assets/logo.ts` with your own PNG (base64-encoded) and update `brand.theme.logoUrl`.

## Send logging and idempotency

All outgoing mail, including public submissions and auto-replies, uses the logging
pipeline before contacting the configured provider. The effective `logging` policy
comes from global, brand, and template settings. `requireLog: true` returns `503` with `code: "log_unavailable"`
without sending if the intent cannot be recorded. With `requireLog: false`, delivery
continues without a log when storage or keys are unavailable. `level: "none"` writes no
message row and needs no encryption keys. With an idempotency key, it stores only a
client-scoped hash in `guards`, expiring after 24 hours. Missing or unavailable storage
allows delivery without deduplication, even with `requireLog: true` at level `none`.

Trusted `POST /v1/send` requests accept:

| Input | Contract |
|---|---|
| `ref` | Optional string of 1-128 characters; otherwise `400 invalid_ref`. Stored encrypted with a correlation index. |
| `Idempotency-Key` header | Optional `[A-Za-z0-9._:-]{1,128}`; otherwise `400 invalid_idempotency_key`. |
| `resendOf` | Approved source jobs only: owner, brand, template, recipients and key must match. Without an enabled extension: `400 not_supported`. |
| `attachments` | Array of `{ filename, contentType, contentBase64 }`; requires `attachments: true` on a trusted client. |

These keys are excluded from template content. Public requests ignore them and the
idempotency header. Trusted responses include `id: "msg_..."` whenever the send has a
message row; public response shapes are unchanged. Sellf hook responses use the
same trusted delivery contract, including `id` and `idempotent` when applicable. Provider failures retain `message: "send failed"`, with additive
`code: "send_failed"` and HTTP `502`.

Idempotency keys are scoped to the authenticated client (`legacy` for the legacy API
key; public sends use client id `public` without deduplication). At level `none`, a
repeated key returns `200 {success:true,idempotent:true}` without an `id` or another
send, including while the original attempt is pending or its outcome is uncertain.
Explicit provider refusal releases the key for retry; preparation errors leave it
available. Success and uncertain outcomes retain the key until expiry and guard cleanup.
Only levels `meta`, `masked` and `full` detect conflicts when the same key has a different
request body. At those levels, a matching request follows this table:

| Original state | Repeated request |
|---|---|
| `sent` or a later delivery state | `200 {success:true,id,idempotent:true}` without another send |
| `sending` | `409`, `code: "in_progress"` |
| `send_failed` (explicit provider refusal) | Clear the old key and execute a new attempt |
| `unknown` (exception, timeout, or uncertain result) | `409`, `code: "outcome_unknown"`; no automatic retry |
| Different request with the same key | `409`, `code: "idempotency_conflict"` |

An `unknown` result needs provider reconciliation before considering another send.
Mailstack Pro provides the operator panel and resend endpoints. The SES
adapter makes one request per attempt. No idempotency key
means no deduplication. Generated contact receipt timestamps do not change request
identity; recipient, subject, content, Reply-To, ref and explicit markup do.

Sellf uses the generic source engine and requires a Bearer client with `hook:sellf`
scope. `signatureSecretEnv` names the optional runtime signing secret;
the same field applies to every allowed source. Old aliases require the offline migration described in README. When configured, the runtime secret and
`X-Sellf-Signature: t=<unix>,v1=<hex>` are required (HMAC-SHA256 over `${t}.${rawBody}`,
300-second tolerance); invalid credentials return `401 unauthorized`.

Source keys are `source:<id>:<event>:` followed by
`JSON.stringify([brandId, selectedIdentityOrBodyDigest])`, then scoped to the client
by the pipeline. The body fallback is the first 32 hex characters of SHA-256.
The Sellf preset selects saved order UUID then PI/CS for purchases and refund ID
for refunds. Orders use orderId, licenses license.id, and access grants access.id;
participant reminders combine orderId and stage. Legacy notice/welcome events
use order CS/PI then payment CS/PI. Purchase `ref` selects UUID then PI/CS; refund
`ref` selects PI then CS; license `ref` selects orderId/order/id. See the preset
for the remaining selections. Different refund IDs
produce separate deliveries. Missing refund IDs fail the refund template requirement.
Duplicate, pending, conflict and uncertain outcomes follow the table above.
Comparison covers mapped delivery intent; level `none` compares only the key.

Keys expire after 24 hours. The new `source:` namespace does not look up older
`sellf:` keys. Retrying any event sent by the former adapter may send it again;
reconcile outstanding deliveries when changing versions.

Set optional `SES_CONFIGURATION_SET` in `.env` and run `npm run setup` to include it in
Worker vars. For the full B2 register settings, initialization and key permissions see
[backup.md](docs/backup.md); for egress configuration and key boundaries see
[architecture.md](docs/architecture.md#network-and-egress).

For local `npx wrangler dev`, it may also be set in `.dev.vars`. Only sends
with a message row include `ConfigurationSetName` and tags `ms_id` (message id),
`ms_brand` (brand id). SES `MessageId` and the encrypted response body are recorded;
response headers are excluded. No open/click tracking configuration is sent.

### Attachments

Trusted send clients must set `attachments: true` in their configuration (default false,
including the legacy key). Public requests ignore the `attachments` control key.

```json
{"brand":"acme","template":"notice","attachments":[{"filename":"note.txt","contentType":"text/plain","contentBase64":"SGVsbG8="}]}
```

Allowed MIME types and extensions: `application/pdf` (`.pdf`), `image/png` (`.png`),
`image/jpeg` (`.jpg`, `.jpeg`), `text/plain` (`.txt`), `text/csv` (`.csv`),
`text/calendar` (`.ics`), `application/xml` and `text/xml` (`.xml`). Filenames must
match `[\w .()-]{1,100}` and have a matching extension. Base64 must be canonical,
with padding and no whitespace. PDF, PNG and JPEG require matching magic bytes.
Maximum: 5 files and 7 MiB decoded in total. Request bodies remain limited to
64 KiB; authenticated send clients with attachment permission have a 10 MiB limit.
Both declared and streamed body sizes are checked before parsing.

Missing client permission returns `403` with `code: "scope"`; unsupported MIME types
return `415 attachment_type`; invalid shape, filename, base64, magic bytes, count or
decoded total returns `422 attachment_invalid`. Oversized bodies return `413` with
`message: "payload too large"`.

SES uses `Content.Simple.Attachments`; SMTP receives decoded buffers. Files and their
names are excluded from archives and replays. Only `{count,totalBytes,types}` is stored
in `attachments_meta`. Request MACs include each file's SHA-256, name and type; changing
a file with the same idempotency key returns `409 idempotency_conflict` at levels
`meta`, `masked` and `full`. Level `none` deduplicates by key alone.
