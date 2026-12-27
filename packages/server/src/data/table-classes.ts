/**
 * The class of the data of each table that a library of this server makes. The
 * tables of the engine have theirs in core/store/table-classes.ts.
 */
import type { TableClass } from '@chat-recall/engine/core/store/table-classes.js';

/** The tables of better-auth and its plugins. */
export const AUTH_TABLE_CLASSES: Record<string, TableClass> = {
  user: { class: 'record', text: 'The accounts' },
  session: { class: 'record', text: 'The sign-ins of the accounts, with their end' },
  account: { class: 'record', text: 'The password or the provider of each account' },
  verification: { class: 'record', text: 'The codes that confirm an address, with their end' },
  twoFactor: { class: 'record', text: 'The second factor of an account' },
  deviceCode: { class: 'record', text: 'The sign-ins of a CLI that wait for a person' },
  jwks: { class: 'record', retention: 'forever, a token that is still valid needs its key', text: 'The keys that sign the MCP access tokens' },
  oauthClient: { class: 'record', text: 'The MCP clients' },
  oauthClientResource: { class: 'record', text: 'The resources that an MCP client can use' },
  oauthClientAssertion: { class: 'record', text: 'The used assertions of the MCP clients, which stops a second use' },
  oauthResource: { class: 'record', text: 'The resources of the authorization server' },
  oauthAccessToken: { class: 'record', text: 'The access tokens of the MCP clients' },
  oauthRefreshToken: { class: 'record', text: 'The refresh tokens of the MCP clients' },
  oauthConsent: { class: 'record', text: 'The access that a person gave to an MCP client' },
};

/** The table of the mail scheduler of `@munhq/product-kit`. */
export const MAIL_TABLE_CLASSES: Record<string, TableClass> = {
  lifecycle_mail: { class: 'record', text: 'The mails of a trial that were sent, which stops a second send' },
};
