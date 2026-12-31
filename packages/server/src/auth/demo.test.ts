import { afterEach, describe, expect, it, vi } from 'vitest';
import { visibleTeams } from './demo.js';

const TEAMS = [{ team_slug: 'empty' }, { team_slug: 'sample' }];

describe('visibleTeams', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('shows the demo account the workspace of the sample only', () => {
    vi.stubEnv('DEMO_EMAIL', 'demo@example.com');
    vi.stubEnv('DEMO_TENANT', 'sample');
    expect(visibleTeams('Demo@example.com', TEAMS)).toEqual([{ team_slug: 'sample' }]);
  });

  it('shows another account all of its workspaces', () => {
    vi.stubEnv('DEMO_EMAIL', 'demo@example.com');
    vi.stubEnv('DEMO_TENANT', 'sample');
    expect(visibleTeams('alice@example.com', TEAMS)).toEqual(TEAMS);
    expect(visibleTeams(null, TEAMS)).toEqual(TEAMS);
  });

  it('shows all of them when no workspace is named', () => {
    vi.stubEnv('DEMO_EMAIL', 'demo@example.com');
    vi.stubEnv('DEMO_TENANT', '');
    expect(visibleTeams('demo@example.com', TEAMS)).toEqual(TEAMS);
  });
});
