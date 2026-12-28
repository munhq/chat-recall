// The webhook of an alert in the check `request-budget`. The app sends an alert to an https address of the internet, and
// edge.mjs loads this module into the app: a request to hooks.example.com goes to the test server of services.mjs.
const real = globalThis.fetch;

globalThis.fetch = (input, init) =>
  String(input?.url ?? input).startsWith('https://hooks.example.com/') ? real(process.env.REQUEST_BUDGET_WEBHOOK, init) : real(input, init);
