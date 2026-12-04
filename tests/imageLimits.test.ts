/**
 * Requests that must be refused (or defaults dropped) rather than billed or fetched blindly: a size
 * the model cannot render, unsupported arguments, `provider_options` overrides, stale defaults,
 * late capability records, and caller URLs pointing into this machine's network. No cost.
 */
import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { gzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { OpenRouterGateway } from '../src/gateways/openrouter.js';
import { buildFalImageInput } from '../src/gateways/fal.js';
import { buildEdenVideoBody } from '../src/gateways/edenai.js';
import { downloadUserUrl, isPrivateAddress } from '../src/util/download.js';
import { resolveMediaInput, resolveReferenceImages } from '../src/util/inputs.js';
import { runtime } from '../src/state/runtime.js';
import type { ImageGenParams, VideoGenParams } from '../src/gateways/types.js';
import { textOf, SILENT_LOGGER, type McpHarness } from './helpers/mcp.js';
import { gatewayWith, withHarness } from './helpers/openrouter.js';
import { FLUX_31, HY_WORLD, RECRAFT_STYLES } from './helpers/openrouterRecords.js';

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubApi(record: () => unknown = () => ({})): Array<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: unknown, init?: { method?: string; body?: string }) => {
    if (init?.method !== 'POST') return new Response(JSON.stringify(record()), { status: 200 });
    bodies.push(JSON.parse(init.body!) as Record<string, unknown>);
    return new Response(JSON.stringify({ data: [{ b64_json: PNG_B64, media_type: 'image/png' }] }), { status: 200 });
  }) as typeof fetch;
  return bodies;
}

/** Every call must be refused with `pattern`, and nothing posted. */
async function assertRefused(h: McpHarness, bodies: unknown[], calls: Array<Record<string, unknown>>, pattern: RegExp): Promise<void> {
  for (const args of calls) {
    const r = await h.call('generate_image', { prompt: 'x', ...args });
    assert.ok(r.isError, `${JSON.stringify(args)} → ${textOf(r)}`);
    assert.match(textOf(r), pattern, JSON.stringify(args));
  }
  assert.equal(bodies.length, 0);
}

describe('a model that cannot render to a size', () => {
  it('refuses width, height and ico instead of billing a full-size render', async () => {
    const bodies = stubApi();
    await withHarness(gatewayWith(HY_WORLD), { model: HY_WORLD.id }, (h) =>
      assertRefused(h, bodies, [{ width: 2048 }, { height: 1024 }, { output_format: 'ico' }], /cannot render to a requested size/),
    );
  });
});

describe('arguments the model does not take', () => {
  it('are refused, never silently stripped', async () => {
    const bodies = stubApi();
    await withHarness(gatewayWith(HY_WORLD), { model: HY_WORLD.id }, (h) =>
      assertRefused(h, bodies, [{ quality: 'low' }, { n: 2 }, { image_size: '1K' }, { temperature: 0.5 }, { aspectRatio: '1:1' }], /does not take|no aspect-ratio/),
    );
  });
});

describe('stale configured defaults', () => {
  it('are dropped with a note, while the same value from a caller is still refused', async () => {
    const bodies = stubApi();
    await withHarness(gatewayWith(FLUX_31), { model: FLUX_31.id, defaultAspectRatio: '4:1', defaultResolution: '8K' }, async (h) => {
      const r = await h.call('generate_image', { prompt: 'x' });
      assert.ok(!r.isError, textOf(r));
      assert.deepEqual(Object.keys(bodies[0]!).sort(), ['model', 'prompt']);
      assert.match(textOf(r), /default aspect ratio "4:1".*not sent/);
      assert.match(textOf(r), /default resolution tier "8K".*not sent/);
      const health = textOf(await h.call('health_status'));
      assert.match(health, /"defaultAspectRatio": null/);
      assert.match(health, /"defaultResolution": null/);
      const refused = await h.call('generate_image', { prompt: 'x', aspect_ratio: '4:1' });
      assert.ok(refused.isError);
      assert.equal(bodies.length, 1);
    });
  });
});

describe('capability record that arrives late', () => {
  it('is loaded before the request is checked, and the tool schema follows it', async () => {
    const bodies = stubApi(() => RECRAFT_STYLES);
    const gw = new OpenRouterGateway('k', SILENT_LOGGER);
    await withHarness(gw, { model: RECRAFT_STYLES.id }, async (h) => {
      const description = async () =>
        ((await h.client.listTools()).tools.find((t) => t.name === 'generate_image')!.inputSchema.properties as Record<string, { description?: string }>)['reference_images']!.description!;
      assert.doesNotMatch(await description(), /REQUIRED/);
      runtime.watchCapabilities(gw);
      const r = await h.call('generate_image', { prompt: 'x', reference_images: [`data:image/png;base64,${PNG_B64}`], reference_mode: 'subject' });
      assert.ok(r.isError);
      assert.match(textOf(r), /style-only/);
      assert.equal(bodies.length, 0);
      assert.match(await description(), /REQUIRED/);
    });
  });
});

describe('provider_options', () => {
  const image = { prompt: 'p', model: 'fal-ai/flux-2-pro' };
  it('cannot override checked fields on fal or Eden either', () => {
    for (const key of ['prompt', 'image_urls', 'image_url', 'image_style_references']) {
      assert.throws(() => buildFalImageInput({ ...image, extra: { [key]: 'x' } } as ImageGenParams), /provider_options cannot set/, key);
    }
    const video = { kind: 'text-to-video', prompt: 'p', model: 'm', extra: { providers: 'dear/model' } } as unknown as VideoGenParams;
    assert.throws(() => buildEdenVideoBody(video, 'minimax', null), /provider_options cannot set providers/);
  });
  it('bounds the fal image count, which has no parameter of its own', () => {
    assert.equal(buildFalImageInput({ ...image, extra: { num_images: 4 } } as ImageGenParams)['num_images'], 4);
    assert.throws(() => buildFalImageInput({ ...image, extra: { num_images: 50 } } as ImageGenParams), /num_images/);
  });
});

describe('caller-supplied URLs', () => {
  let server: Server;
  let base = '';
  const png = Buffer.from(PNG_B64, 'base64');

  before(async () => {
    server = createServer((req, res) => {
      if (req.url === '/redirect') return void res.writeHead(302, { location: '/image.png' }).end();
      if (req.url === '/loop') return void res.writeHead(302, { location: '/loop' }).end();
      if (req.url === '/gzip') return void res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(png));
      res.writeHead(200, { 'content-type': 'image/png' }).end(png);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => new Promise<void>((r) => server.close(() => r())));
  afterEach(() => {
    delete process.env['AIR_ALLOW_PRIVATE_URLS'];
  });

  it('knows private, loopback and link-local addresses from public ones', () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1']) {
      assert.ok(isPrivateAddress(a), a);
    }
    for (const a of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111']) assert.ok(!isPrivateAddress(a), a);
  });

  it('refuses them by default, for references and media inputs, by address and by name', async () => {
    const byName = base.replace('127.0.0.1', 'localhost');
    const { errors } = await resolveReferenceImages([`${base}/image.png`, `${byName}/image.png`]);
    assert.equal(errors.length, 2);
    assert.ok(errors.every((e) => /private/.test(e)), errors.join(' | '));
    await assert.rejects(resolveMediaInput(`${base}/image.png`), /private/);
  });

  it('allows them with AIR_ALLOW_PRIVATE_URLS=1, following redirects and decoding gzip', async () => {
    process.env['AIR_ALLOW_PRIVATE_URLS'] = '1';
    const { references, errors } = await resolveReferenceImages([`${base}/redirect`, `${base}/gzip`]);
    assert.deepEqual(errors, []);
    assert.ok(references.every((r) => r.bytes!.equals(png)));
    await assert.rejects(downloadUserUrl(`${base}/loop`), /redirects/);
    await assert.rejects(downloadUserUrl(`${base}/image.png`, { maxBytes: 4 }), /larger than/);
    await assert.rejects(downloadUserUrl(`${base}/gzip`, { maxBytes: 40 }), /larger than/);
  });
});
