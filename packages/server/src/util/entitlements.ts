/**
 * ONE resolver for "what may this tenant do?".
 *
 * ── Why this exists ────────────────────────────────────────────────────────
 *
 * The same question was being answered in two places by two mechanisms: cloud
 * asked `planGrantsTeam(plan)`, self-host asked `hasFeature('team')`. They
 * disagreed, and every time they disagreed it shipped:
 *
 *   - `requireTeamFeature` returns early on cloud ("the subscription governs"),
 *     but the only check beside it is isEntitled — which any TRIALING or SOLO
 *     tenant passes. So /api/activity, /api/tasks and /api/shares were guarded
 *     by "has any subscription", not "has Team".
 *   - `collaborationOr402` got the plan check; those three mounts never did.
 *   - `teamFeatureOr402` was a third copy that drifted and had to be deleted.
 *
 * Adding more paid features to that shape would multiply the divergence, so the
 * decision moves here. Cloud maps PLAN → features; self-host reads the signed
 * licence. Everything else asks this module and nothing reads a plan name or a
 * licence directly.
 *
 * ── Enforcement is server-side, always ────────────────────────────────────
 *
 * The CLI and the MCP server run on the user's machine, so a gate there is a line
 * they delete. They may READ this (to explain why something is unavailable) but
 * never decide it.
 */
import { hasFeature, licenseState, licensedSeats, seatCheck, type LicenseFeature } from './license.js';
import { activatedEntitlement } from './licence-activation.js';
import { billingEnabled } from './billing.js';
import { resolvePlanKey } from './billing-plans.js';
import { FREE_PLAN_DEFAULTS, freePlanFacts, type FreePlanFacts } from '@chat-recall/engine/core/free-plan.js';

/**
 * The always-free capabilities. Never licensable, never gated, in any edition —
 * so no licence or plan can withhold them, by construction.
 */
export type FreeFeature =
  /** Index, search, recall, knowledge graph, notes, plans, diary. Always free:
   *  this IS the product's promise, and gating it means the free tier no longer
   *  demonstrates anything. */
  | 'memory'
  /** The one-time secret-leak verdict. Free because it runs locally, costs us
   *  nothing, and is the only surface that pays out on day one — a memory product
   *  is worth nothing until memory has accumulated. Monitoring is 'alerts'. */
  | 'scan';

/** Everything a tenant might be allowed to do: the free base plus the licensable
 *  set. LicenseFeature is imported rather than restated so the licence and the
 *  gate cannot name features differently. */
export type Feature = FreeFeature | LicenseFeature;

/** Every licensable feature, for iteration. Derived from one list. */
const LICENSABLE: readonly LicenseFeature[] =
  ['sync', 'alerts', 'findings', 'insights', 'tasks', 'team', 'toolkit', 'sso', 'audit'];

/** Free everywhere, in every edition, licensed or not. */
export const FREE_FEATURES: readonly Feature[] = ['memory', 'scan', 'sync'];

/**
 * PLAN → features, for the hosted service. The single place packaging lives:
 * repackaging is an edit here, not a code change at any call site.
 *
 * Keys are matched by PREFIX so a new price (team-quarterly, solo-2027) needs no
 * entry — the same rule planGrantsTeam already used, kept deliberately.
 */
const PLAN_FEATURES: Array<{ prefix: string; features: readonly Feature[]; purchasable?: boolean }> = [
  { prefix: 'enterprise', features: ['memory', 'scan', 'sync', 'alerts', 'findings', 'insights', 'tasks', 'team', 'toolkit', 'sso', 'audit'] },
  { prefix: 'team',       features: ['memory', 'scan', 'sync', 'alerts', 'findings', 'insights', 'tasks', 'team', 'toolkit'] },
  { prefix: 'solo',       features: ['memory', 'scan', 'sync', 'alerts', 'findings', 'insights', 'tasks', 'toolkit'] },
  // The no-card trial. Same grant as Solo, so the trial actually demonstrates
  // the product — a trial limited to the free tier sells nothing. It does NOT
  // include 'team', by decision: the way to try Team is the CARD trial —
  // subscribe to Team, the first STRIPE_TRIAL_DAYS are free, cancel anytime —
  // which brings real seat enforcement instead of free-seats-then-revoke.
  // purchasable:false — a trial is granted, never bought, so featureRequired()
  // must not offer it as the tier to upgrade to.
  { prefix: 'trial',      features: ['memory', 'scan', 'sync', 'alerts', 'findings', 'insights', 'tasks', 'toolkit'], purchasable: false },
  // FREE — what an account resolves to when no trial or subscription is live
  // (see effectivePlan in util/billing.ts). Never bought, never granted by a
  // webhook.
  //
  // It keeps the product working, metered (owner decision of 2026-12-03,
  // chat-recall#38): search, notes and the scan, and sync on two machines with
  // the last 30 days searchable (dormantLimits). The corpus keeps growing, so an
  // answer is never from a memory that stopped; a result list that ends at the
  // window says how many older results exist and which plan shows them.
  // Export and delete are not gated — see the /api/data mount in server.ts.
  { prefix: 'free',       features: ['memory', 'scan', 'sync'], purchasable: false },
  // The SELF-HOST licence. Same grant as Solo, bought as a subscription, delivered
  // as a licence key rather than as access to our servers. Listed last so the
  // cheapest-tier scan in featureRequired() still names 'solo' for a cloud user —
  // telling a SaaS customer to go self-host would be a strange upgrade prompt.
  { prefix: 'selfhost',   features: ['memory', 'scan', 'sync', 'alerts', 'findings', 'insights', 'tasks', 'toolkit'], purchasable: false },
];

/**
 * What a recorded plan grants. Unknown or absent plans get the FREE set and
 * nothing more — fail closed, since the alternative hands paid features to a row
 * whose plan we failed to record (which is exactly what happened when
 * checkout.session.completed dropped the plan and every entitlement held NULL).
 */
export function planFeatures(plan: string | null | undefined): Set<Feature> {
  if (!plan) return new Set(FREE_FEATURES);
  // A raw Stripe price id resolves to its catalogue key first — see
  // resolvePlanKey(). Without this a paying tenant reads as unknown, and
  // "unknown fails closed" then bills them for features they cannot use.
  const p = (resolvePlanKey(plan) ?? plan).toLowerCase();
  const hit = PLAN_FEATURES.find((e) => p.startsWith(e.prefix));
  return new Set(hit ? hit.features : FREE_FEATURES);
}

/**
 * What one person running their own server gets, free, forever.
 *
 * This is the Solo set, NOT the FREE set, and the difference is the whole
 * adoption argument. Charging a self-hoster for sync, findings, alerts and
 * insights taxes exactly the people who evaluate the product, write about it and
 * bring teams to it — while earning almost nothing, because a single-seat
 * self-host licence is too small to matter as revenue and too large to be
 * frictionless. They also supply their own hardware, Postgres, backups and
 * operations, so charging them the SAME price as the fully-hosted Solo plan is a
 * worse deal for more work.
 *
 * What is protected instead:
 *   - COLLABORATION ('team') — a second identity means a company, and a company
 *     has budget. identityLimit() already caps unlicensed self-host at one
 *     person, so this boundary is people, not machines.
 *
 *   - 'sso' and 'audit' — enterprise procurement features.
 *   - Reselling — Elastic License 2.0 forbids offering this as a hosted service,
 *     which is the actual moat. A $15 licence was never the thing stopping a
 *     competitor.
 *
 * 'toolkit' and 'tasks' USED TO BE WITHHELD HERE, on commercial grounds rather
 * than capability grounds, and they were moved in on 2026-08-22. Three reasons:
 *
 *   1. Both are single-player. The rule this file states one paragraph above is
 *      that the boundary is a second person; withholding a solo task board and
 *      a solo config sync contradicted it, and the pricing page said as much in
 *      the same breath ("neither needs anybody else").
 *   2. The gate protected nothing. What actually stops multi-user use is the
 *      boot-time AUTH_PROVIDER check in middleware/auth.ts: per-person accounts
 *      require 'team' or 'sso' or the server refuses to start. A solo
 *      self-hoster was never going to buy a licence for their own task list.
 *   3. It cost adoption at the worst moment. Free self-host is the trial
 *      surface. Showing someone 253 findings and refusing to let them tick one
 *      off is a bad first hour with the product.
 *
 * The door still only opens one way, and this is the direction it opens.
 *
 * The hosted SaaS is unaffected: it bills per plan and never reads this. Cloud
 * FREE still has neither, and that asymmetry is deliberate — on cloud we pay for
 * the storage and the compute; self-host runs on the user's own hardware.
 */
export const SELFHOST_FREE_FEATURES: readonly Feature[] =
  ['memory', 'scan', 'sync', 'alerts', 'findings', 'insights', 'tasks', 'toolkit'];

/**
 * What this DEPLOYMENT's licence grants, for self-host. The free tier is the
 * self-host free set above; a valid licence adds whatever it names.
 *
 * Self-host has no per-tenant billing, so this is deployment-wide by design.
 */
/**
 * May this deployment use an external identity provider?
 *
 * Pure so it can be tested: the gate itself runs at boot in server.ts, where a
 * wrong answer means either a locked-out operator or a feature given away. It was
 * given away — 'sso' sat in the plan map and on the pricing page with nothing
 * checking it, which is why this is a function with a test rather than an inline
 * condition.
 *
 * @param provider  the configured AUTH_PROVIDER
 * @param hosted    billingEnabled() — the hosted service, where the operator's own
 *                  IdP choice is not a customer entitlement
 * @param licensed  whether the deployment's licence grants 'sso'
 */
export function ssoAllowed(
  provider: string,
  opts: { hosted: boolean; licensed: boolean },
): boolean {
  if (provider !== 'keycloak') return true;   // built-in auth is always included
  if (opts.hosted) return true;               // our own deployment, not a grant
  return opts.licensed;
}

export function licenceFeatures(): Set<Feature> {
  // Self-host only. planFeatures() still starts an unknown CLOUD plan at
  // FREE_FEATURES — widening that would hand the paid tier to every tenant whose
  // plan failed to record, which is the exact bug the fail-closed default exists
  // to prevent.
  const out = new Set<Feature>(SELFHOST_FREE_FEATURES);

  // TWO paths, deliberately, and a feature from either counts.
  //
  //   offline key  — CHAT_RECALL_LICENSE, a signed grant. Works air-gapped, cannot
  //                  be revoked. Kept for customers who require it.
  //   activation   — CHAT_RECALL_LICENSE_SERIAL exchanged for a short-lived
  //                  entitlement. Revocable, countable, billable monthly.
  //
  // Union rather than precedence: a customer migrating from one to the other must
  // never lose access mid-flight because both were briefly present.
  const st = licenseState();
  if (st.valid) {
    // Read through hasFeature so signature/expiry checks are not duplicated here.
    for (const f of LICENSABLE) {
      if (hasFeature(f)) out.add(f);
    }
  }

  const online = activatedEntitlement();
  if (online) {
    for (const f of online.features) {
      if ((LICENSABLE as readonly string[]).includes(f)) out.add(f as Feature);
    }
  }
  return out;
}

/**
 * How many distinct human identities this deployment or tenant may hold.
 *
 * THE UNLICENSED CASE IS 1, NOT UNLIMITED. seatCheck() previously returned ok
 * when no seat count was known, treating "unlicensed" and "site licence" as the
 * same thing — so any number of people could each sign up on one free
 * deployment and get their own tenant. Invites were gated; self-registration was
 * not, which made the invite gate decorative.
 *
 * Cloud returns null (unlimited here): seats there are the subscription's
 * quantity, validated against real member count at checkout, so this is not the
 * place that decides it.
 */
export function identityLimit(): number | null {
  if (billingEnabled()) return null;         // cloud: the subscription decides

  const offlineSeats = licensedSeats();
  const online = activatedEntitlement();
  const onlineSeats = typeof online?.seats === 'number' && online.seats > 0
    ? Math.floor(online.seats) : null;

  // The most generous of the two, for the same reason licenceFeatures() unions:
  // a customer holding both must not be penalised for it.
  if (offlineSeats !== null || onlineSeats !== null) {
    return Math.max(offlineSeats ?? 0, onlineSeats ?? 0);
  }
  // No seat count anywhere. A valid grant with no seats is a site licence; nothing
  // at all is the free tier, which is ONE person.
  return (licenseState().valid || online) ? null : 1;
}

/**
 * The resolved feature set for a tenant.
 *
 * `plan` is the tenant's recorded plan on cloud, ignored on self-host. Passing it
 * in rather than looking it up keeps this pure and cheap: the callers already
 * hold the entitlement row.
 */
export function featuresFor(plan: string | null | undefined): Set<Feature> {
  return billingEnabled() ? planFeatures(plan) : licenceFeatures();
}

/** Whether a tenant on `plan` has `feature`. The only question callers ask. */
export function allows(plan: string | null | undefined, feature: Feature): boolean {
  return featuresFor(plan).has(feature);
}

/**
 * Whether one more identity may join, accounting for edition.
 *
 * seatCheck() in license.ts is the LICENCE primitive and returns ok when it knows
 * no seat count — which conflates "site licence" with "no licence at all". That is
 * why an unlicensed deployment accepted unlimited members. This wrapper resolves
 * the edition first and is what routes must call.
 */
export function identityCheck(current: number): { ok: true } | { ok: false; used: number; limit: number } {
  const limit = identityLimit();
  if (limit === null) {
    // Cloud, or a genuine site licence: defer to the licence primitive, which is
    // a no-op in both cases but keeps one code path.
    const r = seatCheck(current);
    return r.ok ? { ok: true } : { ok: false, used: r.used, limit: r.seats };
  }
  return current < limit ? { ok: true } : { ok: false, used: current, limit };
}

/**
 * Quantitative limits, the second axis next to the boolean feature set.
 *
 * Features answer "may this tenant use X at all"; limits answer "how much".
 * They exist for the free tier, whose whole design is metered rather than
 * withheld: sync keeps working (quota), search keeps working (window), and the
 * two costs that are actually metered upstream — summaries and embeddings —
 * are simply off. Embeddings being off is an INTERNAL cost control: vectors are
 * never a stated feature anywhere user-facing, so nothing here may leak into
 * pricing copy.
 *
 * Numbers are read live from env so a limit change is a config edit, not a
 * deploy — the same rule as FREE_TRIAL_DAYS.
 */
export interface PlanLimits {
  /** Days of history the search/list surfaces reach back. null = unlimited. */
  searchWindowDays: number | null;
  /** Sync payload bytes accepted per calendar month. null = unmetered. */
  syncBytesPerMonth: number | null;
  /** Total synced bytes before sync pauses (data is kept). null = uncapped. */
  syncStorageBytes: number | null;
  /** Whether this tenant's sessions receive AI summaries. */
  summaries: boolean;
  /** Whether this tenant's chunks are embedded. Internal cost control only. */
  embeddings: boolean;
  /** Multiplier on the per-tenant rate-limit budgets (middleware/rate-limit). */
  rateMultiplier: number;
  /** Machines that may hold a sync token at once. null = unlimited. */
  maxMachines: number | null;
}

const MB = 1024 * 1024;
const envNum = (name: string, dflt: number): number => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : dflt;
};

export const FULL_LIMITS: PlanLimits = Object.freeze({
  searchWindowDays: null,
  syncBytesPerMonth: null,
  syncStorageBytes: null,
  summaries: true,
  embeddings: true,
  rateMultiplier: 1,
  maxMachines: null,
});

/**
 * The FREE plan: a lapsed trial, an account that never paid, or any plan we
 * cannot resolve.
 *
 * Metered, not withheld (owner decision of 2026-12-03, chat-recall#38): one
 * person on two machines keeps syncing and searches the last 30 days; older
 * results stay stored and are counted as `locked_older`. The two costs that are
 * paid per tenant upstream, summaries and embeddings, stay off. Each number is
 * read from env, so a change is a config edit.
 */
export function dormantLimits(): PlanLimits {
  return {
    searchWindowDays: envNum('FREE_SEARCH_DAYS', FREE_PLAN_DEFAULTS.searchDays),
    syncBytesPerMonth: envNum('FREE_SYNC_MB_MONTH', FREE_PLAN_DEFAULTS.syncMbPerMonth) * MB,
    syncStorageBytes: envNum('FREE_STORAGE_MB', FREE_PLAN_DEFAULTS.storageMb) * MB,
    summaries: false,
    embeddings: false,
    rateMultiplier: 0.2,
    maxMachines: envNum('FREE_MACHINES', FREE_PLAN_DEFAULTS.machines),
  };
}

/** The Free limits in force, for every text that states them. */
export function freePlanInForce(): FreePlanFacts {
  const l = dormantLimits();
  return freePlanFacts({ machines: l.maxMachines, searchDays: l.searchWindowDays });
}

/**
 * A paid plan: everything on, and a fair-use cap on what is stored, per seat
 * (PAID_STORAGE_MB_PER_SEAT, 20 GB). A heavy machine writes about 500 MB of
 * transcript a month, so the cap stops a scripted upload, never a real user.
 * Sync pauses at the cap; what is stored stays searchable.
 */
export function paidLimits(seats: number | null | undefined): PlanLimits {
  const n = Math.max(1, Math.floor(Number(seats) || 1));
  return { ...FULL_LIMITS, syncStorageBytes: envNum('PAID_STORAGE_MB_PER_SEAT', 20480) * MB * n };
}

/** Kept for callers that predate the rename. Dormant IS the free tier now. */
export const freeLimits = dormantLimits;

/**
 * The no-card trial's limits: everything unmetered except total ingest.
 *
 * The meters moved here when the free tier stopped syncing, because this is
 * where unpaid ingest now lives: seven days, no card, no cap was an open door.
 * The cap is deliberately far above a real user — a heavy machine writes about
 * 500 MB of transcript a month, so a week is nearer 120 MB — and it exists to
 * stop a scripted upload, not to shape behaviour. Sync PAUSES at the cap; what
 * was already synced stays searchable.
 */
export function trialLimits(): PlanLimits {
  return {
    searchWindowDays: null,
    syncBytesPerMonth: null,
    syncStorageBytes: envNum('TRIAL_STORAGE_MB', 5120) * MB,
    summaries: true,
    embeddings: true,
    rateMultiplier: 1,
    maxMachines: null,
  };
}

/**
 * Limits for a RESOLVED plan (pass effectivePlan's answer, not the raw row).
 *
 * Fail-closed like planFeatures: an unknown or absent plan gets the free tier's
 * meters, not unlimited — the alternative hands unmetered ingest to a row whose
 * plan failed to record. Self-host never reaches this (util/billing.ts returns
 * FULL_LIMITS before asking); a paid or trialing plan is unmetered.
 */
export function limitsFor(plan: string | null | undefined): PlanLimits {
  if (!plan) return dormantLimits();
  const p = (resolvePlanKey(plan) ?? plan).toLowerCase();
  if (p.startsWith('free')) return dormantLimits();
  // The trial is the only unpaid plan that still ingests, so it is the only one
  // that needs a ceiling.
  if (p.startsWith('trial')) return trialLimits();
  // Any OTHER known plan is unmetered; unknown plans fail closed to dormant.
  // Enterprise is by contract and self-host runs on the operator's hardware: no cap.
  if (p.startsWith('enterprise') || p.startsWith('selfhost')) return FULL_LIMITS;
  return PLAN_FEATURES.some((e) => p.startsWith(e.prefix)) ? paidLimits(null) : dormantLimits();
}

/**
 * The canonical LIMIT refusal, sibling of featureRequired() below and shaped the
 * same way on purpose: one payload the dashboard, the CLI and an MCP-driven agent
 * all relay verbatim. `used`/`limit` are bytes; `resetsAt` is when the monthly
 * meter turns over (absent for the total-storage cap, which does not reset).
 */
export function limitReached(kind: 'sync_quota' | 'sync_storage', used: number, limit: number, resetsAt?: number): {
  error: string; kind: string; used: number; limit: number; resetsAt?: number; requires: string; upgradeUrl: string;
} {
  const msg = kind === 'sync_quota'
    ? 'monthly sync quota reached — sync resumes next month, or upgrade for unmetered sync'
    : 'storage cap reached — sync is paused; your data is kept. Upgrade for unmetered sync, or delete data you no longer need';
  return {
    error: msg,
    kind,
    used,
    limit,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    requires: 'solo',
    upgradeUrl: process.env.TRIAL_UPGRADE_URL || 'https://chatrecall.dev/pricing',
  };
}

/**
 * The canonical refusal payload. One shape everywhere, so the dashboard, the CLI
 * and an MCP-driven agent all surface the same actionable sentence — an agent that
 * relays "this needs the Team plan" is a better upgrade prompt than a hidden
 * capability the model cannot mention.
 */
/**
 * The refusal a DORMANT tenant's CLI gets when it tries to push.
 *
 * Its own payload rather than featureRequired('sync'), because "this feature
 * requires the solo plan" is true and useless at that moment: the person needs
 * to know what happened, that nothing was lost, and what one command restores
 * it. The CLI and the dashboard banner say the same three things.
 */
export function syncOffPayload(): {
  error: string; kind: string; detail: string; feature: Feature; requires: string; upgradeUrl: string;
} {
  const { requires, upgradeUrl } = featureRequired('sync');
  return {
    error: 'syncing is off — the trial on this account has ended',
    kind: 'sync_off',
    detail:
      'Export always works, and your transcripts are on this machine, so nothing is '
      + 'stranded: subscribe, then run `chat-recall sync --full` to bring the server current.',
    feature: 'sync',
    requires,
    upgradeUrl,
  };
}

/**
 * The refusal EVERY value surface gives a tenant with no live plan.
 *
 * One payload rather than featureRequired(...) per route, because a dormant
 * account does not lack one feature — it lacks a plan, and naming a feature
 * invites the reader to think the rest still works. `kind` lets the CLI, the MCP
 * and the dashboard recognise this without parsing prose.
 */
export function noPlanPayload(): {
  error: string; kind: string; detail: string; requires: string; upgradeUrl: string;
} {
  const { requires, upgradeUrl } = featureRequired('sync');
  return {
    error: 'this account has no active plan',
    kind: 'no_plan',
    detail:
      'The trial on this account has ended, so recall is switched off — searches and '
      + 'session reads are refused rather than answered from a history that stopped '
      + 'growing. Nothing was deleted: export still works, your transcripts are on your '
      + 'own machine, and `chat-recall sync --full` brings the server current the day '
      + 'you subscribe.',
    requires,
    upgradeUrl,
  };
}

export function featureRequired(feature: Feature): {
  error: string; feature: Feature; requires: string; upgradeUrl: string;
} {
  // Scan from the END. PLAN_FEATURES is ordered richest-first so prefix matching
  // stays most-specific-first, which means a plain find() returns 'enterprise' for
  // anything Enterprise includes — i.e. it would tell someone who needs Team to buy
  // Enterprise. The CHEAPEST tier that grants the feature is the honest answer, and
  // that is the last matching entry.
  const tier = [...PLAN_FEATURES].reverse()
    .filter((e) => e.purchasable !== false)
    .find((e) => e.features.includes(feature));
  const requires = billingEnabled() ? (tier ? tier.prefix : 'solo') : 'a licence';
  return {
    error: `this feature requires ${billingEnabled() ? `the ${requires} plan` : requires}`,
    feature,
    requires,
    upgradeUrl: process.env.TRIAL_UPGRADE_URL || 'https://chatrecall.dev/pricing',
  };
}
