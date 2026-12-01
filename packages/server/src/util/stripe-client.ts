/**
 * The options of every Stripe client of the server.
 *
 * STRIPE_API_BASE points the client at another API server with the same routes:
 * the Stripe twin of @munhq/twins in the e2e tests. Unset, the SDK uses
 * api.stripe.com. @munhq/billing reads the same variable.
 */
import type Stripe from 'stripe';

/** The second argument of the Stripe constructor. */
type StripeOptions = NonNullable<ConstructorParameters<typeof Stripe>[1]>;

export function stripeOptions(env: Record<string, string | undefined> = process.env): StripeOptions {
  if (!env.STRIPE_API_BASE) return {};
  const u = new URL(env.STRIPE_API_BASE);
  const protocol = u.protocol === 'http:' ? 'http' : 'https';
  return { host: u.hostname, port: Number(u.port || (protocol === 'http' ? 80 : 443)), protocol };
}
