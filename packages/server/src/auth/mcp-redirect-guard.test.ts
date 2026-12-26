/**
 * The two guards of the MCP authorization server come from `@munhq/mcp-kit` on every build. The registration and
 * authorize checks run against Postgres in oauth-migration.pg.test.ts.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { __setAuthKits } from '../util/auth-kit.js';
import { authOptions } from './better-auth.js';
import { capabilities } from '../util/mode.js';

process.env.BETTER_AUTH_SECRET ??= 'mcp-guard-test-secret-0123456789abcdef';
const authKit = await import('@munhq/auth');
const mcpKit = await import('@munhq/mcp-kit');

const REDIRECT_GUARD = 'munhq-mcp-redirect-guard';
const pluginIds = () => authOptions({} as never).plugins.map((p) => p.id);

describe('the Turnstile check and the confirmed address', () => {
  const KEYS = ['TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY', 'SMTP_HOST'] as const;
  const saved = KEYS.map((k) => process.env[k]);
  const set = (site?: string, secret?: string, smtp?: string) => [site, secret, smtp].forEach((v, i) => {
    if (v === undefined) delete process.env[KEYS[i]!]; else process.env[KEYS[i]!] = v;
  });
  afterEach(() => { set(...(saved as [string?, string?, string?])); __setAuthKits(null, null); });

  it('is on only when both keys are set, and the client gets the site key with it', () => {
    __setAuthKits(authKit as never, mcpKit as never);
    set('site', 'secret');
    expect(pluginIds()).toContain('captcha');
    expect(capabilities().turnstileSiteKey).toBe('site');
    for (const [site, secret] of [['site', undefined], [undefined, 'secret'], [undefined, undefined]] as const) {
      set(site, secret);
      expect(pluginIds()).not.toContain('captcha');
      expect(capabilities().turnstileSiteKey).toBeNull();
    }
  });

  it('guards the password sign-in, and leaves the device flow and the MCP token open', async () => {
    __setAuthKits(authKit as never, mcpKit as never);
    set('site', 'secret');
    const captcha = authOptions({} as never).plugins.find((p) => p.id === 'captcha') as unknown as { options: { endpoints: string[] } };
    expect(captcha.options.endpoints).toContain('/sign-in/email');
    expect(captcha.options.endpoints.filter((e) => /device|oauth2|demo/.test(e))).toEqual([]);
  });

  it('asks for a confirmed address only on a server that sends mail', () => {
    __setAuthKits(authKit as never, mcpKit as never);
    set(undefined, undefined, 'smtp.example.com');
    expect(authOptions({} as never).emailAndPassword.requireEmailVerification).toBe(true);
    set();
    expect(authOptions({} as never).emailAndPassword.requireEmailVerification).toBe(false);
  });
});

describe('the guards of the MCP authorization server', () => {
  afterEach(() => __setAuthKits(null, null));

  it('are installed from the kit', () => {
    __setAuthKits(authKit as never, mcpKit as never);
    const ids = pluginIds();
    expect(ids).toContain(REDIRECT_GUARD);
    expect(ids).toContain(mcpKit.mcpRefreshGuard().id);
  });

  it('are never left out: the options refuse to build with no kit loaded', () => {
    __setAuthKits(null, null);
    expect(() => authOptions({} as never)).toThrow(/is not loaded/);
  });
});
