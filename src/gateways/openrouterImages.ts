/**
 * OpenRouter Image API: the PURE, unit-testable half of the gateway:
 *
 *  1. per-model capability records (`GET /api/v1/images/models/{id}/endpoints`
 *     → `supported_parameters`), which say what a model actually accepts
 *     (resolution tier, quality levels, background modes, n, references …);
 *  2. the request-body builder, which maps `ImageGenParams` onto the `/images`
 *     body USING those capabilities, dropping a `resolution` the model has no
 *     parameter for, refusing a `background:"transparent"` the model can't do
 *     BEFORE anything is billed, and explaining each such decision;
 *  3. the error explainer, which turns OpenRouter's HTTP status + JSON error body
 *     (incl. `metadata.error_type`, moderation metadata, capability-filter
 *     rejections and raw Zod validation dumps) into one actionable message plus
 *     "possible cause" hints.
 *
 * Contract details + live-verified quirks: docs/API-NOTES.md (OpenRouter section).
 */
import type { ImageGenParams, ReferenceSemantics } from './types.js';
import { imagePriceLabel, type PriceRow } from './openrouterPricing.js';
import { mergeProviderOptions } from './providerOptions.js';
import { GatewayHttpError } from '../util/http.js';
import { parseBackgroundSpec } from '../media/palette.js';
import { referenceToUrl } from '../util/inputs.js';
import { nearestAspectRatio, pickGenerationResolution } from '../util/aspect.js';

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

/** One `supported_parameters` descriptor (see the Image API docs). */
export type ImageParamDescriptor =
  | { type: 'enum'; values: string[] }
  | { type: 'range'; min: number; max: number }
  | { type: 'boolean' };

export interface OpenRouterImageCapabilities {
  model: string;
  /** Union of `supported_parameters` across the model's endpoints. An ABSENT key = unsupported. */
  params: Record<string, ImageParamDescriptor>;
  /** Provider display names serving the model (e.g. "OpenAI"). */
  providers: string[];
  /** Provider-specific keys accepted under `provider.options[slug]`. */
  passthrough: string[];
  supportsStreaming: boolean;
  /** List prices across the endpoints. */
  pricing: PriceRow[];
  /** `edit` (the reference is edited/conditioned on) or `reference` (it only sets the style). */
  inputImageRole?: string;
  fetchedAt: number;
}

interface EndpointRecord {
  provider_name?: string;
  provider_slug?: string;
  supported_parameters?: Record<string, unknown>;
  allowed_passthrough_parameters?: string[];
  supports_streaming?: boolean;
  pricing?: PriceRow[];
  input_image_role?: string;
}

function parseDescriptor(raw: unknown): ImageParamDescriptor | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  if (d['type'] === 'enum' && Array.isArray(d['values'])) {
    return { type: 'enum', values: (d['values'] as unknown[]).map(String) };
  }
  if (d['type'] === 'range' && typeof d['min'] === 'number' && typeof d['max'] === 'number') {
    return { type: 'range', min: d['min'], max: d['max'] };
  }
  if (d['type'] === 'boolean') return { type: 'boolean' };
  return null;
}

/** Merge two descriptors for the same key across endpoints (union of enums / widest range). */
function mergeDescriptor(a: ImageParamDescriptor, b: ImageParamDescriptor): ImageParamDescriptor {
  if (a.type === 'enum' && b.type === 'enum') return { type: 'enum', values: [...new Set([...a.values, ...b.values])] };
  if (a.type === 'range' && b.type === 'range') return { type: 'range', min: Math.min(a.min, b.min), max: Math.max(a.max, b.max) };
  return a;
}

/** Fold one endpoint's `supported_parameters` into the running per-key union. */
function mergeEndpointParams(params: Record<string, ImageParamDescriptor>, ep: EndpointRecord): void {
  for (const [key, raw] of Object.entries(ep.supported_parameters ?? {})) {
    const d = parseDescriptor(raw);
    if (!d) continue;
    const prev = params[key];
    params[key] = prev ? mergeDescriptor(prev, d) : d;
  }
}

/**
 * Parse the `/images/models/{id}/endpoints` response. Returns null when the
 * model has no endpoint records (unknown model, or the API shape changed) so the
 * caller can fall back to its static defaults instead of treating "nothing" as
 * "supports nothing".
 */
export function parseImageModelEndpoints(model: string, json: unknown, now = Date.now()): OpenRouterImageCapabilities | null {
  const root = (json ?? {}) as { id?: string; endpoints?: EndpointRecord[]; data?: { endpoints?: EndpointRecord[] } };
  const endpoints = root.endpoints ?? root.data?.endpoints ?? [];
  if (!Array.isArray(endpoints) || endpoints.length === 0) return null;
  const params: Record<string, ImageParamDescriptor> = {};
  for (const ep of endpoints) mergeEndpointParams(params, ep);
  const providers = endpoints.map((ep) => ep.provider_name).filter((n): n is string => !!n);
  const passthrough = endpoints.flatMap((ep) => ep.allowed_passthrough_parameters ?? []);
  const inputImageRole = endpoints.map((ep) => ep.input_image_role).find(Boolean);
  return {
    model: root.id ?? model,
    params,
    providers: [...new Set(providers)],
    passthrough: [...new Set(passthrough)],
    supportsStreaming: endpoints.some((ep) => ep.supports_streaming),
    pricing: endpoints.flatMap((ep) => ep.pricing ?? []),
    ...(inputImageRole ? { inputImageRole } : {}),
    fetchedAt: now,
  };
}

/** Enum values a parameter accepts, or null when it is not an enum / unsupported. */
export function enumValues(caps: OpenRouterImageCapabilities | null | undefined, key: string): string[] | null {
  const d = caps?.params[key];
  return d && d.type === 'enum' ? d.values : null;
}

/** Whether a parameter is supported at all (unknown caps → optimistic `true`). */
export function supportsParam(caps: OpenRouterImageCapabilities | null | undefined, key: string): boolean {
  return caps ? key in caps.params : true;
}

/**
 * Can the output size or shape be influenced at all? A model with no `aspect_ratio`,
 * `resolution` or `size` (HY-World panorama) 400s on each of them. A missing `size` alone says
 * nothing: gpt-image honours it without advertising it.
 */
export function hasSizeControl(caps: OpenRouterImageCapabilities | null | undefined): boolean {
  return ['aspect_ratio', 'resolution', 'size'].some((key) => supportsParam(caps, key));
}

/** How many `input_references` the model takes; null when it takes none, undefined when unknown. */
function referenceRange(caps: OpenRouterImageCapabilities | null | undefined): { min: number; max: number } | null | undefined {
  if (!caps) return undefined;
  const d = caps.params['input_references'];
  return d && d.type === 'range' && d.max > 0 ? { min: d.min, max: d.max } : null;
}

/** "required, 1–8 per call" / "up to 10 per call". */
const referenceCountText = ({ min, max }: { min: number; max: number }): string =>
  min > 0 ? `required on every call, ${min}–${max} images` : `up to ${max} per call`;

/** What a model's reference images do, from its record; null when it has no image input at all. */
export function referenceSemanticsFor(caps: OpenRouterImageCapabilities | null | undefined): ReferenceSemantics | null {
  const limits = referenceRange(caps);
  if (limits === null) return null;
  const counted = limits ? { min: limits.min, max: limits.max } : {};
  const count = limits ? referenceCountText(limits) : 'up to 16 per call';
  if (caps?.inputImageRole === 'reference') {
    return {
      native: 'style',
      supported: ['style'],
      field: 'input_references',
      note: `Style references (${count}): the look of the reference is adopted, not its object design.`,
      ...counted,
    };
  }
  return {
    native: 'subject',
    supported: ['subject', 'style'],
    steered: ['style'],
    field: 'input_references',
    note: `Image-to-image conditioning on the reference subject/geometry (${count}). Style-only use is steered through the prompt, not a separate field.`,
    ...counted,
  };
}

// ---------------------------------------------------------------------------
// Request body
// ---------------------------------------------------------------------------

export interface BuiltImageRequest {
  body: Record<string, unknown>;
  /** Human-readable notes on what was dropped/adjusted and why (surfaced in the tool result). */
  warnings: string[];
  /** True when an exact `size` (pixels) was sent; the caller may retry without it. */
  exactSize: boolean;
}

export interface BuildOptions {
  /** Do not send an exact `size` even if width/height were given (used for the retry after a size rejection). */
  noExactSize?: boolean;
}

/** Models known (from the live capability API) to accept `background:"transparent"`. */
const TRANSPARENT_CAPABLE_HINT = 'openai/gpt-image-1, openai/gpt-image-1-mini';

/** What each per-parameter mapper reads/writes while a body is being assembled. */
interface BodyCtx {
  model: string;
  caps: OpenRouterImageCapabilities | null;
  body: Record<string, unknown>;
  warnings: string[];
}

/** " Accepted: a, b." suffix naming the model's advertised enum values for `key` (empty when none). */
function acceptedSuffix(ctx: BodyCtx, key: string): string {
  const v = enumValues(ctx.caps, key);
  return v ? ` Accepted: ${v.join(', ')}.` : '';
}

/** How messages name each shape field, and what a model without it does instead. */
const SHAPE_FIELDS = {
  aspect_ratio: { name: 'Aspect ratio', parameter: 'aspect-ratio parameter', instead: 'the model chose the shape' },
  resolution: { name: 'Resolution tier', parameter: 'resolution-tier parameter', instead: 'the model rendered at its native full size (kept as-is, never downscaled)' },
};

/** One shape value on its way into the body. */
interface ShapeValue {
  key: keyof typeof SHAPE_FIELDS;
  value: string;
  fromConfig: boolean | undefined;
}

/**
 * Send a shape value the model takes. One it does not: a configured default is dropped with a
 * note (a stale config must not block every call), a caller's own is refused before billing.
 */
function mapShapeValue(ctx: BodyCtx, shape: ShapeValue): void {
  const { key, value } = shape;
  const listed = enumValues(ctx.caps, key);
  if (supportsParam(ctx.caps, key) && (!listed || listed.includes(value))) {
    ctx.body[key] = value;
    return;
  }
  rejectShapeValue(ctx, shape);
}

function rejectShapeValue(ctx: BodyCtx, { key, value, fromConfig }: ShapeValue): void {
  const field = SHAPE_FIELDS[key];
  const listed = supportsParam(ctx.caps, key);
  if (!fromConfig) {
    const why = listed ? `${ctx.model}.${acceptedSuffix(ctx, key)}` : `${ctx.model}: it has no ${field.parameter}.`;
    throw new Error(`${field.name} "${value}" is not supported by ${why} Nothing was generated.`);
  }
  const why = listed
    ? `${ctx.model} does not list it.${acceptedSuffix(ctx, key)}`
    : `${ctx.model} has no ${field.parameter}, so ${field.instead}.`;
  ctx.warnings.push(`The configured default ${field.name.toLowerCase()} "${value}" was not sent: ${why}`);
}

interface PixelSize {
  width: number;
  height: number;
}

const requestedPixels = ({ width, height }: ImageGenParams): PixelSize | null =>
  width != null && height != null ? { width, height } : null;

/** Generic ratios to choose from when the model's own `aspect_ratio` enum is unknown. */
const GENERIC_ASPECT_RATIOS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];

/** A size this little over a tier takes that tier rather than the next, dearer one. */
const TIER_OVERSHOOT = 0.05;

/** The caller's own tier if they gave one, else the smallest covering the area; never the configured default. */
function tierFor(ctx: BodyCtx, params: ImageGenParams, { width, height }: PixelSize): string | null | undefined {
  if (!supportsParam(ctx.caps, 'resolution')) return null;
  if (params.resolution && !params.fromConfig?.resolution) return params.resolution;
  const tiers = enumValues(ctx.caps, 'resolution');
  return tiers ? pickGenerationResolution(tiers, Math.sqrt(width * height) * (1 - TIER_OVERSHOOT)) : null;
}

/**
 * The closest thing the model offers to a pixel size it will not take: the supported ratio
 * nearest to width/height and the tier from {@link tierFor}, NOT the configured defaults
 * (a rejected 1280×720 used to render, and bill, at the default 4K). With no record there is no
 * tier list to choose from, so none is sent.
 */
function nearestShape(ctx: BodyCtx, params: ImageGenParams, pixels: PixelSize): Pick<ImageGenParams, 'aspectRatio' | 'resolution'> {
  const { width, height } = pixels;
  const aspectRatio = supportsParam(ctx.caps, 'aspect_ratio')
    ? (nearestAspectRatio(width / height, enumValues(ctx.caps, 'aspect_ratio') ?? GENERIC_ASPECT_RATIOS) ?? params.aspectRatio)
    : null;
  const resolution = tierFor(ctx, params, pixels);
  noteNearestShape(ctx, params, pixels, { aspectRatio, resolution });
  return { aspectRatio, resolution };
}

/** Say what stands in for the refused size, with its list price where one is published. */
function noteNearestShape(ctx: BodyCtx, params: ImageGenParams, { width, height }: PixelSize, shape: Pick<ImageGenParams, 'aspectRatio' | 'resolution'>): void {
  const { aspectRatio, resolution } = shape;
  const chosen = [aspectRatio ? `aspect ratio ${aspectRatio}` : null, resolution ? `resolution ${resolution}` : null].filter(Boolean);
  if (chosen.length === 0) return;
  const price = imagePriceLabel(ctx.caps?.pricing ?? [], { resolution, quality: params.quality ?? params.defaultQuality });
  ctx.warnings.push(`Rendered with ${chosen.join(' and ')}, the closest the model offers to the requested ${width}x${height}${price ? ` (list price ${price})` : ''}.`);
}

/** Send `size`. It replaces aspect_ratio/resolution: sending them together is a 400. */
function mapExactSize(ctx: BodyCtx, params: ImageGenParams, { width, height }: PixelSize): void {
  ctx.body['size'] = `${width}x${height}`;
  if (params.resolution) ctx.warnings.push(`Resolution tier "${params.resolution}" was not sent: the exact size ${width}x${height} takes precedence.`);
}

/**
 * Size: exact pixels (`size`, authoritative) OR aspect_ratio + resolution tier. Some providers
 * refuse `size` (FLUX 3.1 takes tiers only; gpt-image has a minimum pixel budget): the gateway
 * then rebuilds with `sizeRejected`. Returns whether an exact size was sent.
 */
function mapSize(ctx: BodyCtx, params: ImageGenParams, sizeRejected: boolean): boolean {
  const pixels = requestedPixels(params);
  if (pixels && !hasSizeControl(ctx.caps)) {
    throw new Error(`${ctx.model} cannot render to a requested size (it has no size or shape parameter), so ${pixels.width}x${pixels.height} cannot be honoured. Nothing was generated.`);
  }
  if (pixels && !sizeRejected) {
    mapExactSize(ctx, params, pixels);
    return true;
  }
  mapShape(ctx, params, pixels);
  return false;
}

/** aspect_ratio + resolution: the ones asked for, or the nearest to a rejected pixel size. */
function mapShape(ctx: BodyCtx, params: ImageGenParams, rejected: PixelSize | null): void {
  const shape = rejected ? nearestShape(ctx, params, rejected) : params;
  // A shape standing in for a rejected size is picked from the model's own lists.
  const fromConfig = rejected ? {} : (params.fromConfig ?? {});
  if (shape.aspectRatio) mapShapeValue(ctx, { key: 'aspect_ratio', value: shape.aspectRatio, fromConfig: fromConfig.aspectRatio });
  if (shape.resolution) mapShapeValue(ctx, { key: 'resolution', value: shape.resolution, fromConfig: fromConfig.resolution });
}

function mapCount(ctx: BodyCtx, n: number): void {
  const d = ctx.caps?.params['n'];
  if (ctx.caps && !d) throw new Error(`${ctx.model} does not accept \`n\` (multiple images per call). Nothing was generated.`);
  if (d && d.type === 'range' && (n < d.min || n > d.max)) {
    throw new Error(`\`n\` must be between ${d.min} and ${d.max} for ${ctx.model} (got ${n}). Nothing was generated.`);
  }
  ctx.body['n'] = n;
}

function mapQuality(ctx: BodyCtx, quality: string): void {
  if (!supportsParam(ctx.caps, 'quality')) {
    throw new Error(`${ctx.model} has no \`quality\` parameter (it was "${quality}"). Nothing was generated.`);
  }
  const levels = enumValues(ctx.caps, 'quality');
  if (levels && !levels.includes(quality)) {
    throw new Error(`Quality "${quality}" is not supported by ${ctx.model}.${acceptedSuffix(ctx, 'quality')} Nothing was generated.`);
  }
  ctx.body['quality'] = quality;
}

/** The configured default: sent where the model takes it (or nothing is known), else dropped with a note. */
function mapDefaultQuality(ctx: BodyCtx, quality: string): void {
  if (ctx.caps && !enumValues(ctx.caps, 'quality')?.includes(quality)) {
    ctx.warnings.push(`The configured default quality "${quality}" was not sent: ${ctx.model} does not take it.`);
    return;
  }
  ctx.body['quality'] = quality;
}

const PROTECTED_FIELDS = ['model', 'prompt', 'n', 'stream', 'input_references'];

/** The caller's `quality` wins over the configured default. */
function mapQualityChoice(ctx: BodyCtx, { quality, defaultQuality }: ImageGenParams): void {
  if (quality) mapQuality(ctx, quality);
  else if (defaultQuality) mapDefaultQuality(ctx, defaultQuality);
}

/** `transparent` was asked of a model that cannot do it natively; fail before billing. */
function transparentRefusal(ctx: BodyCtx, modes: string[] | null): Error {
  if (!modes) {
    return new Error(
      `${ctx.model} has no \`background\` parameter, so a transparent background cannot be requested natively. ` +
        `Generate on a flat colour and run remove_background afterwards, or pick a model that supports it (e.g. ${TRANSPARENT_CAPABLE_HINT}). Nothing was generated.`,
    );
  }
  return new Error(
    `${ctx.model} cannot produce a transparent background: its \`background\` parameter accepts only ${modes.join(', ')}. ` +
      `Generate on a flat colour (e.g. background:"#00ff00") and run remove_background on the result, or use a model whose background enum includes "transparent" (e.g. ${TRANSPARENT_CAPABLE_HINT}). Nothing was generated.`,
  );
}

/**
 * `background`: the /images enum is only auto|transparent|opaque (per model: gpt-image-2.x =
 * auto|opaque). A specific colour rides in the compiled prompt constraint and maps to `opaque`;
 * a hex here would 400. `transparent` on a model without it is refused BEFORE the request.
 */
function mapBackground(ctx: BodyCtx, background: string): void {
  const bg = parseBackgroundSpec(background);
  const want = bg.kind === 'transparent' ? 'transparent' : bg.kind === 'mode' ? bg.mode : 'opaque';
  const modes = enumValues(ctx.caps, 'background');
  if (ctx.caps && !modes && !supportsParam(ctx.caps, 'background')) {
    if (want === 'transparent') throw transparentRefusal(ctx, null);
    ctx.warnings.push(`${ctx.model} has no \`background\` parameter, so "${want}" was carried in the prompt only.`);
    return;
  }
  if (modes && !modes.includes(want)) {
    if (want === 'transparent') throw transparentRefusal(ctx, modes);
    throw new Error(`Background "${want}" is not supported by ${ctx.model}.${acceptedSuffix(ctx, 'background')} Nothing was generated.`);
  }
  ctx.body['background'] = want;
}

/** Refuse a reference count the model cannot take (or, for edit/style models, cannot do without). */
function checkReferenceCount(ctx: BodyCtx, count: number): void {
  const limits = referenceRange(ctx.caps);
  if (limits === null && count > 0) {
    throw new Error(`${ctx.model} has no image input (\`input_references\`), so reference images cannot be used. Nothing was generated.`);
  }
  if (!limits) return;
  if (count > limits.max) throw new Error(`${ctx.model} accepts at most ${limits.max} reference image(s); ${count} were given. Nothing was generated.`);
  if (count < limits.min) throw new Error(`${ctx.model} needs at least ${limits.min} reference image(s); ${count} were given. Nothing was generated.`);
}

function mapReferences(ctx: BodyCtx, references: NonNullable<ImageGenParams['references']>): void {
  checkReferenceCount(ctx, references.length);
  if (references.length === 0) return;
  ctx.body['input_references'] = references.map((r) => ({ type: 'image_url', image_url: { url: referenceToUrl(r) } }));
}

/**
 * Map `ImageGenParams` onto a `/api/v1/images` body, honouring the model's
 * advertised capabilities. Throws a plain, actionable Error (BEFORE any request
 * is made, so nothing is billed) for a value the model demonstrably can't take.
 * With unknown capabilities (`caps` null) it is optimistic and sends what it
 * always did; the provider then validates.
 */
export function buildOpenRouterImageBody(
  params: ImageGenParams,
  caps: OpenRouterImageCapabilities | null,
  opts: BuildOptions = {},
): BuiltImageRequest {
  const ctx: BodyCtx = { model: params.model, caps, body: { model: params.model, prompt: params.prompt }, warnings: [] };

  const exactSize = mapSize(ctx, params, opts.noExactSize === true);
  if (params.n != null) mapCount(ctx, params.n);
  mapQualityChoice(ctx, params);
  if (params.background) mapBackground(ctx, params.background);
  mapReferences(ctx, params.references ?? []);

  if (params.extra) mergeProviderOptions(ctx.body, params.extra, PROTECTED_FIELDS);
  return { body: ctx.body, warnings: ctx.warnings, exactSize };
}

/** Does a 400 look like the provider rejecting our exact `size` (so a retry without it makes sense)? */
export function isSizeRejection(err: unknown): boolean {
  if (!(err instanceof GatewayHttpError) || err.status !== 400) return false;
  return /\bsize\b|pixel budget|resolution is (below|above)/i.test(err.bodyText);
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export interface OpenRouterErrorBody {
  message?: string;
  code?: number | string;
  type?: string;
  metadata?: {
    error_type?: string;
    provider_code?: string;
    provider_name?: string;
    reasons?: string[];
    flagged_input?: string;
    model_slug?: string;
    failed_routing_step?: string;
    [k: string]: unknown;
  };
}

export interface ExplainedError {
  /** One actionable line: what failed, in the user's terms. */
  message: string;
  /** "Possible cause" hints (each becomes a tagged content block). */
  hints: string[];
  /** OpenRouter's canonical `error_type` when present. */
  errorType?: string;
  status?: number;
}

/** Status → meaning, per https://openrouter.ai/docs/api-reference/errors (Image API shares it). */
const STATUS_TEXT: Record<number, string> = {
  400: 'Bad request (invalid or missing parameter, or content policy)',
  401: 'Invalid credentials (disabled/invalid API key)',
  402: 'Insufficient credits',
  403: 'Forbidden (permission, guardrail block, or moderation flag)',
  404: 'Not found (unknown model, or no endpoint matches your data policy)',
  408: 'Request timed out',
  413: 'Payload too large',
  422: 'Unprocessable request',
  429: 'Rate limited',
  500: 'OpenRouter internal error',
  502: 'Model/provider failure (the generation did not complete — not billed)',
  503: 'No available provider meets your routing requirements',
  504: 'Provider timed out',
};

const STATUS_HINTS: Record<number, string[]> = {
  401: ['Check the OpenRouter key in your token file (`openrouter token.txt` by default): it may be revoked or mistyped. Keys: https://openrouter.ai/settings/keys'],
  402: ['Top up OpenRouter credits (https://openrouter.ai/settings/credits) or raise the key\'s spending limit; image generation is billed per output image/token.'],
  403: ['A guardrail or moderation rule blocked the request — soften the prompt, or check guardrails/privacy settings: https://openrouter.ai/settings/privacy'],
  404: ['Verify the model id (list: https://openrouter.ai/api/v1/images/models). A data-policy/"Ignored Providers" mismatch also shows as 404, see https://openrouter.ai/settings/privacy'],
  408: ['Transient: retry; use `wait:false` (async job) so a slow generation cannot trip a client timeout.'],
  413: ['Shrink or drop the reference images (fewer/smaller files), because the request body exceeded the size limit.'],
  429: ['You are being rate limited: wait for the `Retry-After` period (honoured automatically once) and retry, or spread requests out.'],
  500: ['OpenRouter masked the upstream message (500); retry, and if it persists check https://status.openrouter.ai'],
  502: ['The provider failed or returned an invalid/empty result (a safety-blocked generation also surfaces as 502). Failed generations are not billed — rephrase and retry, or try another model.'],
  503: ['No provider currently matches your routing constraints: check "Ignored Providers"/provider preferences (https://openrouter.ai/settings/preferences) or retry shortly.'],
  504: ['The upstream provider timed out: retry, or lower `quality`/size for a faster render.'],
};

/**
 * Canonical `error_type` (docs: "Typed Error Codes") → short label. `deterministic` marks the
 * types that fail identically on a retry: content/prompt/account problems, not transient faults.
 */
const ERROR_TYPES: Record<string, { label: string; deterministic?: true }> = {
  context_length_exceeded: { label: 'prompt too long for the model', deterministic: true },
  max_tokens_exceeded: { label: 'output token limit reached' },
  token_limit_exceeded: { label: 'OpenRouter token budget exceeded' },
  string_too_long: { label: 'a request string exceeds the provider\'s per-field limit', deterministic: true },
  authentication: { label: 'authentication failed', deterministic: true },
  permission_denied: { label: 'permission denied / guardrail block', deterministic: true },
  payment_required: { label: 'insufficient credits', deterministic: true },
  rate_limit_exceeded: { label: 'rate limit exceeded' },
  provider_overloaded: { label: 'provider temporarily overloaded' },
  provider_unavailable: { label: 'provider returned an invalid or empty response' },
  invalid_request: { label: 'invalid request parameter', deterministic: true },
  invalid_prompt: { label: 'invalid prompt', deterministic: true },
  not_found: { label: 'resource not found' },
  precondition_failed: { label: 'precondition failed' },
  payload_too_large: { label: 'request body too large' },
  unprocessable: { label: 'request semantically unprocessable' },
  content_policy_violation: { label: 'content policy violation (input or output flagged)', deterministic: true },
  refusal: { label: 'the model refused the request', deterministic: true },
  invalid_image: { label: 'a reference image is corrupt or unreadable', deterministic: true },
  image_too_large: { label: 'a reference image exceeds the provider\'s size/pixel limit', deterministic: true },
  image_too_small: { label: 'a reference image is below the provider\'s minimum dimensions', deterministic: true },
  unsupported_image_format: { label: 'reference image format not supported by the provider', deterministic: true },
  image_not_found: { label: 'a reference image URL/file could not be resolved' },
  image_download_failed: { label: 'OpenRouter could not download a reference image URL' },
  server: { label: 'internal server error (upstream message masked)' },
  timeout: { label: 'provider timeout' },
  unmapped: { label: 'unclassified upstream error' },
};

/** The table row for an `error_type`, own keys only (`constructor` is not an error type). */
function errorTypeInfo(errorType: string): { label: string; deterministic?: true } | undefined {
  return Object.hasOwn(ERROR_TYPES, errorType) ? ERROR_TYPES[errorType] : undefined;
}

/** Does a parsed JSON value look like an OpenRouter error object (message/code, or a Zod `name`)? */
function looksLikeErrorObject(e: unknown): e is Record<string, unknown> {
  return !!e && typeof e === 'object' && ('message' in e || 'code' in e || 'name' in e);
}

/** Parse an error body (`{ error: {...} }`, or a bare error object, or a raw Zod dump). */
export function parseErrorBody(text: string): OpenRouterErrorBody | null {
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    const e = j && typeof j === 'object' ? (j['error'] ?? j) : null;
    if (looksLikeErrorObject(e)) {
      return { ...(e as OpenRouterErrorBody), ...(typeof e['name'] === 'string' ? { type: e['name'] } : {}) };
    }
  } catch {
    /* not JSON */
  }
  return null;
}

/**
 * Is this failure OpenRouter's OWN credit check (not an upstream provider's quota)? Its 402
 * body says so (`metadata.limit_source: "openrouter_credits"`); without a body, the message
 * "Insufficient credits. Add more using https://openrouter.ai/settings/credits" does.
 */
export function isOpenRouterCreditLimit(bodyText: string, message = ''): boolean {
  const meta = parseErrorBody(bodyText)?.metadata;
  if (typeof meta?.['limit_source'] === 'string') return /openrouter/i.test(meta['limit_source']);
  return /insufficient credits/i.test(message) && /openrouter\.ai\/settings\/credits/i.test(`${message} ${bodyText}`);
}

/**
 * True when a failure body says retrying the same request cannot help: a
 * moderation flag (`metadata.reasons`) or a deterministic `error_type`. A 502
 * safety block is the case that matters: it looks like a transient 5xx.
 */
export function isDeterministicFailure(bodyText: string): boolean {
  const meta = parseErrorBody(bodyText)?.metadata;
  if (Array.isArray(meta?.reasons) && meta.reasons.length > 0) return true;
  return typeof meta?.error_type === 'string' && errorTypeInfo(meta.error_type)?.deterministic === true;
}

/**
 * OpenRouter validates the body with Zod and returns the raw issue list as the
 * message (`{"name":"ZodError","message":"[ {code, path, message, values} ]"}`).
 * Turn that into `quality: Invalid option: expected one of …`.
 */
function explainZodDump(message: string): string | null {
  try {
    const issues = JSON.parse(message) as Array<{ path?: unknown[]; message?: string; values?: unknown[] }>;
    if (!Array.isArray(issues) || issues.length === 0) return null;
    return issues
      .map((i) => {
        const path = Array.isArray(i.path) && i.path.length > 0 ? i.path.map(String).join('.') : 'request';
        return `${path}: ${i.message ?? 'invalid'}`;
      })
      .join('; ');
  } catch {
    return null;
  }
}

/** The provider-facing message, cleaned up (Zod dumps unpacked; falls back to the raw body). */
function cleanErrorDetail(e: OpenRouterErrorBody | null, bodyText: string): string {
  let detail = e?.message?.trim() ?? '';
  if (e?.type === 'ZodError' || /^\s*\[\s*\{/.test(detail)) {
    const z = explainZodDump(detail);
    if (z) detail = `Invalid request parameter(s) — ${z}`;
  }
  return detail || bodyText.trim().slice(0, 300) || '(no error body)';
}

/**
 * Capability-filter rejection: "No provider for X supports the requested parameter(s):
 * a "v1", b "v2". Provider rejections: OpenAI: b: not supported. Accepted: …"
 * The "requested parameter(s)" list names EVERY filtered field, not only the bad one.
 */
function capabilityFilterHint(detail: string): string | null {
  if (!/supports the requested parameter/i.test(detail)) return null;
  const rej = /Provider rejections:\s*(.+)$/i.exec(detail);
  return (
    (rej ? `The offending value is the one under "Provider rejections" (${rej[1]?.trim()}); ` : 'Only the parameter named under "Provider rejections" is actually unsupported; ') +
    'the "requested parameter(s)" list simply echoes every capability-checked field. Check the model\'s `supported_parameters` (health_status shows them) and adjust that one parameter.'
  );
}

function moderationHint(meta: OpenRouterErrorBody['metadata']): string | null {
  if (!Array.isArray(meta?.reasons) || meta.reasons.length === 0) return null;
  return (
    `Moderation flagged the input (${meta.reasons.join(', ')})` +
    (meta.flagged_input ? ` — flagged segment: "${meta.flagged_input}"` : '') +
    (meta.provider_name ? ` [${meta.provider_name}]` : '') +
    '. Rephrase that part of the prompt.'
  );
}

/** "HTTP 502, <status meaning>, <error_type>: <label>" (parts omitted when unknown). */
function errorHeadline(code: number | undefined, errorType: string | undefined): string {
  const typeLabel = errorType ? errorTypeInfo(errorType)?.label : undefined;
  return [code != null ? `HTTP ${code}` : null, code != null ? STATUS_TEXT[code] ?? null : null, typeLabel ? `${errorType}: ${typeLabel}` : errorType ?? null]
    .filter(Boolean)
    .join(' — ');
}

/** The HTTP status when there is one, else a numeric `code` from the body (200-with-`error` relays). */
function resolveErrorCode(status: number | undefined, e: OpenRouterErrorBody | null): number | undefined {
  return status ?? (typeof e?.code === 'number' ? e.code : undefined);
}

/** All "possible cause" hints for a failure: capability filter, moderation, provider code, then the status's own. */
function errorHints(detail: string, meta: OpenRouterErrorBody['metadata'], code: number | undefined): string[] {
  const providerCode = typeof meta?.provider_code === 'string' ? `Upstream provider code: ${meta.provider_code}.` : null;
  const statusHints = (code != null ? STATUS_HINTS[code] : undefined) ?? [];
  return [capabilityFilterHint(detail), moderationHint(meta), providerCode, ...statusHints].filter((h): h is string => h !== null);
}

/**
 * Explain an OpenRouter failure. Works from the HTTP status + raw body (a
 * `GatewayHttpError`) or from a 200-with-`error` body (status undefined).
 */
export function explainOpenRouterError(status: number | undefined, bodyText: string, model: string): ExplainedError {
  const e = parseErrorBody(bodyText);
  const meta = e?.metadata;
  const errorType = typeof meta?.error_type === 'string' ? meta.error_type : undefined;
  const detail = cleanErrorDetail(e, bodyText);
  const code = resolveErrorCode(status, e);

  const hints = errorHints(detail, meta, code);
  const head = errorHeadline(code, errorType);
  const message = `${head ? `${head}. ` : ''}${detail}${model ? ` [model: ${model}]` : ''}`;
  return { message, hints, ...(errorType ? { errorType } : {}), ...(code != null ? { status: code } : {}) };
}

/**
 * A `GatewayHttpError` whose `providerMessage` is the EXPLAINED message, so the
 * shared `describeError()` prints something actionable, and whose `hints` feed
 * `diagnoseFailure`. Keeps `status`/`bodyText`/`url` of the original.
 */
export class OpenRouterApiError extends GatewayHttpError {
  readonly hints: string[];
  readonly errorType: string | undefined;
  readonly explanation: string;
  constructor(base: GatewayHttpError, explained: ExplainedError) {
    super(explained.message, base.status, base.bodyText, base.url);
    this.name = 'OpenRouterApiError';
    this.explanation = explained.message;
    this.hints = explained.hints;
    this.errorType = explained.errorType;
  }
  override get providerMessage(): string {
    return this.explanation;
  }
}

/** Wrap a raw HTTP failure from the Image/Video API into an explained error (idempotent). */
export function toOpenRouterApiError(err: GatewayHttpError, model: string): OpenRouterApiError {
  if (err instanceof OpenRouterApiError) return err;
  return new OpenRouterApiError(err, explainOpenRouterError(err.status, err.bodyText, model));
}
