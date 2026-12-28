// The other servers that the app calls: Stripe, the model that writes the summaries, the object storage of
// the archives, and the webhook of an alert. Each
// answer has the fields that the app reads, and `countedServer` of the check counts each request.
export const PRICE = 'price_team_month';
const MONTH_S = 30 * 86_400;

const price = { id: PRICE, object: 'price', unit_amount: 1900, currency: 'eur', active: true, recurring: { interval: 'month', interval_count: 1 }, product: { id: 'prod_1', object: 'product', name: 'Team' } };

/** The subscription that the webhook tells the app about. */
export const subscription = (tenant) => ({
  id: 'sub_1', object: 'subscription', status: 'active', customer: 'cus_1',
  metadata: { tenant, plan: 'enterprise' },
  items: { object: 'list', data: [{ id: 'si_1', object: 'subscription_item', price, quantity: 50, current_period_end: Math.floor(Date.now() / 1000) + MONTH_S }] },
});

const ANSWERS = {
  'POST /v1/chat/completions': { choices: [{ message: { role: 'assistant', content: '**Request:** Change the map. **What was done:** The map has a new form.' } }] },
  [`GET /v1/prices/${PRICE}`]: price,
  'GET /v1/subscriptions/sub_licence_1': { id: 'sub_licence_1', object: 'subscription', status: 'active' },
  'POST /v1/checkout/sessions': { id: 'cs_1', object: 'checkout.session', url: 'https://checkout.example.com/cs_1' },
  'POST /v1/billing_portal/sessions': { id: 'bps_1', object: 'billing_portal.session', url: 'https://portal.example.com/bps_1' },
};

/** A checkout names its subscription. The one of a checkout that is new has no licence yet. */
const checkout = (id) => ({ id, object: 'checkout.session', subscription: id.endsWith('_pending') ? 'sub_new' : 'sub_licence_1' });

const stored = new Map();

/** The object storage: it keeps each object, and says that an archive has the announced size. */
function objects(req, url, body, res) {
  if (req.method === 'PUT') stored.set(url.pathname, body);
  if (req.method === 'GET') return stored.has(url.pathname) ? res.writeHead(200).end(stored.get(url.pathname)) : res.writeHead(404).end();
  if (req.method === 'HEAD') return res.writeHead(200, { 'content-length': 10_000 }).end();
  const start = req.method === 'POST' && url.searchParams.has('uploads');
  return res.writeHead(200, { 'content-type': 'application/xml' }).end(start ? '<R><UploadId>upload-new</UploadId></R>' : '<R></R>');
}

export async function services(req, res) {
  const body = Buffer.concat(await req.toArray());
  const url = new URL(req.url, 'http://services');
  if (url.pathname.startsWith('/archives/')) return objects(req, url, body, res);
  if (url.pathname === '/webhook') return res.writeHead(204).end();
  const what = `${req.method} ${url.pathname}`;
  const opened = /^GET \/v1\/checkout\/sessions\/(\w+)$/.exec(what);
  if (opened) ANSWERS[what] = checkout(opened[1]);
  const answer = ANSWERS[what] ?? { error: { type: 'invalid_request_error', message: `the test server of Stripe has no answer for ${what}` } };
  res.writeHead(ANSWERS[what] ? 200 : 400, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
}
