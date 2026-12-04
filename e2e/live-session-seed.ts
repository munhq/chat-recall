/**
 * Seed two named sessions and one exchange between them, through the same API
 * a real session uses.
 *
 * The labels are addresses: only one RUNNING session may hold one, so an
 * earlier run's holders are ended first. That makes a re-run deterministic
 * without a fixture table and without deleting anything.
 */
import { expect, type Page } from '@playwright/test';

export const QUESTION = 'Which endpoint returns the live sessions?';
export const ANSWER = 'GET /api/live-sessions returns them, newest first.';

export interface SeededSessions {
  claude: string;
  codex: string;
}

async function post(page: Page, path: string, data: unknown, what: string): Promise<any> {
  const res = await page.request.post(path, { data });
  expect(res.status(), `${what}: ${await res.text()}`).toBeLessThan(300);
  return res.json();
}

export async function seedLiveSessions(page: Page): Promise<SeededSessions> {
  // Free the two labels. `includeEnded=true` lists every session of the
  // account, so a holder that a crash left running is in this list too.
  const listed = await page.request.get('/api/live-sessions?includeEnded=true&limit=200');
  expect(listed.status(), `the roster is readable: ${await listed.text()}`).toBeLessThan(300);
  const roster = await listed.json();
  for (const s of roster.sessions ?? []) {
    if (s.label === 'api-claude' || s.label === 'api-codex') {
      await page.request.post('/api/live-sessions/event', {
        data: { sessionId: s.sessionId, event: 'SessionEnd' },
      });
    }
  }

  const stamp = Date.now();
  const claude = `e2e43-${stamp}-claude`;
  const codex = `e2e43-${stamp}-codex`;
  const who = [
    { sessionId: claude, label: 'api-claude', doing: 'Answers the API question' },
    { sessionId: codex, label: 'api-codex', doing: 'Asks about the live-session endpoint' },
  ];
  for (const w of who) {
    const body = await post(page, '/api/live-sessions/event', {
      sessionId: w.sessionId,
      event: 'SessionStart',
      label: w.label,
      project: 'demo/example-app',
      cwd: '/home/user/code/example-app',
      doing: w.doing,
    }, `${w.label} registers`);
    // A label held by another running session registers the new row WITHOUT
    // the label. Fail here, where the cause is visible, not on a missing row.
    expect(body.session?.label, `${w.label} holds its label`).toBe(w.label);
  }

  const asked = await post(page, '/api/live-sessions/messages', {
    from: codex,
    to: 'api-claude',
    body: QUESTION,
    kind: 'ask',
  }, 'the ask is stored');
  const questionId = asked.messages?.[0]?.id;
  expect(questionId, 'the ask has an id').toBeTruthy();

  // Distinct `created_at` values make the oldest-first order unambiguous; a
  // single millisecond would fall back to the id, which is not the send order.
  await page.waitForTimeout(10);

  await post(page, '/api/live-sessions/messages', {
    from: claude,
    to: 'api-codex',
    body: ANSWER,
    replyTo: questionId,
    kind: 'report',
  }, 'the answer is stored');

  return { claude, codex };
}
