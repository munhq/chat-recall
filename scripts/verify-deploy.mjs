#!/usr/bin/env node
/**
 * Is the live server running the image of a landing?
 *
 * The cloud image has the landing's revision in the variable `BUILD_STAMP`, and
 * the server answers that stamp on `/health` as `build` — but only to a request
 * that proves it is the operator. The operator door has two shapes: the admin
 * key on a self-host box, the session of an operator account on the hosted
 * service (see scripts/lib/operator-session.mjs). The landing record of desk
 * names the revision and whether the cloud promotion went out. This script
 * reads both and compares the stamp with the landing's revision, so "the pods
 * run the cloud image of the landing" is a command with an exit code, not a
 * memory of a kubectl session.
 *
 *   ADMIN_KEY=… node scripts/verify-deploy.mjs --landing 1152
 *   OPERATOR_EMAIL=… OPERATOR_PASSWORD=… node scripts/verify-deploy.mjs --landing 1152
 *   OPERATOR_TOKEN=… node scripts/verify-deploy.mjs --landing 1152
 *   node scripts/verify-deploy.mjs --landing 1152   (hosted with Turnstile: prints a link to approve)
 *
 * Options:
 *   --landing <seq>   read the revision and the cloud image from `desk runs landing <seq>`
 *   --expect <sha>    compare with this revision instead of a landing (a staging box)
 *   --server <url>    override SERVER
 *   --wait <seconds>  keep asking until the stamp matches (a roll takes about 2 min)
 *
 * Exit code 0 means the live stamp is the revision of the landing and the
 * landing promoted its cloud image. Anything else is a 1, with the reason.
 */
import { execFileSync } from 'node:child_process';
import { operatorSession } from './lib/operator-session.mjs';

const args = process.argv.slice(2);
function opt(name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = args[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const server = String(opt('server', process.env.SERVER || 'https://chatrecall.dev')).replace(/\/+$/, '');
const landingSeq = opt('landing', null);
const waitSeconds = Number(opt('wait', '0')) || 0;
let expect = opt('expect', null);

const fail = (msg) => {
  console.error(`not the landing image: ${msg}`);
  process.exit(1);
};

let operator;
try {
  operator = await operatorSession({
    server,
    adminKey: process.env.ADMIN_KEY,
    email: process.env.OPERATOR_EMAIL,
    password: process.env.OPERATOR_PASSWORD,
    token: process.env.OPERATOR_TOKEN,
  });
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}
console.log(`operator: ${operator.note}`);

/** The landing record of desk: its revision, cloud image digest and promotion. */
function readLanding(seq) {
  let raw;
  try {
    raw = execFileSync('desk', ['runs', 'landing', String(seq), '--repo', process.env.DESK_REPO || 'munhq/chat-recall', '--json'], {
      encoding: 'utf-8',
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (e) {
    fail(`could not read landing ${seq} from desk: ${e instanceof Error ? e.message : String(e)}`);
  }
  const rec = JSON.parse(raw);
  const cloudImage = (rec.images || []).find((i) => i.kind === 'image' && /cloud/i.test(i.name));
  const cloudPromotion = (rec.promotions || []).find((p) => /cloud/i.test(p.name));
  if (!cloudImage) fail(`landing ${seq} has no cloud image in its record`);
  if (!cloudImage.artifact) fail(`landing ${seq} has no cloud image digest yet (its image run has not finished)`);
  return {
    revision: rec.change,
    digest: cloudImage.artifact,
    promotion: cloudPromotion ? cloudPromotion.state : 'no promotion recorded',
    supersededBy: cloudPromotion?.supersededBy ?? null,
  };
}

const landing = landingSeq ? readLanding(landingSeq) : null;
if (landing) expect = landing.revision;
if (!expect || expect === true) fail('give --landing <seq> or --expect <sha>');

async function liveStamp() {
  const res = await fetch(`${server}/health`, { headers: operator.headers });
  if (!res.ok) fail(`${server}/health answered ${res.status}`);
  const body = await res.json().catch(() => null);
  if (!body?.build) fail(`${server}/health answered no build stamp; the credentials are not those of an operator`);
  return body.build;
}

const deadline = Date.now() + waitSeconds * 1000;
let stamp = await liveStamp();
while (stamp !== expect && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 10_000));
  stamp = await liveStamp();
}

if (landing) {
  console.log(`landing ${landingSeq}: revision ${landing.revision}`);
  console.log(`landing ${landingSeq}: cloud image ${landing.digest}`);
  console.log(`landing ${landingSeq}: promotion cloud ${landing.promotion}${landing.supersededBy ? ` (superseded by ${landing.supersededBy})` : ''}`);
  if (landing.promotion !== 'promoted' && landing.promotion !== 'superseded') {
    fail(`the landing did not promote the cloud image (state: ${landing.promotion})`);
  }
}
console.log(`${server}: build ${stamp}`);
if (stamp !== expect) fail(`the live build is ${stamp}, the landing is ${expect}`);
console.log('ok: the live pods run the cloud image of the landing');
