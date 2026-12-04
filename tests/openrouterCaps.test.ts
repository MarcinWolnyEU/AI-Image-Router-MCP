/**
 * OpenRouter image models that lack parameters other models have, from their LIVE records
 * (captured 2026-12-04): what the gateway reports, what reaches the request body, and the
 * list-price labels. Pure/unit: no network (a stubbed `fetch` for the retry), no cost.
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { buildOpenRouterImageBody, parseImageModelEndpoints } from '../src/gateways/openrouterImages.js';
import { imagePriceLabel, type PriceRow } from '../src/gateways/openrouterPricing.js';
import { OpenRouterGateway } from '../src/gateways/openrouter.js';
import { lacksParameter, type ImageGenParams } from '../src/gateways/types.js';
import { FLUX_31, HY_IMAGE_35, HY_WORLD, K3_EDIT, MINIMAX_H3, RECRAFT_STYLES } from './helpers/openrouterRecords.js';

const capsOf = (record: { id: string }) => parseImageModelEndpoints(record.id, record, 0)!;
const gatewayFor = (...records: Array<{ id: string }>): OpenRouterGateway => {
  const gw = new OpenRouterGateway('k', { info() {}, warn() {}, error() {}, debug() {} } as never);
  for (const r of records) gw.setImageCapabilities(capsOf(r));
  return gw;
};
const request = (record: { id: string }, over: Partial<ImageGenParams> = {}) =>
  buildOpenRouterImageBody({ prompt: 'p', model: record.id, ...over }, capsOf(record));
const REF = { url: 'https://example.com/a.png' };

describe('a model with no size or shape parameter (HY-World panorama)', () => {
  const gw = gatewayFor(HY_WORLD);
  it('reports no aspect ratios, resolutions or references instead of generic lists', () => {
    assert.ok(lacksParameter(gw.imageAspectRatios(HY_WORLD.id)));
    assert.ok(lacksParameter(gw.imageResolutions(HY_WORLD.id)));
    assert.equal(gw.referenceSemantics(HY_WORLD.id), null);
  });
  it('drops a stale default aspect ratio with a note, and refuses width×height', () => {
    const shaped = request(HY_WORLD, { aspectRatio: '1:1', fromConfig: { aspectRatio: true } });
    assert.deepEqual(shaped.body, { model: HY_WORLD.id, prompt: 'p' });
    assert.match(shaped.warnings[0]!, /default aspect ratio "1:1" was not sent.*no aspect-ratio parameter/);
    assert.throws(() => request(HY_WORLD, { width: 2048, height: 1024 }), /cannot render to a requested size.*Nothing was generated/);
  });
  it('refuses a reference image before any request', () => {
    assert.throws(() => request(HY_WORLD, { references: [REF] }), /no image input/);
  });
});

describe('a tier-only model that rejects `size` (FLUX 3.1)', () => {
  const retry = (width: number, height: number) =>
    buildOpenRouterImageBody({ prompt: 'p', model: FLUX_31.id, width, height, aspectRatio: '1:1', resolution: '4K', fromConfig: { aspectRatio: true, resolution: true } }, capsOf(FLUX_31), { noExactSize: true });
  it('falls back to the tier covering the requested area, not the configured default', () => {
    assert.equal(retry(1280, 720).body['resolution'], '1K');
    assert.equal(retry(1280, 720).body['aspect_ratio'], '16:9');
    assert.equal(retry(1920, 1080).body['resolution'], '1.5K');
    assert.equal(retry(3000, 3000).body['resolution'], '3.5K');
    assert.equal(retry(9000, 9000).body['resolution'], '4K');
    assert.match(retry(1280, 720).warnings[0]!, /aspect ratio 16:9 and resolution 1K, the closest the model offers/);
  });
  it('end to end: the rejected 1280×720 is re-sent as 1K 16:9, with one coherent set of notes', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      bodies.push(body);
      return 'size' in body
        ? new Response(JSON.stringify({ error: { message: 'FLUX takes a resolution tier, not pixel dimensions. Received size "1280x720".', code: 400 } }), { status: 400 })
        : new Response(JSON.stringify({ data: [{ b64_json: 'iVBORw0KGgo=', media_type: 'image/png' }] }), { status: 200 });
    }) as typeof fetch;
    const res = await gatewayFor(FLUX_31).generateImage({ prompt: 'p', model: FLUX_31.id, width: 1280, height: 720, resolution: '4K', fromConfig: { resolution: true } });
    assert.equal(bodies[1]!['resolution'], '1K');
    assert.equal(res.warnings!.length, 2);
    assert.match(res.warnings![0]!, /^Exact size 1280x720 was rejected/);
    assert.doesNotMatch(res.warnings!.join(' '), /"4K"/);
  });
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
});

describe('reference limits and semantics come from the record', () => {
  const gw = gatewayFor(FLUX_31, HY_IMAGE_35, MINIMAX_H3, K3_EDIT, RECRAFT_STYLES);
  it('states the real maximum', () => {
    assert.deepEqual([FLUX_31, MINIMAX_H3, HY_IMAGE_35].map((r) => gw.referenceSemantics(r.id)!.max), [10, 16, 20]);
    assert.match(gw.referenceSemantics(FLUX_31.id)!.note!, /up to 10 per call/);
  });
  it('an edit model requires a reference; a `reference`-role model is style-only', () => {
    assert.equal(gw.referenceSemantics(K3_EDIT.id)!.min, 1);
    assert.throws(() => request(K3_EDIT), /needs at least 1 reference/);
    assert.deepEqual(gw.referenceSemantics(RECRAFT_STYLES.id)!.supported, ['style']);
  });
  it('a model that advertises `size` gets the exact size', () => {
    assert.equal(request(MINIMAX_H3, { width: 1536, height: 640 }).body['size'], '1536x640');
    assert.equal(request(HY_IMAGE_35, { width: 1024, height: 768 }).body['size'], '1024x768');
  });
});

describe('list-price labels', () => {
  const flux = capsOf(FLUX_31).pricing;
  it('narrows quality × tier variants', () => {
    assert.equal(imagePriceLabel(flux, { resolution: '1K', quality: 'low' }), '$0.0075/image');
    assert.equal(imagePriceLabel(flux, { resolution: '4K' }), '$0.055–$0.14/image');
    assert.equal(imagePriceLabel(flux), '$0.0075–$0.14/image');
  });
  it('uses the untiered row for a tier with no variant of its own', () => {
    const rows: PriceRow[] = [
      { billable: 'output_image', unit: 'image', cost_usd: 0.15 },
      { billable: 'output_image', unit: 'image', cost_usd: 0.33, variant: '4k' },
    ];
    assert.equal(imagePriceLabel(rows, { resolution: '1K' }), '$0.15/image');
    assert.equal(imagePriceLabel(rows, { resolution: '4K' }), '$0.33/image');
    assert.equal(imagePriceLabel(rows, { quality: 'low' }), '$0.15–$0.33/image', 'an open resolution keeps the base price');
  });
  it('does not guess what an unrecognised variant covers, and says when there is no per-image price', () => {
    const rows: PriceRow[] = [
      { billable: 'output_image', unit: 'image', cost_usd: 0.02 },
      { billable: 'output_image', unit: 'image', cost_usd: 0.035, variant: 'high_resolution' },
    ];
    assert.equal(imagePriceLabel(rows, { resolution: '1K' }), '$0.02–$0.035/image');
    assert.equal(imagePriceLabel(capsOf(HY_WORLD).pricing), '$1.6 per 1M output tokens, no per-image price published');
    assert.equal(imagePriceLabel([]), null);
  });
});
