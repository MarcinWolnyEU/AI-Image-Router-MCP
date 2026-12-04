/**
 * The wizard's image-shape questions and `generate_image`, for OpenRouter models that lack
 * parameters other models have: the real wizard step and the real tool handler over live
 * capability records. No network (stubbed `fetch`), no cost.
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import sharp from 'sharp';
import { askImageShape } from '../src/config/wizardImageOptions.js';
import { configSchema, type AppConfig } from '../src/config/schema.js';
import { OpenRouterGateway } from '../src/gateways/openrouter.js';
import { parseImageModelEndpoints } from '../src/gateways/openrouterImages.js';
import { startMcpHarness, textOf, SILENT_LOGGER, type McpHarness } from './helpers/mcp.js';
import { FLUX_31, HY_WORLD, K3_EDIT } from './helpers/openrouterRecords.js';

const gateway = (): OpenRouterGateway => {
  const gw = new OpenRouterGateway('k', SILENT_LOGGER);
  for (const record of [FLUX_31, HY_WORLD, K3_EDIT]) gw.setImageCapabilities(parseImageModelEndpoints(record.id, record, 0)!);
  return gw;
};

interface Asked {
  message: string;
  titles: string[];
}

/** Run `step` pressing Enter at every select, and report what was asked. */
async function pressingEnter<T>(step: () => Promise<T>): Promise<{ result: T; asked: Asked[] }> {
  const elements = createRequire(import.meta.url)('prompts/lib/prompts.js') as Record<string, unknown>;
  const real = elements['select'];
  const write = process.stdout.write;
  const asked: Asked[] = [];
  elements['select'] = (q: { message: string; initial: number; choices: Array<{ title: string; value: string }> }) => {
    asked.push({ message: q.message, titles: q.choices.map((c) => c.title) });
    return q.choices[q.initial]!.value;
  };
  // The wizard talks to stdout; the test runner owns it.
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    return { result: await step(), asked };
  } finally {
    elements['select'] = real;
    process.stdout.write = write;
  }
}

const previous = (over: Partial<AppConfig['image']>): AppConfig['image'] => ({
  ...configSchema.shape.image.parse(undefined),
  ...over,
});

describe('wizard image shape', () => {
  it('asks nothing for a model with no aspect ratio, resolution or quality', async () => {
    const { result, asked } = await pressingEnter(() => askImageShape(gateway(), HY_WORLD.id, previous({ model: 'other/model', defaultAspectRatio: '4:3' })));
    assert.deepEqual(asked, []);
    assert.deepEqual(result, { aspect: { value: null, supported: [] }, resolution: { value: null, supported: [] }, quality: null });
  });

  it('asks ratio, resolution and quality with prices, and "model default" where offered', async () => {
    const { result, asked } = await pressingEnter(() => askImageShape(gateway(), FLUX_31.id, null));
    assert.deepEqual(asked.map((a) => a.message.split(' (')[0]), ['Default aspect ratio:', 'Default resolution', 'Default quality:']);
    assert.ok(asked.every((a) => a.titles.at(-1) === 'model default (send nothing)'));
    assert.ok(asked[1]!.titles.includes('4K  ($0.055–$0.14/image)'));
    assert.ok(asked[2]!.titles.includes('low  ($0.055/image)'), 'priced at the chosen resolution');
    assert.equal(result.aspect.value, '1:1');
    assert.equal(result.resolution.value, '4K');
    assert.equal(result.quality, null);
  });

  it('keeps the saved choices of the same model, including "model default"', async () => {
    const saved = previous({ model: FLUX_31.id, defaultAspectRatio: null, defaultResolution: '1K', defaultQuality: 'low' });
    const { result } = await pressingEnter(() => askImageShape(gateway(), FLUX_31.id, saved));
    assert.deepEqual([result.aspect.value, result.resolution.value, result.quality], [null, '1K', 'low']);
  });
});

describe('generate_image over those records', () => {
  const realFetch = globalThis.fetch;
  let bodies: Array<Record<string, unknown>> = [];
  const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  before(async () => {
    // Large enough for the 256 px icon case.
    const render = (await sharp({ create: { width: 256, height: 256, channels: 3, background: '#336699' } }).png().toBuffer()).toString('base64');
    globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
      bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      return new Response(JSON.stringify({ data: [{ b64_json: render, media_type: 'image/png' }] }), { status: 200 });
    }) as typeof fetch;
  });
  after(() => {
    globalThis.fetch = realFetch;
  });
  beforeEach(() => {
    bodies = [];
  });

  async function withModel(image: Record<string, unknown>, run: (h: McpHarness) => Promise<void>): Promise<void> {
    const h = await startMcpHarness({ gateway: gateway(), clientName: 'shapes', tmpPrefix: 'air-shapes-', image });
    try {
      await run(h);
    } finally {
      await h.close();
    }
  }
  const properties = async (h: McpHarness) =>
    (await h.client.listTools()).tools.find((t) => t.name === 'generate_image')!.inputSchema.properties as Record<string, { description?: string }>;

  it('does not send a stale default the model has no parameter for', async () => {
    await withModel({ model: HY_WORLD.id, defaultAspectRatio: '1:1', defaultQuality: 'low' }, async (h) => {
      const r = await h.call('generate_image', { prompt: 'a meadow' });
      assert.ok(!r.isError, textOf(r));
      assert.deepEqual(Object.keys(bodies[0]!).sort(), ['model', 'prompt']);
      const props = await properties(h);
      assert.match(props['aspect_ratio']!.description!, /NOT supported/);
      assert.match(props['reference_images']!.description!, /NOT supported/);
      assert.match(props['width']!.description!, /NOT supported/);
    });
  });

  it('refuses a reference on a text-only model without a request', async () => {
    await withModel({ model: HY_WORLD.id }, async (h) => {
      const r = await h.call('generate_image', { prompt: 'x', reference_images: [`data:image/png;base64,${PNG_B64}`] });
      assert.ok(r.isError);
      assert.match(textOf(r), /no image-conditioning input/);
      assert.equal(bodies.length, 0);
    });
  });

  it('refuses a call without a required reference before submitting, even async', async () => {
    await withModel({ model: K3_EDIT.id, async: true }, async (h) => {
      const r = await h.call('generate_image', { prompt: 'x' });
      assert.ok(r.isError);
      assert.match(textOf(r), /needs at least 1 reference/);
      assert.doesNotMatch(textOf(r), /job_id/);
      assert.equal(bodies.length, 0);
    });
  });

  it('sends the configured default quality, which a call can override, and prices the choices', async () => {
    await withModel({ model: FLUX_31.id, defaultQuality: 'low', defaultResolution: '1K' }, async (h) => {
      await h.call('generate_image', { prompt: 'x' });
      await h.call('generate_image', { prompt: 'x', quality: 'high' });
      assert.deepEqual(bodies.map((b) => b['quality']), ['low', 'high']);
      const props = await properties(h);
      assert.match(props['image_size']!.description!, /4K \$0\.055–\$0\.14\/image/);
      const health = textOf(await h.call('health_status'));
      assert.match(health, /List price with the configured defaults: \$0\.0075\/image/);
    });
  });
});
