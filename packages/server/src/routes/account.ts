/**
 * /api/account — cloud account configuration. Mounted AFTER tenantAuth so
 * req.tenant is resolved. Today it owns the secret-alert webhook (Discord/Slack);
 * subscription lives under /api/billing, identity/teams under /api/teams.
 */
import { randomUUID } from 'node:crypto';
import express from 'express';
import { createLogger } from '@chat-recall/engine/core/logger.js';
import { createControlPlane } from '../imports.js';
import { sendWebhook } from '../util/webhook.js';

const router = express.Router();
const log = createLogger('account');
const ALERT_WEBHOOK_KEY = 'alert_webhook_url';
const ALERT_TEST_KEY = 'alert_webhook_test';

function tenantOf(req: express.Request, res: express.Response): string | null {
  const tenant = (req as express.Request & { tenant?: string }).tenant;
  if (!tenant) { res.status(401).json({ error: 'tenant required' }); return null; }
  return tenant;
}

// GET /api/account/alerts — current webhook destination for verified-secret alerts.
router.get('/alerts', async (req, res) => {
  const tenant = tenantOf(req, res); if (!tenant) return;
  const cp = await createControlPlane();
  try {
    res.json({ webhookUrl: (await cp.getTenantSetting(tenant, ALERT_WEBHOOK_KEY)) || '' });
  } finally { await cp.close(); }
});

// POST /api/account/alerts — set (or clear, with '') the webhook. https-only.
router.post('/alerts', express.json(), async (req, res) => {
  const tenant = tenantOf(req, res); if (!tenant) return;
  const url = typeof req.body?.webhookUrl === 'string' ? req.body.webhookUrl.trim() : '';
  if (url && !/^https:\/\//i.test(url)) {
    return res.status(400).json({ error: 'webhook URL must be https' });
  }
  const cp = await createControlPlane();
  try {
    await cp.setTenantSetting(tenant, ALERT_WEBHOOK_KEY, url);
    res.json({ webhookUrl: url });
  } finally { await cp.close(); }
});

/** The newest test of a workspace: one row, so a poll of any replica reads it. */
interface AlertTest { id: string; state: 'pending' | 'done'; ok?: boolean; status?: number; error?: string }

const TEST_MESSAGE = '✅ chat-recall test alert — your secret-leak alerts are wired up correctly.';

/** Send the probe and store its result. It runs after the answer, so it must not throw. */
async function runAlertTest(tenant: string, id: string, url: string): Promise<void> {
  try {
    const result = await sendWebhook(url, { content: TEST_MESSAGE, text: TEST_MESSAGE });
    const cp = await createControlPlane();
    try {
      // A slow probe that ends after a newer one started leaves the newer row alone.
      const raw = await cp.getTenantSetting(tenant, ALERT_TEST_KEY);
      if (!raw || (JSON.parse(raw) as AlertTest).id !== id) return;
      const done: AlertTest = { id, state: 'done', ...result };
      await cp.setTenantSetting(tenant, ALERT_TEST_KEY, JSON.stringify(done));
    } finally { await cp.close(); }
  } catch (err) {
    log.error({ err }, 'could not store the result of a test alert');
  }
}

// POST /api/account/alerts/test — send a probe to confirm the webhook works.
// The receiver is a server of the customer and can take up to 10 s, so the answer
// is 202 with an id, and the result is at GET /api/account/alerts/test/:id.
router.post('/alerts/test', express.json(), async (req, res) => {
  const tenant = tenantOf(req, res); if (!tenant) return;
  const id = randomUUID();
  const cp = await createControlPlane();
  let url: string;
  try {
    const provided = typeof req.body?.webhookUrl === 'string' ? req.body.webhookUrl.trim() : '';
    url = provided || (await cp.getTenantSetting(tenant, ALERT_WEBHOOK_KEY)) || '';
    if (!url) return res.status(400).json({ error: 'no webhook configured' });
    if (!/^https:\/\//i.test(url)) return res.status(400).json({ error: 'webhook URL must be https' });
    const pending: AlertTest = { id, state: 'pending' };
    await cp.setTenantSetting(tenant, ALERT_TEST_KEY, JSON.stringify(pending));
  } finally { await cp.close(); }
  res.status(202).json({ id, state: 'pending' });
  void runAlertTest(tenant, id, url);
});

// GET /api/account/alerts/test/:id — the result of a probe. A workspace
// keeps one result, so an older id reads that a newer test took its place.
router.get('/alerts/test/:id', async (req, res) => {
  const tenant = tenantOf(req, res); if (!tenant) return;
  const cp = await createControlPlane();
  try {
    const raw = await cp.getTenantSetting(tenant, ALERT_TEST_KEY);
    const test = raw ? JSON.parse(raw) as AlertTest : null;
    if (!test) return res.status(404).json({ error: 'no such test' });
    if (test.id !== req.params.id) {
      return res.json({ id: req.params.id, state: 'done', ok: false, error: 'a newer test took the place of this one' });
    }
    res.json(test);
  } finally { await cp.close(); }
});

export default router;
