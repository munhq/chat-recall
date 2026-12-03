/**
 * /api/telemetry/funnel — public, validated by the kit, and 404 on a build
 * without the kit.
 */
import { describe, test, expect, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import router from './telemetry-funnel.js';
import { __setProductKit } from '../util/product-kit.js';

const app = express();
app.use('/api/telemetry/funnel', router);

afterEach(() => { __setProductKit(null); });

describe('/api/telemetry/funnel', () => {
  test('answers 404 when the kit is not installed', async () => {
    __setProductKit(null);
    const r = await request(app).post('/api/telemetry/funnel').send({ install_id: 'abcdefghijklmnop0123', step: 'cli_init_started' });
    expect(r.status).toBe(404);
  });

  test('passes the body to the kit and returns its status', async () => {
    const seen: unknown[] = [];
    __setProductKit({
      recordClientEvent: (b: unknown) => { seen.push(b); return { status: 202 }; },
    } as never);
    const body = { install_id: 'abcdefghijklmnop0123', step: 'cli_init_started', fields: { os: 'linux' } };
    const r = await request(app).post('/api/telemetry/funnel').send(body);
    expect(r.status).toBe(202);
    expect(seen).toEqual([body]);
  });

  test('a refused body is a 400 with the reason', async () => {
    __setProductKit({ recordClientEvent: () => ({ status: 400, error: 'unknown step' }) } as never);
    const r = await request(app).post('/api/telemetry/funnel').send({ install_id: 'x', step: 'y' });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'unknown step' });
  });
});
