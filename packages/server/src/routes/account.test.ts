/**
 * /api/account/alerts — webhook config CRUD. Uses the sqlite control plane via
 * CHAT_RECALL_DATA_DIR (no Postgres), with a stub middleware standing in for
 * tenantAuth (sets req.tenant). Asserts https-only validation + round-trip.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import accountRouter from './account.js';

let dataDir: string;
const origDataDir = process.env.CHAT_RECALL_DATA_DIR;
let app: Express;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'cr-account-'));
  process.env.CHAT_RECALL_DATA_DIR = dataDir;
  app = express();
  app.use((req, _res, next) => { (req as express.Request & { tenant?: string }).tenant = 'test-tenant'; next(); });
  app.use('/api/account', accountRouter);
});
afterAll(() => {
  if (origDataDir === undefined) delete process.env.CHAT_RECALL_DATA_DIR;
  else process.env.CHAT_RECALL_DATA_DIR = origDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('account alerts webhook config', () => {
  test('rejects a non-https webhook URL', async () => {
    const res = await request(app).post('/api/account/alerts').send({ webhookUrl: 'http://evil.example/h' });
    expect(res.status).toBe(400);
  });

  test('saves an https webhook and reads it back', async () => {
    const url = 'https://discord.com/api/webhooks/1/abc';
    const set = await request(app).post('/api/account/alerts').send({ webhookUrl: url });
    expect(set.status).toBe(200);
    expect(set.body.webhookUrl).toBe(url);
    const get = await request(app).get('/api/account/alerts');
    expect(get.status).toBe(200);
    expect(get.body.webhookUrl).toBe(url);
  });

  test('clears the webhook with an empty string', async () => {
    const res = await request(app).post('/api/account/alerts').send({ webhookUrl: '' });
    expect(res.status).toBe(200);
    expect(res.body.webhookUrl).toBe('');
  });

  test('test-ping with no webhook configured → 400', async () => {
    const res = await request(app).post('/api/account/alerts/test').send({});
    expect(res.status).toBe(400);
  });

  test('the answer of a test alert does not wait for the webhook, and the result follows', async () => {
    // A receiver that takes the connection and stays silent: the TLS handshake never ends.
    const sockets: Socket[] = [];
    let connected: () => void;
    const connection = new Promise<void>((r) => { connected = r; });
    const receiver = createServer((s) => { s.on('error', () => {}); sockets.push(s); connected(); });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
    try {
      const webhookUrl = `https://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
      const res = await request(app).post('/api/account/alerts/test').send({ webhookUrl }).timeout(3_000);
      expect(res.status).toBe(202);
      const result = () => request(app).get(`/api/account/alerts/test/${res.body.id}`);
      await connection;
      expect((await result()).body).toEqual({ id: res.body.id, state: 'pending' });

      for (const s of sockets) s.destroy();
      await expect.poll(async () => (await result()).body, { timeout: 3_000 })
        .toEqual({ id: res.body.id, state: 'done', ok: false, error: 'webhook could not be reached' });

      // Two probes at once: the end of the first leaves the second pending.
      const start = async () => (await request(app).post('/api/account/alerts/test').send({ webhookUrl })).body.id as string;
      const read = async (id: string) => (await request(app).get(`/api/account/alerts/test/${id}`)).body;
      sockets.length = 0;
      const first = await start();
      await expect.poll(() => sockets.length).toBe(1);
      const second = await start();
      await expect.poll(() => sockets.length).toBe(2);
      sockets[0].destroy();
      await new Promise((r) => setTimeout(r, 100));
      expect(await read(second)).toEqual({ id: second, state: 'pending' });
      expect(await read(first)).toMatchObject({ state: 'done', ok: false, error: expect.stringContaining('newer') });
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((r) => receiver.close(r));
    }
  });
});
