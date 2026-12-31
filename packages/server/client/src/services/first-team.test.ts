import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chooseFirstTeam, getActiveTeam, setActiveTeam } from './api';

const me = (...slugs: string[]) => () => Promise.resolve(new Response(JSON.stringify({ teams: slugs.map((s) => ({ team_slug: s })) })));

describe('the team of the first visit', () => {
  const fetchMock = vi.fn();
  beforeEach(() => { vi.stubGlobal('fetch', fetchMock); setActiveTeam(null); });
  afterEach(() => { vi.unstubAllGlobals(); fetchMock.mockReset(); setActiveTeam(null); });

  it('is the first membership, and it is known before the first page asks for data', async () => {
    fetchMock.mockImplementation(me('acme', 'example'));
    await chooseFirstTeam();
    expect(getActiveTeam()).toBe('acme');
  });

  it('costs no request when the browser already holds a team', async () => {
    setActiveTeam('example');
    await chooseFirstTeam();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getActiveTeam()).toBe('example');
  });

  it('opens the app with no team when the account has none, or when the request fails', async () => {
    fetchMock.mockImplementation(me());
    await chooseFirstTeam();
    expect(getActiveTeam()).toBeNull();
    fetchMock.mockRejectedValue(new Error('offline'));
    await expect(chooseFirstTeam()).resolves.toBeUndefined();
  });
});
