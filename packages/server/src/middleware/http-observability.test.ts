/**
 * The name of the server span is the only label the speed rule has for a route.
 *
 * The tests run the real HTTP instrumentation around a real server, because the
 * instrumentation also names the span and ends it when the response closes.
 */
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { SpanKind } from '@opentelemetry/api';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { node, tracing } from '@opentelemetry/sdk-node';
import express from 'express';
import { httpObservability } from './http-observability.js';
import conversationsRouter from '../routes/conversations.js';
import { httpRequestsTotal } from '../metrics/registry.js';

const exporter = new tracing.InMemorySpanExporter();
const provider = new node.NodeTracerProvider({
  spanProcessors: [new tracing.SimpleSpanProcessor(exporter)],
});
const instrumentation = new HttpInstrumentation();
// The constructor enables the instrumentation, which patches `http` at the next `require`.
const http = createRequire(import.meta.url)('node:http') as typeof import('node:http');

let server: Server;
let port: number;
let slowStarted: () => void = () => {};

beforeAll(async () => {
  provider.register();
  instrumentation.setTracerProvider(provider);

  const app = express();
  app.use(httpObservability);
  const router = express.Router();
  router.get('/', (_req, res) => { res.json([]); });
  router.get('/:id', (_req, res) => { res.json({ ok: true }); });
  router.post('/:id/messages', (_req, res) => { res.status(201).json({ ok: true }); });
  router.get('/:id/wait', () => { slowStarted(); });
  app.use('/api/conversations', router);
  app.use('/api/real-conversations', conversationsRouter);

  server = http.createServer(app);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  port = (server.address() as AddressInfo).port;
});

afterEach(() => {
  exporter.reset();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
  instrumentation.disable();
  await provider.shutdown();
});

/** The response of the server closes after the client has the body, so wait for the export. */
async function serverSpan() {
  return vi.waitFor(() => {
    const spans = exporter.getFinishedSpans().filter((s) => s.kind === SpanKind.SERVER);
    expect(spans).toHaveLength(1);
    return spans[0];
  });
}

async function request(method: string, path: string): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method });
  await res.arrayBuffer();
}

describe('the name of the server span', () => {
  test('a request gives a span with the method and the route template', async () => {
    await request('GET', '/api/conversations/');
    const span = await serverSpan();
    expect(span.name).toBe('GET /api/conversations/');
    expect(span.attributes['http.route']).toBe('/api/conversations/');
  });

  test.each([
    ['GET', '/api/conversations/3f2a9c1e?q=private+text', 'GET /api/conversations/:id'],
    ['POST', '/api/conversations/3f2a9c1e/messages', 'POST /api/conversations/:id/messages'],
  ])('%s %s has no id and no search text in its name', async (method, path, name) => {
    await request(method, path);
    const span = await serverSpan();
    expect(span.name).toBe(name);
    expect(`${method} ${span.attributes['http.route']}`).toBe(name);
  });

  test('a request with no route is unmatched', async () => {
    await request('GET', '/no-such-page/3f2a9c1e');
    const span = await serverSpan();
    expect(span.name).toBe('GET unmatched');
    expect(span.attributes['http.route']).toBe('unmatched');
  });

  test('the raw transcript that server mode refuses has no id in its name', async () => {
    vi.stubEnv('CHAT_RECALL_SERVER_MODE', 'server');
    await request('GET', '/api/real-conversations/3f2a9c1e/raw');
    const span = await serverSpan();
    expect(span.attributes['http.response.status_code'] ?? span.attributes['http.status_code']).toBe(501);
    expect(span.name).toBe('GET /api/real-conversations/:id/raw');
  });

  test('a client that hangs up before the answer leaves a span with the route', async () => {
    const started = new Promise<void>((resolve) => { slowStarted = resolve; });
    const abort = new AbortController();
    const pending = fetch(`http://127.0.0.1:${port}/api/conversations/3f2a9c1e/wait`, { signal: abort.signal });
    const refused = expect(pending).rejects.toThrow();
    await started;
    abort.abort();
    await refused;
    expect((await serverSpan()).name).toBe('GET /api/conversations/:id/wait');
  });

  test('the span and the metric have the same route', async () => {
    httpRequestsTotal.reset();
    await request('GET', '/api/conversations/3f2a9c1e');
    const span = await serverSpan();
    const { values } = await httpRequestsTotal.get();
    expect(values.map((v) => v.labels.route)).toEqual([span.attributes['http.route']]);
  });
});
