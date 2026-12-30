/**
 * A webhook address is input of a customer, so the cloud edition must open no
 * connection to an address inside its own network. Each case is silent when it
 * breaks: the request succeeds and nothing on the server shows it.
 */
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createServer, type AddressInfo, type Server } from 'node:net';
import type { LookupAddress } from 'node:dns';
import { isPublicAddress, PRIVATE_WEBHOOK_MESSAGE, publicLookup, sendWebhook } from './webhook.js';

let receiver: Server;
let port: number;
let connections: number;
const prevEdition = process.env.CHAT_RECALL_EDITION;

beforeEach(async () => {
  connections = 0;
  receiver = createServer((s) => { connections++; s.on('error', () => {}); s.destroy(); });
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  port = (receiver.address() as AddressInfo).port;
});
afterEach(async () => {
  if (prevEdition === undefined) delete process.env.CHAT_RECALL_EDITION;
  else process.env.CHAT_RECALL_EDITION = prevEdition;
  await new Promise((r) => receiver.close(r));
});

describe('isPublicAddress', () => {
  test.each(['1.1.1.1', '162.159.128.233', '172.32.0.1', '2606:4700::6810:84e5'])('%s is public', (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  });
  test.each([
    '0.0.0.0', '10.42.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '224.0.0.1',
    '255.255.255.255', '::', '::1', '::ffff:10.0.0.1', '64:ff9b::a00:1', 'fd00::1', 'fe80::1', '2002:a00:1::', 'example.com',
  ])('%s is not public', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });
});

describe('sendWebhook', () => {
  test.each(['127.0.0.1', 'localhost', '[::ffff:127.0.0.1]', '2130706433'])('the cloud edition opens no connection to %s', async (host) => {
    process.env.CHAT_RECALL_EDITION = 'cloud';
    expect(await sendWebhook(`https://${host}:${port}/`, {})).toEqual({ ok: false, error: PRIVATE_WEBHOOK_MESSAGE });
    expect(connections).toBe(0);
  });

  test('a self-hosted server may post to its own network', async () => {
    delete process.env.CHAT_RECALL_EDITION;
    expect(await sendWebhook(`https://127.0.0.1:${port}/`, {})).toEqual({ ok: false, error: 'webhook could not be reached' });
    expect(connections).toBe(1);
  });

  test('a silent receiver ends at the time limit', async () => {
    delete process.env.CHAT_RECALL_EDITION;
    receiver.removeAllListeners('connection');
    const open: Array<{ destroy(): void }> = [];
    receiver.on('connection', (s) => { s.on('error', () => {}); open.push(s); });
    expect(await sendWebhook(`https://127.0.0.1:${port}/`, {}, 100)).toEqual({ ok: false, error: 'webhook did not answer in time' });
    for (const s of open) s.destroy();
  });
});

describe('publicLookup', () => {
  const run = (addresses: LookupAddress[]) => new Promise<{ err: Error | null; address: unknown }>((resolve) => {
    publicLookup(async () => addresses)('hooks.example.com', { all: true }, (err, address) => resolve({ err, address }));
  });

  test('a host with one private address among public ones is refused', async () => {
    const { err } = await run([{ address: '1.1.1.1', family: 4 }, { address: '10.0.0.1', family: 4 }]);
    expect(err?.message).toBe(PRIVATE_WEBHOOK_MESSAGE);
  });

  test('a public host connects to the addresses that were checked', async () => {
    const addresses = [{ address: '1.1.1.1', family: 4 }];
    expect(await run(addresses)).toEqual({ err: null, address: addresses });
  });
});
