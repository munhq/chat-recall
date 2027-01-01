/**
 * GET /api/report/v1/<question>: the report API for the dashboard of the operator.
 *
 * The answers cross workspaces, so no session and no API key of a customer opens them. Each request carries the bearer
 * REPORT_TOKEN, and `reportHandler` answers 404 for a request without it, and on a server with no REPORT_TOKEN.
 */
import { createLogger } from '@chat-recall/engine/core/logger.js';
import { reportHandler } from '@munhq/product-kit/report';
import express from 'express';
import { reportAnswers } from '../data/report.js';

const log = createLogger('report');
const router = express.Router();

router.use(async (req, res) => {
  const answer = reportHandler(reportAnswers(), { logger: { error: (message, err) => log.error({ err }, message) } });
  const reply = await answer(new Request(new URL(req.originalUrl, 'http://report'), {
    method: req.method, headers: { authorization: req.headers.authorization ?? '' },
  }));
  res.status(reply.status).set(Object.fromEntries(reply.headers)).send(await reply.text());
});

export default router;
