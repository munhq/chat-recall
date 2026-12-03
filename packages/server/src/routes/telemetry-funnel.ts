/**
 * The setup steps of `chat-recall init`, sent before any login.
 *
 * Public on purpose: these steps happen before the person has an account, so
 * there is no session to check. The body is `{ install_id, step, fields }`, and
 * `recordClientEvent` of `@munhq/product-kit` validates it against the kit's
 * step catalog, keeps only the catalog's count and short-text fields, and
 * records at most one row per installation, step and day.
 *
 * A build without the kit (the public self-host image) answers 404, and the CLI
 * ignores every answer.
 */
import express from 'express';
import { productKit } from '../util/product-kit.js';

const router = express.Router();

router.post('/', express.json({ limit: '4kb' }), (req, res) => {
  const kit = productKit() as (ReturnType<typeof productKit> & {
    recordClientEvent?: (body: unknown) => { status: number; error?: string };
  }) | null;
  if (!kit?.recordClientEvent) return res.status(404).json({ error: 'not measured on this server' });
  const r = kit.recordClientEvent(req.body);
  return res.status(r.status).json(r.error ? { error: r.error } : { ok: true });
});

export default router;
