/**
 * The one place that sends a request to a webhook address that a customer typed.
 *
 * The address is input from outside, so the request must not become a way to
 * reach the network of this server. On the cloud edition a host that resolves to
 * a private, loopback, link-local or reserved address is refused. The check runs
 * in the `lookup` of the connection, so the address that is checked is the
 * address that is connected to. A redirect is an answer: it is never followed.
 *
 * A self-hosted server may post to a receiver on its own network.
 */
import { request } from 'node:https';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { edition } from './mode.js';
import ranges from './reserved-ranges.json' with { type: 'json' };

export const WEBHOOK_TIMEOUT_MS = 10_000;

export const PRIVATE_WEBHOOK_MESSAGE = 'webhook host must have a public address';

/** The ranges that are not public, from the registries that reserved-ranges.json names. */
const reserved = new BlockList();
for (const family of ['ipv4', 'ipv6'] as const) {
  for (const { range } of ranges[family]) {
    const [net, prefix] = range.split('/');
    reserved.addSubnet(net, Number(prefix), family);
  }
}
/** Public IPv6 unicast is 2000::/3, so every other IPv6 address is refused with no list. */
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

/** Is this IP literal a public unicast address? */
export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !reserved.check(ip, 'ipv4');
  if (family === 6) return globalV6.check(ip, 'ipv6') && !reserved.check(ip, 'ipv6');
  return false;
}

export type Resolver = (host: string) => Promise<LookupAddress[]>;

const systemResolver: Resolver = (host) => new Promise((resolve, reject) => {
  dnsLookup(host, { all: true }, (err, addresses) => (err ? reject(err) : resolve(addresses)));
});

/**
 * A `lookup` for a connection that fails when any address of the host is not
 * public. Exported for its test.
 */
export function publicLookup(resolver: Resolver = systemResolver): LookupFunction {
  return (host, options, callback) => {
    resolver(host).then((addresses) => {
      if (addresses.length === 0 || !addresses.every((a) => isPublicAddress(a.address))) {
        callback(new Error(PRIVATE_WEBHOOK_MESSAGE), '', 0);
        return;
      }
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    }, (err) => callback(err, '', 0));
  };
}

export interface WebhookResult { ok: boolean; status?: number; error?: string }

/** Send one JSON body to a webhook. It never throws: a failure is a result. */
export function sendWebhook(url: string, body: unknown, timeoutMs = WEBHOOK_TIMEOUT_MS): Promise<WebhookResult> {
  return new Promise((resolve) => {
    let target: URL;
    try { target = new URL(url); } catch { resolve({ ok: false, error: 'webhook URL is not valid' }); return; }
    if (target.protocol !== 'https:') { resolve({ ok: false, error: 'webhook URL must be https' }); return; }

    const publicOnly = edition() === 'cloud';
    // A connection to an IP literal does no lookup, so the literal is checked here.
    const literal = target.hostname.replace(/^\[|\]$/g, '');
    if (publicOnly && isIP(literal) && !isPublicAddress(literal)) {
      resolve({ ok: false, error: PRIVATE_WEBHOOK_MESSAGE });
      return;
    }

    const payload = Buffer.from(JSON.stringify(body));
    const signal = AbortSignal.timeout(timeoutMs);
    const req = request(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': payload.length },
      signal,
      ...(publicOnly ? { lookup: publicLookup() } : {}),
    }, (res) => {
      const status = res.statusCode ?? 0;
      res.on('error', () => {});
      res.destroy();   // the status is the whole answer
      resolve({ ok: status >= 200 && status < 300, status });
    });
    req.on('error', (err) => {
      const error = signal.aborted ? 'webhook did not answer in time'
        : err.message === PRIVATE_WEBHOOK_MESSAGE ? PRIVATE_WEBHOOK_MESSAGE
        : 'webhook could not be reached';
      resolve({ ok: false, error });
    });
    req.end(payload);
  });
}
