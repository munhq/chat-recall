/**
 * The billing journey of a user, end to end, against the Stripe twin of @munhq/twins (munhq/desk#264).
 *
 * Nothing here is mocked: the routes are the real routers, the Stripe client is the real SDK, the webhooks carry real
 * signatures, and the control plane is the real store. The twin is a stateful Stripe with the routes of the API, so the
 * test drives the product the way a user and Stripe do: make a team, start a checkout, pay, and read the account.
 * The only change in the product is its base URL, STRIPE_API_BASE (util/stripe-client.ts).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import Stripe from 'stripe';
import { startTwins, type Twins } from '@munhq/twins';

let twins: Twins;
let server: Server;
let base = '';
let stripe: Stripe;

// One owner per run. The control plane of a runner keeps the teams of earlier
// runs, and a second team of the same owner makes /api/billing answer 400
// "multiple teams — pass the x-team header", which failed all five cases.
const USER = `e2e-billing-owner-${randomUUID().slice(0, 8)}`;

async function api(method: string, path: string, body?: unknown, user = USER): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'x-dev-user': user, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

beforeAll(async () => {
  twins = await startTwins({
    stripe: {
      products: [{ id: 'chat-recall-team', name: 'chat-recall Team' }],
      prices: [{ product: 'chat-recall-team', unit_amount: 1500, currency: 'eur', recurring: { interval: 'month' }, lookup_key: 'chat-recall:team:month' }],
    },
  });
  stripe = new Stripe(twins.stripe.secretKey, {
    host: new URL(twins.stripe.apiBase).hostname, port: Number(new URL(twins.stripe.apiBase).port), protocol: 'http', maxNetworkRetries: 0,
  });
  const price = (await stripe.prices.list({ lookup_keys: ['chat-recall:team:month'] })).data[0] as Stripe.Price;
  Object.assign(process.env, {
    STRIPE_API_BASE: twins.env.STRIPE_API_BASE,
    STRIPE_SECRET_KEY: twins.env.STRIPE_SECRET_KEY,
    STRIPE_WEBHOOK_SECRET: twins.env.STRIPE_WEBHOOK_SECRET,
    STRIPE_PRICE_ID: price.id,
    AUTH_DEV_USER: '1',
  });

  // The same mount order as server.ts: the webhook keeps its raw body, every other route gets JSON.
  const { default: billingRouter } = await import('../routes/billing.js');
  const { default: teamsRouter } = await import('../routes/teams.js');
  const app = express();
  app.use((req, res, next) => (req.path === '/api/billing/webhook' ? next() : express.json({ limit: '100kb' })(req, res, next)));
  app.use('/api', teamsRouter);
  app.use('/api/billing', billingRouter);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.PUBLIC_URL = base;
  await twins.stripe.webhook(`${base}/api/billing/webhook`);
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await twins.stop();
});

describe('billing, end to end against the Stripe twin', () => {
  let tenant = '';
  let subscriptionId = '';

  test('a new team starts on the no-card trial', async () => {
    const team = await api('POST', '/api/teams', { name: 'E2E Billing' });
    expect(team.status).toBe(200);
    tenant = team.json.slug;
    const account = await api('GET', '/api/billing');
    expect(account.status).toBe(200);
    expect(account.json.status).toBe('trialing');
    expect(account.json.hasSubscription).toBe(false);
  });

  test('a paid checkout makes the team a subscriber through the signed webhooks', async () => {
    const checkout = await api('POST', '/api/billing/checkout', {});
    expect(checkout.status).toBe(200);
    const sessionId = new URL(checkout.json.url).pathname.split('/').pop() as string;

    // What the product asked Stripe for: the tenant and the product tag on the session and on the subscription.
    const asked = await stripe.checkout.sessions.retrieve(sessionId);
    expect(asked.client_reference_id).toBe(tenant);
    expect(asked.metadata).toMatchObject({ tenant, product: 'chat-recall' });

    const paid = await twins.stripe.completeCheckout(sessionId, { email: `${USER}@dev.local` });
    expect(paid.deliveries.map((d) => [d.type, d.status])).toEqual([
      ['customer.created', 200],
      ['customer.subscription.created', 200],
      ['checkout.session.completed', 200],
    ]);
    subscriptionId = paid.session.subscription;

    const account = await api('GET', '/api/billing');
    expect(account.json.hasSubscription).toBe(true);
    expect(account.json.entitled).toBe(true);
    // The checkout inherits the end of the no-card trial, so the subscription is still trialing.
    expect(account.json.status).toBe('trialing');
  });

  test('a webhook with a wrong signature is refused and changes nothing', async () => {
    const res = await fetch(`${base}/api/billing/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=00' },
      body: JSON.stringify({ type: 'customer.subscription.deleted', data: { object: { id: subscriptionId } } }),
    });
    expect(res.status).toBe(400);
    expect((await api('GET', '/api/billing')).json.entitled).toBe(true);
  });

  test('the same event delivered twice leaves the same account', async () => {
    const before = (await api('GET', '/api/billing')).json;
    const state = await twins.state();
    const created = state.stripe.events.find((e: any) => e.type === 'customer.subscription.created');
    const again = await twins.stripe.redeliver(created.id);
    expect(again.deliveries[0]?.status).toBe(200);
    expect((await api('GET', '/api/billing')).json).toEqual(before);
  });

  test('a canceled subscription ends the entitlement', async () => {
    await stripe.subscriptions.cancel(subscriptionId);
    // The twin delivers the event after its answer, as Stripe does; read the account after the delivery.
    const state = await twins.state();
    expect(state.stripe.events.at(-1).type).toBe('customer.subscription.deleted');
    const delivered = state.stripe.deliveries.filter((d: any) => d.type === 'customer.subscription.deleted');
    expect(delivered.map((d: any) => d.status)).toEqual([200]);
    const account = await api('GET', '/api/billing');
    expect(account.json.status).toBe('canceled');
  });
});
