/**
 * HTTP observability — one middleware that both logs and meters every request.
 *
 * Replaces the old entry-only `console.log('[ts] METHOD PATH')`. On response
 * finish it:
 *   - records the Prometheus duration histogram + request counter + in-flight
 *     gauge, labelled by method / route-template / status (RED metrics), and
 *   - emits one structured log line at a level derived from the status
 *     (5xx→error, 4xx→warn, else info), carrying the reqId/tenant from the
 *     request context automatically, and
 *   - names the server span `<method> <route template>`, with the label of the
 *     metric, so a slow route shows in the traces.
 *
 * `/health` and `/metrics` are skipped: probes and scrapes fire constantly and
 * would drown the logs and bloat metric cardinality with self-referential series.
 */
import type { Request, Response, NextFunction } from 'express';
import { createLogger } from '@chat-recall/engine/core/logger.js';
import { context, trace, type Span } from '@opentelemetry/api';
import { core } from '@opentelemetry/sdk-node';
import {
  httpRequestDuration, httpRequestsTotal, httpRequestsInFlight,
} from '../metrics/registry.js';
import { trackOpenRequest } from './open-requests.js';

const log = createLogger('http');

function isSkipped(path: string): boolean {
  return path === '/health' || path === '/metrics' || path.startsWith('/metrics/');
}

/**
 * The express route template for stable, low-cardinality labels:
 * mount path + matched route path (e.g. `/api/conversations` + `/:id`). Requests
 * that matched no route (404s, static SPA fallback) collapse to `unmatched` so a
 * crawler can't explode the series count with one-off URLs.
 */
function routeLabel(req: Request): string {
  const base = req.baseUrl || '';
  const path = (req.route && (req.route as any).path) || '';
  const label = `${base}${path}`;
  return label || 'unmatched';
}

/**
 * Returns a function that names the server span of the current request.
 *
 * The HTTP instrumentation keeps the server span in the RPC metadata of the
 * context. When the response closes, it writes `metadata.route` to `http.route`
 * and to the name of the span, so the route goes into the metadata and onto the
 * span, and both writers give one name.
 */
function serverSpanNamer(method: string): (route: string) => void {
  const active = context.active();
  const metadata = core.getRPCMetadata(active);
  const span: Span | undefined = metadata?.span ?? trace.getSpan(active);
  return (route) => {
    if (metadata) metadata.route = route;
    span?.setAttribute('http.route', route);
    span?.updateName(`${method} ${route}`);
  };
}

export function httpObservability(req: Request, res: Response, next: NextFunction): void {
  if (isSkipped(req.path)) return next();

  trackOpenRequest(req, res);
  const start = process.hrtime.bigint();
  httpRequestsInFlight.inc();
  const nameServerSpan = serverSpanNamer(req.method);

  let done = false;
  const finalize = () => {
    if (done) return;
    done = true;
    const durSec = Number(process.hrtime.bigint() - start) / 1e9;
    const status = res.statusCode;
    const labels = { method: req.method, route: routeLabel(req), status: String(status) };

    httpRequestsInFlight.dec();
    httpRequestDuration.observe(labels, durSec);
    httpRequestsTotal.inc(labels);
    nameServerSpan(labels.route);

    /* trace_id, spelled exactly that way.
     *
     * MONITORING.md line 68: "A request-scoped line carries
     * `"trace_id":"<32 hex>"`. Grafana's Loki datasource matches exactly
     * that, and it is the only thing that turns a log line into a trace." It
     * then lists chat-recall as already having the field. It did not — a
     * production line carried method, route, status, durationMs, length and
     * reqId, and nothing a trace could be found by.
     *
     * Undefined when no span is active, which is every request while
     * OTEL_EXPORTER_OTLP_ENDPOINT is unset, and every request the sampler
     * dropped. pino omits an undefined field rather than writing a null, so a
     * line either carries a usable id or does not mention it. */
    const ctx = trace.getActiveSpan()?.spanContext();
    const payload = {
      method: req.method,
      route: labels.route,
      status,
      durationMs: Math.round(durSec * 1000),
      length: res.getHeader('content-length'),
      trace_id: ctx?.traceId,
      span_id: ctx?.spanId,
    };
    if (status >= 500) log.error(payload, 'request failed');
    else if (status >= 400) log.warn(payload, 'request rejected');
    else log.info(payload, 'request');
  };

  // `finish` = response fully flushed; `close` = client hung up mid-flight.
  res.on('finish', finalize);
  // The HTTP instrumentation ends the span in its own `close` listener, which it
  // registers before this middleware runs. A name has no effect on an ended span,
  // so this listener goes to the front.
  res.prependListener('close', finalize);
  next();
}
