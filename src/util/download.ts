/**
 * Downloads of CALLER-supplied URLs (reference images, media inputs). A tool argument may come
 * from a prompt-injected model, so a URL must not reach this machine or its network, and a
 * response must not be buffered without limit. `node:http` rather than `fetch`: its `lookup` hook
 * checks the very address being connected to, so DNS rebinding cannot swap it after the check.
 * `AIR_ALLOW_PRIVATE_URLS=1` allows private addresses (a local image server).
 */
import { lookup } from 'node:dns';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { pipeline, type Readable, type Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DECODERS: Record<string, () => Transform> = { gzip: createGunzip, 'x-gzip': createGunzip, deflate: createInflate, br: createBrotliDecompress };

/** Loopback, private, link-local, shared, reserved, multicast and tunnelling ranges. */
const PRIVATE_SUBNETS =
  '0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.168.0.0/16 ' +
  '198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4 ' +
  '::/96 64:ff9b::/96 64:ff9b:1::/48 100::/64 2001::/32 2001:db8::/32 2002::/16 fc00::/7 fe80::/10 fec0::/10 ff00::/8';

const privateRanges = new BlockList();
for (const subnet of PRIVATE_SUBNETS.split(' ')) {
  const [address, prefix] = subnet.split('/') as [string, string];
  privateRanges.addSubnet(address, Number(prefix), isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

/** True for anything that is not a public unicast address (an IPv4-mapped IPv6 follows its IPv4). */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  return family === 0 || privateRanges.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

const privateRefusal = (host: string): Error =>
  new Error(`${host} is a private or local address, which is not fetched (set AIR_ALLOW_PRIVATE_URLS=1 to allow it)`);

/** DNS lookup that fails when any answer is private. */
const publicLookup: LookupFunction = (host, options, callback) => {
  lookup(host, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '', 4);
    if (addresses.some((a) => isPrivateAddress(a.address))) return callback(privateRefusal(host), '', 4);
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};

/** One GET, without following redirects. */
function get(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`unsupported URL scheme ${url.protocol}`);
  const restricted = process.env['AIR_ALLOW_PRIVATE_URLS'] !== '1';
  // A literal address never reaches `lookup`, so it is checked here.
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (restricted && isIP(host) && isPrivateAddress(host)) throw privateRefusal(host);
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const options = {
    agent: false as const, // a pooled socket would skip the lookup
    signal,
    headers: { 'user-agent': 'ai-image-router-mcp', accept: '*/*', 'accept-encoding': 'gzip, deflate, br' },
    ...(restricted ? { lookup: publicLookup } : {}),
  };
  return new Promise((resolve, reject) => {
    send(url, options, resolve).on('error', reject).end();
  });
}

/** GET following up to {@link MAX_REDIRECTS} redirects, each hop checked like the first. */
async function getFollowing(start: string, signal: AbortSignal): Promise<IncomingMessage> {
  let url = new URL(start);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await get(url, signal);
    const location = res.headers.location;
    if (!REDIRECT_STATUSES.has(res.statusCode ?? 0) || !location) return res;
    res.destroy();
    url = new URL(location, url);
  }
  throw new Error(`too many redirects (more than ${MAX_REDIRECTS})`);
}

/** The decoded body, refused past `maxBytes` whether declared, sent, or only reached on decompression. */
async function readBody(res: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const tooLarge = (): Error => {
    res.destroy();
    return new Error(`download is larger than ${Math.round(maxBytes / (1024 * 1024))} MB`);
  };
  if (Number(res.headers['content-length']) > maxBytes) throw tooLarge();
  const decoder = DECODERS[res.headers['content-encoding'] ?? '']?.();
  // The callback is required; errors reach the loop below through the decoder.
  const source: Readable = decoder ? pipeline(res, decoder, () => {}) : res;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of source as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export interface DownloadOptions {
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface Download {
  status: number;
  /** Empty for a non-2xx status. */
  bytes: Buffer;
  contentType: string;
}

/** Download a caller-supplied http(s) URL. Throws on a private address, a size or time limit, or a network error. */
export async function downloadUserUrl(url: string, opts: DownloadOptions = {}): Promise<Download> {
  const { maxBytes = 50 * 1024 * 1024, timeoutMs = 60_000, signal } = opts;
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const res = await getFollowing(url, combined);
    const status = res.statusCode ?? 0;
    const contentType = (res.headers['content-type'] ?? '').split(';')[0]!.trim();
    if (status < 200 || status >= 300) {
      res.destroy();
      return { status, bytes: Buffer.alloc(0), contentType };
    }
    return { status, bytes: await readBody(res, maxBytes), contentType };
  } catch (err) {
    if (timeout.aborted) throw new Error(`download timed out after ${Math.round(timeoutMs / 1000)}s`);
    throw err;
  }
}
