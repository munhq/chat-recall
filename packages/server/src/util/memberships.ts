/**
 * The memberships behind the `/me` endpoints.
 *
 * `GET /api/team/me` (routes/team-artifacts.ts) reads them with
 * `loadMemberships`. `GET /api/me` (routes/teams.ts) reads the same rows with
 * the first-recall marker in one statement (util/first-recall.ts). They name
 * the fields differently on the way out:
 *
 *   /api/me       → { user, teams: [{ team_slug, name, role }] }        (raw rows)
 *   /api/team/me  → { user: {id,email}, memberships: [{teamId, teamName,
 *                     role, plan }] }                                   (renamed)
 *
 * Both shapes have live callers with committed contracts — the web client's
 * `MeInfo` and `engine/core/team-client.ts`'s `TeamMe` — so the routes
 * stay. Renaming happens at the edge, where it belongs.
 */

import { createControlPlane } from '../imports.js';
import type { SignupAttribution } from '@chat-recall/engine/core/store/control-plane.js';
import { growth } from './growth.js';

export interface MembershipRow {
  team_slug: string;
  name: string;
  role: string;
}

/** Raw membership rows for a Keycloak subject. Opens and closes its own
 *  control-plane connection, as both call sites did. */
export async function loadMemberships(userSub: string): Promise<MembershipRow[]> {
  const cp = await createControlPlane();
  try {
    return (await cp.listMemberships(userSub)) as MembershipRow[];
  } finally { await cp.close(); }
}

/**
 * Create a team owned by `userSub`, returning the raw control-plane row.
 *
 * Deliberately NOT entitlement-gated: team creation is the on-ramp to
 * subscribing. A cloud user logs in with no tenant, creates a team (= tenant),
 * THEN runs /api/billing/checkout for it — gating creation would deadlock that,
 * because checkout needs a membership to bill. The paid value (PUBLISH, INVITE)
 * is gated separately via entitledOr402.
 *
 * Both `POST /api/teams` and `POST /api/team` call this; they differ only in the
 * response envelope (`{slug,name,role}` vs `{team:{id,name}}`).
 */
export async function createTeamFor(
  userSub: string,
  // requireUser yields `string | null`; cp.createTeam wants `string | undefined`.
  email: string | null | undefined,
  name: string,
  // Where this signup came from, read off the `cr_src` cookie by the caller —
  // every caller is a route handler that has the request, and this helper does
  // not, so it is passed in rather than looked up. Optional so the self-host
  // admin path can create a tenant without inventing an attribution for it.
  attribution?: SignupAttribution,
  /** True for the workspace provisioned on a user's FIRST authenticated request.
   *  Derives the slug from the owner so a concurrent duplicate collides on the
   *  primary key instead of creating a second workspace — see ownerSlug in
   *  control-plane.ts for what that race did to new signups. Left false for an
   *  explicit "create a team", where two same-named teams must coexist. */
  ownerKeyed = false,
): Promise<{ slug: string; name: string }> {
  const cp = await createControlPlane();
  try {
    const t = await cp.createTeam(name, userSub, email ?? undefined, attribution, ownerKeyed);
    // install — it exists. Fired here rather than at each caller because this is
    // the one funnel through which every tenant is created, including the
    // auto-provision on a user's first authenticated request.
    growth('install', {
      tenant: t.slug,
      source: attribution?.source ?? null,
      campaign: attribution?.campaign ?? null,
      anonId: attribution?.anonId ?? null,
    });
    return { slug: t.slug, name: t.name };
  } finally { await cp.close(); }
}
