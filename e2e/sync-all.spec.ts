import { test, expect } from '@playwright/test';

test('matrix endpoint returns presence per (type, name, tool)', async ({ page }) => {
  const r = await page.request.get('/api/toolkit/matrix');
  expect(r.status()).toBe(200);
  const data = await r.json();
  expect(typeof data.skill).toBe('object');
  expect(typeof data.mcp).toBe('object');
  expect(Array.isArray(data.supportedTargets.skill)).toBe(true);
  expect(Array.isArray(data.supportedTargets.mcp)).toBe(true);
  // cursor-ide isn't a supported skill target
  expect(data.supportedTargets.skill).not.toContain('gemini');
  // mcp supports every tool with an MCP config file
  for (const t of ['claude', 'opencode', 'gemini', 'codex', 'agy', 'cursor']) {
    expect(data.supportedTargets.mcp).toContain(t);
  }
});
