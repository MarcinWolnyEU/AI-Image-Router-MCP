/**
 * Regressions from the security + adversarial review of the capability-driven image options:
 * a failed or late capability lookup, billing-relevant arguments that were silently lost or
 * overridden, size fallbacks, price labels and the capability cache. Stubbed `fetch`, no cost.
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askImageShape } from '../src/config/wizardImageOptions.js';
import { configSchema, type AppConfig } from '../src/config/schema.js';
import { OpenRouterGateway } from '../src/gateways/openrouter.js';
import { buildOpenRouterImageBody, parseImageModelEndpoints } from '../src/gateways/openrouterImages.js';
import { imagePriceLabel, type PriceRow } from '../src/gateways/openrouterPricing.js';
import { FileCapabilityCache } from '../src/state/capabilityCache.js';
import type { ImageGenParams } from '../src/gateways/types.js';
import { textOf, SILENT_LOGGER } from './helpers/mcp.js';
import { gatewayWith, withHarness } from './helpers/openrouter.js';
import { FLUX_31, HY_WORLD, K3_EDIT } from './helpers/openrouterRecords.js';

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const capsOf = (record: { id: string }) => parseImageModelEndpoints(record.id, record, 0)!;
/** Stubbed OpenRouter: `record` answers the capability GET (null = 503), POSTs return an image. */
function stubApi(record: (() => unknown) | null, onPost?: (body: Record<string, unknown>) => Response | null): Array<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: unknown, init?: { method?: string; body?: string }) => {
    if (init?.method !== 'POST') {
      return record ? new Response(JSON.stringify(record()), { status: 200 }) : new Response('{}', { status: 503 });
    }
    const body = JSON.parse(init.body!) as Record<string, unknown>;
    bodies.push(body);
    return onPost?.(body) ?? new Response(JSON.stringify({ data: [{ b64_json: PNG_B64, media_type: 'image/png' }] }), { status: 200 });
  }) as typeof fetch;
  return bodies;
}

describe('capability record not loaded yet', () => {
  it('the configured default quality still reaches the request', async () => {
    const bodies = stubApi(() => FLUX_31);
    await withHarness(new OpenRouterGateway('k', SILENT_LOGGER), { model: FLUX_31.id, defaultQuality: 'low' }, async (h) => {
      await h.call('generate_image', { prompt: 'x' });
      assert.equal(bodies[0]!['quality'], 'low');
    });
  });

  it('an explicit quality is not stripped by a schema built without the record', async () => {
    const bodies = stubApi(() => FLUX_31);
    await withHarness(new OpenRouterGateway('k', SILENT_LOGGER), { model: FLUX_31.id }, async (h) => {
      await h.call('generate_image', { prompt: 'x', quality: 'low' });
      assert.equal(bodies[0]!['quality'], 'low');
    });
  });

  it('a configured quality the model cannot take is dropped with a note, never silently', async () => {
    const bodies = stubApi(() => HY_WORLD);
    await withHarness(gatewayWith(HY_WORLD), { model: HY_WORLD.id, defaultQuality: 'low' }, async (h) => {
      const r = await h.call('generate_image', { prompt: 'x' });
      assert.equal(bodies[0]!['quality'], undefined);
      assert.match(textOf(r), /quality "low".*not sent/);
    });
  });

  it('a rejected size does not fall back to the configured tier', async () => {
    const r = buildOpenRouterImageBody({ prompt: 'p', model: 'a/b', width: 1280, height: 720, resolution: '4K', fromConfig: { resolution: true } }, null, { noExactSize: true });
    assert.equal(r.body['resolution'], undefined);
  });

  it('the wizard keeps the saved choices of the same model', async () => {
    const elements = createRequire(import.meta.url)('prompts/lib/prompts.js') as Record<string, unknown>;
    const real = elements['select'];
    const write = process.stdout.write;
    elements['select'] = (q: { initial: number; choices: Array<{ value: string }> }) => q.choices[q.initial]!.value;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    const prev: AppConfig['image'] = { ...configSchema.shape.image.parse(undefined), model: FLUX_31.id, defaultAspectRatio: '7:5', defaultResolution: '3.5K', defaultQuality: 'low' };
    try {
      const shape = await askImageShape(new OpenRouterGateway('k', SILENT_LOGGER), FLUX_31.id, prev);
      assert.deepEqual([shape.aspect.value, shape.resolution.value, shape.quality], ['7:5', '3.5K', 'low']);
    } finally {
      elements['select'] = real;
      process.stdout.write = write;
    }
  });

  it('a record cached before pricing was stored is still used offline', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'air-oldcaps-')), 'capabilities.json');
    const { pricing: _pricing, ...old } = capsOf(HY_WORLD);
    writeFileSync(file, JSON.stringify({ [`openrouter:image-caps:${HY_WORLD.id}`]: { at: Date.now(), value: old } }));
    stubApi(null);
    const gw = new OpenRouterGateway('k', SILENT_LOGGER);
    await gw.prepare({ imageModel: HY_WORLD.id, cache: new FileCapabilityCache(file) });
    assert.deepEqual(gw.imageAspectRatios(HY_WORLD.id), { values: [], source: 'api' });
  });
});

describe('arguments that change what is billed', () => {
  it('an explicit aspect_ratio on a model without one is refused, not stripped and billed', async () => {
    const bodies = stubApi(() => HY_WORLD);
    await withHarness(gatewayWith(HY_WORLD), { model: HY_WORLD.id }, async (h) => {
      const r = await h.call('generate_image', { prompt: 'x', aspect_ratio: '16:9' });
      assert.ok(r.isError, textOf(r));
      assert.match(textOf(r), /no aspect-ratio parameter/);
      assert.equal(bodies.length, 0);
    });
  });

  it('provider_options cannot replace the model, count, stream or references', () => {
    const base: ImageGenParams = { prompt: 'p', model: FLUX_31.id };
    for (const key of ['model', 'prompt', 'n', 'stream', 'input_references']) {
      assert.throws(() => buildOpenRouterImageBody({ ...base, extra: { [key]: 'other' } }, capsOf(FLUX_31)), /provider_options cannot set/, key);
    }
    assert.equal(buildOpenRouterImageBody({ ...base, extra: { safety_tolerance: 2 } }, capsOf(FLUX_31)).body['safety_tolerance'], 2);
  });

  it('the size retry keeps an explicit tier and tolerates a slight overshoot', () => {
    const retry = (over: Partial<ImageGenParams>) =>
      buildOpenRouterImageBody({ prompt: 'p', model: FLUX_31.id, ...over }, capsOf(FLUX_31), { noExactSize: true }).body['resolution'];
    assert.equal(retry({ width: 1024, height: 1024, resolution: '4K' }), '4K');
    assert.equal(retry({ width: 2100, height: 2100 }), '2K');
    assert.equal(retry({ width: 2400, height: 2400 }), '2.5K');
  });
});

describe('price labels', () => {
  it('names the per-reference charge on top of the per-image price', () => {
    assert.equal(imagePriceLabel(capsOf(K3_EDIT).pricing, { resolution: '1K' }), '$0.03/image, plus $0.02 per reference image');
  });
  it('does not present the base price for a larger tier that has no row of its own', () => {
    const rows: PriceRow[] = [
      { billable: 'output_image', unit: 'image', cost_usd: 0.02 },
      { billable: 'output_image', unit: 'image', cost_usd: 0.04, variant: '2k' },
    ];
    assert.equal(imagePriceLabel(rows, { resolution: '4K' }), '$0.02–$0.04/image');
  });
  it('ignores malformed rows instead of throwing', () => {
    const rows = [null, 7, { billable: 'output_image', unit: 'image', cost_usd: 'x' }, { billable: 'output_image', unit: 'image', cost_usd: 0.01 }];
    assert.equal(imagePriceLabel(rows as unknown as PriceRow[]), '$0.01/image');
  });
});

describe('health_status follows the record', () => {
  it('shows no quality knob and no stale default for a model without them', async () => {
    await withHarness(gatewayWith(HY_WORLD), { model: HY_WORLD.id, defaultAspectRatio: '1:1', defaultResolution: '4K', defaultQuality: 'low' }, async (h) => {
      const text = textOf(await h.call('health_status'));
      assert.match(text, /quality none/);
      assert.match(text, /"defaultAspectRatio": null/);
      assert.match(text, /"defaultResolution": null/);
      assert.match(text, /"defaultQuality": null/);
    });
  });
});

describe('capability cache shared by two processes (server + wizard)', () => {
  it('sees what the other wrote, and does not overwrite it', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'air-sharedcaps-')), 'capabilities.json');
    const server = new FileCapabilityCache(file);
    const wizard = new FileCapabilityCache(file);
    wizard.set('from-wizard', 1);
    await wizard.flushed();
    assert.equal(server.get('from-wizard', 60_000)?.value, 1);
    server.set('from-server', 2);
    await server.flushed();
    assert.equal(new FileCapabilityCache(file).get('from-wizard', 60_000)?.value, 1);
  });
});
