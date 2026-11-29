import { freezePlans } from "./templates/config.ts";
import { prepareRecord } from "./core/logging/writer.ts";
import { selectKind } from "./templates/prepare.ts";
import { resolvePresentation } from "./templates/locale.ts";
import { Recipe } from "./templates/recipe.ts";
import { expandText } from "./templates/blocks.ts";
import { Output } from "./templates/output.ts";
import { prepareEmail } from "./templates/prepare.ts";
import { normalizeLocale } from "./templates/locale.ts";
import { validateAttachments } from "./attachments";
import { boundedText } from "./core/http";
import type {
  Attachment,
  Brand,
  Env,
  JsonLdBlock,
  SendDeps,
  SendResult,
  TemplateData,
  TemplateDef,
} from "./types";
import { deliver, deliveryResponse } from "./core/logging/delivery";
import type { DeliveryContext, PreparedDelivery } from "./core/logging/delivery";
import { config, compiledTemplates, findBrandByOrigin, getBrand } from "./core/config";
import { authenticate, licenseRequired, permits } from "./clients.ts";
import { corsHeaders, isOriginAllowed } from "./cors";
import { consumeAltcha, verifyNonce } from "./altcha";
import { checkRateLimit } from "./ratelimit";
import { getTemplate } from "./templates/index";
import { META_KEYS } from "./templates/types/contact";
import { buildBlocks } from "./markup";
import { normalizeRows } from "./templates/rows.ts";
import { contentPlaceholder, requestContent, type RequestContent } from "./templates/custom.ts";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_FIELDS = 40;
const MAX_VALUE_CODE_UNITS = 5000;
const MAX_TRUSTED_RECIPIENTS = 5;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEFAULT_TEMPLATE = "contact";

/** Control keys that are NEVER rendered as content. */
const RESERVED_KEYS = new Set([
  "brand",
  "access_key",
  "cf-turnstile-response",
  "altcha",
  "botcheck",
  "subject",
  "to",
  "replyTo",
  "template",
  "autoreply",
  "markup",
  "_meta",
  "ref",
  "resendOf",
  "attachments",
]);
/** `content` is a control key only as an object ({markdown} or {html, text}); other values stay content fields. */
const isContent = (value: unknown) => !!value && typeof value === "object" && !Array.isArray(value);

const DEFAULT_AUTOREPLY_TEMPLATE = "received";
const TRUTHY = new Set(["1", "true", "yes", "on"]);
const FALSY = new Set(["0", "false", "no", "off", ""]);

/**
 * Parse the per-request `autoreply` override. Returns undefined when absent or
 * unrecognized (so the brand default applies).
 */
function parseAutoReplyOverride(raw: unknown): boolean | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "boolean") return raw;
  const v = String(raw).trim().toLowerCase();
  if (TRUTHY.has(v)) return true;
  if (FALSY.has(v)) return false;
  return undefined;
}

interface JsonResponseInit {
  status?: number;
  cors?: string | null;
}

function json(
  body: Record<string, unknown>,
  init: JsonResponseInit = {},
): Response {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
  };
  if (init.cors) Object.assign(headers, corsHeaders(init.cors));
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers,
  });
}

function capValue(value: string): string {
  let end = Math.min(value.length, MAX_VALUE_CODE_UNITS);
  if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1]) && /[\uDC00-\uDFFF]/.test(value[end])) end--;
  return value.slice(0, end);
}

/**
 * Coerce a raw JSON value to a capped string. Arrays of strings are joined with
 * blank lines (so e.g. `notice.paragraphs: [...]` survives as text blocks);
 * objects/null/other-arrays become "".
 */
function coerceValue(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return capValue(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
    return capValue(v.join("\n\n"));
  }
  return "";
}

/** Build the flat content map (non-reserved keys, coerced + capped). */
function extractData(body: Record<string, unknown>, publicNonce: boolean, languages = false, rows: string[] = []): TemplateData {
  const data: TemplateData = Object.create(null);
  let count = 0;
  for (const [key, raw] of Object.entries(body)) {
    if (languages && key === "locale" || RESERVED_KEYS.has(key) || key === "content" && isContent(raw) || (publicNonce && (key === "nonce" || key === "product"))) continue;
    if (count >= MAX_FIELDS) break;
    data[key] = rows.includes(key) ? normalizeRows(raw) ?? "" : coerceValue(raw);
    count++;
  }
  return data;
}

/** Validate + normalize a trusted-mode `to` override. Returns null if invalid. */
function normalizeTrustedRecipients(raw: unknown): string[] | null {
  const list = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") return null;
    const email = item.trim();
    if (!EMAIL_RE.test(email)) return null;
    out.push(email);
    if (out.length > MAX_TRUSTED_RECIPIENTS) return null;
  }
  return out.length > 0 ? out : null;
}

/**
 * Handle POST /v1/send. Two modes:
 *  - Trusted: an authenticated client skips Turnstile/origin,
 *    may pick a `template`, set `subject`/`replyTo`, and a validated `to`.
 *  - Public: enforces origin allowlist, honeypot, Turnstile, and rate limit, and
 *    is always pinned to the `contact` template.
 *
 * In BOTH modes the recipient defaults to the brand's fixed `to`; a public
 * request can NEVER redirect mail (anti-relay).
 */
export async function handleSend(
  req: Request,
  env: Env,
  deps: SendDeps,
): Promise<Response> {
  const origin = req.headers.get("origin") || "";
  const ip = req.headers.get("cf-connecting-ip");
  const queryBrandId = new URL(req.url).searchParams.get("brand") || "";
  const earlyCors = (bodyBrandId = "") =>
    [getBrand(queryBrandId), getBrand(bodyBrandId), findBrandByOrigin(origin)]
      .some(candidate => candidate && isOriginAllowed(candidate, origin)) ? origin : null;

  const authenticated = await authenticate(req, env, config, deps.keys, deps.waitUntil);
  if (authenticated && "denied" in authenticated) return licenseRequired();
  const client = authenticated;
  const trusted = !!client;
  let rawText: string;
  try {
    rawText = await boundedText(req, client?.attachments && client.scopes.includes("send") ? 10 * 1024 * 1024 : MAX_BODY_BYTES);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return json({ success: false, message: "payload too large" }, { status: 413, cors: earlyCors() });
  }

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawText || "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ success: false, message: "invalid JSON" }, { status: 400, cors: earlyCors() });
  }

  const bodyBrandId = typeof body.brand === "string" ? body.brand : "";
  if (bodyBrandId && queryBrandId && bodyBrandId !== queryBrandId) {
    return json({ success: false, message: "brand mismatch" }, { status: 400, cors: earlyCors(bodyBrandId) });
  }
  const brandId = bodyBrandId || queryBrandId;
  const brand = getBrand(brandId);
  if (!brand) {
    return json({ success: false, message: "unknown brand" }, { status: 400, cors: earlyCors(bodyBrandId) });
  }

  const originAllowed = isOriginAllowed(brand, origin);
  const corsOrigin = originAllowed ? origin : null;
  let nonceProduct: string | undefined;

  if (!trusted) {
    // 1) Origin allowlist.
    if (!originAllowed) {
      return json({ success: false, message: brand.requireNonce ? "verification failed" : "origin not allowed" }, { status: 403 });
    }
    // 2) Honeypot: a filled `botcheck` -> pretend success, send nothing.
    const honeypot = coerceValue(body.botcheck);
    if (honeypot.trim() !== "") {
      return json({ success: true }, { cors: corsOrigin });
    }
    if (brand.requireNonce) {
      if (!deps.store) return json({ success: false, message: "verification failed" }, { status: 503, cors: corsOrigin });
      const nonce = await verifyNonce(env.ALTCHA_HMAC_KEY, body.nonce, brand, body.product, deps.now());
      if (!nonce) return json({ success: false, message: "verification failed" }, { status: 403, cors: corsOrigin });
      try {
        if (!await deps.store.consume(`nonce:${nonce.random}`, nonce.exp * 1000) || nonce.exp * 1000 <= deps.now().getTime()) {
          return json({ success: false, message: "verification failed" }, { status: 403, cors: corsOrigin });
        }
      } catch { return json({ success: false, message: "verification failed" }, { status: 503, cors: corsOrigin }); }
      nonceProduct = nonce.product;
    }
    // 3) Captcha (Altcha or Turnstile depending on brand config).
    const captcha = brand.captcha ?? 'turnstile';
    const altchaPayload = coerceValue(body.altcha);
    const captchaOk =
      captcha === 'altcha'
        ? await deps.verifyAltcha(env.ALTCHA_HMAC_KEY, altchaPayload, deps.now())
          && await consumeAltcha(deps.store, altchaPayload, deps.now)
        : await deps.verifyTurnstile(env.TURNSTILE_SECRET, coerceValue(body["cf-turnstile-response"]), ip, brand);
    if (!captchaOk) {
      return json(
        { success: false, message: "verification failed" },
        { status: 403, cors: corsOrigin },
      );
    }
    // 4) Rate limit.
    const allowed = await checkRateLimit(deps.store, brand.id, ip || "", deps.now());
    if (!allowed) {
      return json(
        { success: false, message: "rate limit exceeded" },
        { status: 429, cors: corsOrigin },
      );
    }
  }

  // Template selection. Public is always pinned to `contact` (ignore body.template
  // for safety); trusted may pick any registered template.
  const templateId = trusted
    ? typeof body.template === "string" && body.template.trim() !== ""
      ? body.template.trim()
      : DEFAULT_TEMPLATE
    : DEFAULT_TEMPLATE;
  if (client && (!permits(client, "send", brandId, templateId) || (body.to !== undefined && !client.recipientOverride) || (Object.hasOwn(body, "attachments") && !client.attachments) || (isContent(body.content) && !client.rawContent))) {
    return json({ success: false, message: "forbidden", code: "scope" }, { status: 403, cors: corsOrigin });
  }
  const plans = deps.templates ?? compiledTemplates;
  const template = getTemplate(templateId, plans, brand.id);
  if (!template) {
    return json(
      { success: false, message: "unknown template" },
      { status: 400, cors: corsOrigin },
    );
  }

  const idempotencyKey = trusted ? req.headers.get("Idempotency-Key") ?? undefined : undefined;
  if (trusted) {
    const code = Object.hasOwn(body, "resendOf") && (!deps.resendSource || isContent(body.content)) ? "not_supported"
      : Object.hasOwn(body, "ref") && (typeof body.ref !== "string" || body.ref.length < 1 || body.ref.length > 128) ? "invalid_ref"
      : idempotencyKey !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey) ? "invalid_idempotency_key" : undefined;
    if (code) return json({ success: false, message: code.replaceAll("_", " "), code }, { status: 400, cors: corsOrigin });
  }

  let content: RequestContent | undefined;
  if (trusted && isContent(body.content)) {
    const result = requestContent(body.content);
    if ("code" in result) return json({ success: false, message: result.code.replaceAll("_", " "), code: result.code }, { status: result.status, cors: corsOrigin });
    content = result;
  }

  let attachments: Attachment[] | undefined;
  if (trusted && Object.hasOwn(body, "attachments")) {
    const result = validateAttachments(body.attachments);
    if (!("files" in result)) return json({ success: false, message: result.message, code: result.code }, { status: result.status, cors: corsOrigin });
    attachments = result.files;
  }

  const rows = template.rowFields ?? [];
  if (rows.some(key => Object.hasOwn(body, key) && normalizeRows(body[key]) === null))
    return json({ success: false, message: "invalid rows", code: "invalid_rows" }, { status: 400, cors: corsOrigin });
  // Content fields (reserved keys stripped).
  const data = extractData(body, !trusted && !!brand.requireNonce, !!brand.mailTemplates?.languages, rows);
  if (nonceProduct !== undefined) data.type = nonceProduct;
  // For the contact template, attach request-time meta (footer small print).
  if (template.id === "contact") {
    data[META_KEYS.receivedAt] = deps.now().toISOString();
    data[META_KEYS.origin] = origin;
    data[META_KEYS.ip] = ip || "";
  }

  // Recipient: trusted may override (validated); otherwise ALWAYS brand.to.
  let recipients = brand.to;
  if (trusted && body.to !== undefined) {
    const normalized = normalizeTrustedRecipients(body.to);
    if (!normalized) {
      return json(
        { success: false, message: "invalid recipient" },
        { status: 400, cors: corsOrigin },
      );
    }
    recipients = normalized;
  }

  // Reply-To: contact -> submitter email; other templates -> brand inbox.
  // Trusted requests may override with a validated `replyTo`.
  const replyTo = resolveReplyTo(brand, template.id, data, trusted, body.replyTo);

  // Subject: trusted `subject` override wins, else the template decides.
  if (trusted && typeof body.subject === 'string' && /[\u0000-\u001f\u007f-\u009f]/.test(body.subject))
    return json({ success: false, message: 'invalid subject', code: 'invalid_subject' }, { status: 400, cors: corsOrigin });
  const subjectOverride =
    trusted && typeof body.subject === "string" && body.subject.trim() !== ""
      ? body.subject.trim()
      : undefined;

  // Markup (schema.org JSON-LD). Trusted only. When the `markup` key is present
  // the caller controls markup wholesale — an empty array suppresses the
  // template's own markup; when absent, the template may supply its own.
  const explicitJsonLd =
    trusted && Object.prototype.hasOwnProperty.call(body, "markup")
      ? buildBlocks(body.markup)
      : undefined;

  if (trusted && Object.hasOwn(body, "resendOf")) {
    if (typeof body.resendOf !== "string" || !idempotencyKey)
      return json({ success: false, message: "resend mismatch", code: "resend_mismatch" }, { status: 409, cors: corsOrigin });
    const result = await deps.resendSource!(env, client!.id, body.resendOf, idempotencyKey, {
      to: recipients, template: template.id, data, ...(replyTo ? { replyTo } : {}),
      ...(brand.mailTemplates?.languages && normalizeLocale(body.locale) ? { locale: normalizeLocale(body.locale)! } : {}),
      ...(subjectOverride ? { subjectOverride } : {}), ...(explicitJsonLd ? { markup: explicitJsonLd } : {}),
    }, body.ref as string | undefined, attachments, brand.id);
    return json(deliveryResponse(result, true), { status: result.status, cors: corsOrigin });
  }

  const result = await renderAndSend(deps, env, brand, template, data, {
    to: recipients,
    replyTo,
    subject: subjectOverride,
    locale: body.locale,
    legacyData: () => extractData(body, false, false, rows),
    explicitJsonLd,
    clientId: client?.id ?? "public",
    ref: trusted ? body.ref as string | undefined : undefined,
    idempotencyKey,
    attachments,
    content,
    submitted: !trusted && template.id === 'contact',
  });

  if (!result.ok) {
    return json(
      deliveryResponse(result, trusted),
      { status: result.status, cors: corsOrigin },
    );
  }

  if (!trusted && template.id === 'contact' && result.correlationId) deps.emitEvent?.({
    type: 'form.submitted', at: deps.now().getTime(), brand: brand.id, template: template.id, status: 'sent',
    messageId: result.correlationId, durable: result.durable,
  }, deps.waitUntil);

  // Best-effort auto-reply to the submitter (public contact form only), dispatched
  // off the request path so it never delays or fails the user's response.
  maybeSendAutoReply({ trusted, brand, templateId: template.id, data, body, env, deps, nonceProduct });

  return json(deliveryResponse(result, trusted), { cors: corsOrigin });
}

interface AutoReplyContext {
  trusted: boolean;
  brand: Brand;
  templateId: string;
  data: TemplateData;
  body: Record<string, unknown>;
  env: Env;
  deps: SendDeps;
  /** Product from a verified form nonce (always one of `brand.products`). */
  nonceProduct?: string;
}

/**
 * Send a confirmation back to the submitter, if enabled. Fires only for the
 * public `contact` flow with a valid submitter email. Non-blocking and
 * best-effort: dispatched via `deps.waitUntil` when available, otherwise
 * detached; errors are swallowed (the main submission already succeeded).
 */
function maybeSendAutoReply(ctx: AutoReplyContext): void {
  const { trusted, brand, templateId, data, body, env, deps, nonceProduct } = ctx;

  // Public contact form only — trusted/transactional sends never auto-reply.
  if (trusted || templateId !== "contact") return;

  // The brand enables confirmations; a request can only turn them off.
  if (!brand.autoReply || parseAutoReplyOverride(body.autoreply) === false) return;

  // Only reply to a syntactically valid submitter address.
  const to = (data.email || "").trim();
  if (!EMAIL_RE.test(to)) return;

  const template = getTemplate(brand.autoReplyTemplate ?? DEFAULT_AUTOREPLY_TEMPLATE, deps.templates ?? compiledTemplates, brand.id);
  if (!template) return;

  // Content comes from configuration only; the summary is a configured product name.
  const replyData: TemplateData = { name: "", summary: nonceProduct ?? "" };

  // Start the task on a later tick so it never runs in the synchronous request
  // path; this keeps the user response immediate and the send observable only
  // through whatever drains the dispatched promise.
  const task = (async () => {
    await Promise.resolve();
    await renderAndSend(deps, env, brand, template, replyData, {
      to: [to], replyTo: brand.to[0], clientId: "public", locale: body.locale, confirmation: true,
    });
  })();

  if (deps.waitUntil) {
    deps.waitUntil(task.catch(() => {}));
  } else {
    void task.catch(() => {});
  }
}

/** Decide the Reply-To address for an outgoing email. */
function resolveReplyTo(
  brand: Brand,
  templateId: string,
  data: TemplateData,
  trusted: boolean,
  override: unknown,
): string | undefined {
  if (trusted && typeof override === "string") {
    const candidate = override.trim();
    if (EMAIL_RE.test(candidate)) return candidate;
  }
  if (templateId === "contact") {
    const email = (data.email || "").trim();
    return EMAIL_RE.test(email) ? email : undefined;
  }
  return brand.to[0];
}

export interface RenderAndSendParams extends DeliveryContext {
  prepared?: PreparedDelivery;
  locale?: unknown;
  confirmation?: boolean;
  attachments?: Attachment[];
  to: string[];
  replyTo?: string;
  /** Overrides the template's own subject when set. */
  subject?: string;
  /**
   * Caller-supplied JSON-LD markup. `undefined` means "use the template's own
   * markup"; any array (including empty) overrides it wholesale.
   */
  explicitJsonLd?: JsonLdBlock[];
  /** False hides the "Sent by Mailstack" footer; see `poweredBy`. */
  poweredBy?: boolean;
}

/** The footer stays unless the brand turned it off and Pro confirms its license (cached state; no lookup without the option). */
export async function poweredBy(deps: SendDeps, brand: Brand): Promise<boolean> {
  return !(deps.templates ?? compiledTemplates).hideFooter?.includes(brand.id) || !await deps.keys?.licensed?.(deps.waitUntil).catch(() => false);
}

/**
 * Render a template through the shared layout and send it via SES. Shared by the
 * trusted `/v1/send` path and configured webhooks so both produce identical,
 * brand-themed mail. Awaited (not background) so callers can surface failures.
 */
export async function renderAndSend(
  deps: SendDeps,
  env: Env,
  brand: Brand,
  template: TemplateDef,
  data: TemplateData,
  params: RenderAndSendParams,
): Promise<SendResult> {
  const plans = deps.templates ?? compiledTemplates;
  const localeInput = brand.mailTemplates?.languages ? normalizeLocale(params.locale) : null;
  if (!params.prepared) params = { ...params, poweredBy: await poweredBy(deps, brand) };
  return deliver(deps, env, brand, template, data, { from: brand.from, attachments: params.attachments, to: params.to, replyTo: params.replyTo }, {
    ...params, localeInput, explicitSubject: params.subject,
    legacySubject: legacyData => {
      if (params.subject) return params.subject;
      const { definition } = resolvePresentation(plans, brand, template.id, selectKind(brand, template.id, legacyData), null);
      if (definition.subject === undefined) return template.subject(brand, legacyData, new Recipe(definition, brand, legacyData, plans));
      const content = expandText(definition.subject, brand, legacyData, plans); new Output(512 * 1024, false).raw(content); return content.join('');
    },
  }, policy => params.prepared ?? prepareSend(deps, brand, template, data, params, policy));
}

export function prepareSend(deps: SendDeps, brand: Brand, template: TemplateDef, data: TemplateData, params: RenderAndSendParams, policy: import("./core/config/schema.ts").Policy): PreparedDelivery {
  const plans = deps.templates ?? compiledTemplates;
  const prepared = prepareEmail(brand, template, data, { ...params, content: params.content?.body, plans });
  const delivery: PreparedDelivery = {
    params: { from: brand.from, attachments: params.attachments, to: params.to, replyTo: params.replyTo, subject: prepared.subject, html: prepared.html, text: prepared.text },
    template: prepared.template, data: prepared.data,
    record: { budget: prepared.budget,
      renderMetadata: { ...(prepared.formKind ? { formKind: prepared.formKind } : {}), ...(prepared.locale ? { locale: prepared.locale } : {}) },
      render: projected => prepareEmail(brand, template, projected, { ...params, plans, selected: prepared, projection: true, explicitJsonLd: [], budget: prepared.budget,
        content: params.content && (policy.level === "full" ? params.content.body : contentPlaceholder()) }),
    },
  };
  delivery.prepared = prepareRecord({ ...delivery.record, clientId: params.clientId ?? 'public', brand, template: delivery.template, data: delivery.data,
    recipients: params.to.map(address => ({ role: 'to', address })), subject: prepared.subject, explicitSubject: params.subject,
    localeInput: prepared.localeInput, replyTo: params.replyTo, markup: params.explicitJsonLd, content: params.content?.raw }, policy, (deps.logging ?? config.logging).patterns);
  delivery.params.to = freezePlans([...delivery.params.to]);
  Object.freeze(delivery.params); freezePlans(delivery.prepared);
  return Object.freeze(delivery);
}
