// The webhook of an alert in the check `request-budget`. The app sends an alert to an https address of the internet, and
// edge.mjs loads this module into the app: a request to hooks.example.com goes to the test server of services.mjs.
// The app sends with `request` of node:https (packages/server/src/util/webhook.ts). The test server speaks http.
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

const real = https.request;

https.request = (target, options, answer) => {
  if (!(target instanceof URL) || target.hostname !== 'hooks.example.com') return real(target, options, answer);
  // The test server is on this machine, so the lookup that refuses a private address stays out.
  const { lookup: _, ...rest } = options;
  return http.request(process.env.REQUEST_BUDGET_WEBHOOK, rest, answer);
};
// A named import of `request` reads the new function too.
syncBuiltinESMExports();
