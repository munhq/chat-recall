import { describe, expect, test } from 'vitest';
import { agyBackend } from '@chat-recall/engine/core/backends/agy.js';
import { claudeBackend } from '@chat-recall/engine/core/backends/claude.js';
import { codexBackend } from '@chat-recall/engine/core/backends/codex.js';
import { cursorBackend } from '@chat-recall/engine/core/backends/cursor.js';
import { hermesBackend } from '@chat-recall/engine/core/backends/hermes.js';
import { opencodeBackend } from '@chat-recall/engine/core/backends/opencode.js';
import { piBackend } from '@chat-recall/engine/core/backends/pi.js';
import { isFileEdit, SHELL_TOOLS } from './file-edits';

describe('the edits of a transcript', () => {
  test.each([claudeBackend, opencodeBackend, codexBackend, agyBackend, cursorBackend, hermesBackend, piBackend])('$id: each tool that writes a file is an edit, and a read is not', (backend) => {
    for (const [name, op] of Object.entries(backend.fileToolMap)) {
      if (!SHELL_TOOLS.has(name)) expect([name, isFileEdit({ name, input: {} })]).toEqual([name, op !== 'read']);
    }
  });
  test('a tool that creates something else is not an edit', () => {
    for (const name of ['mcp__cockpit__create_post', 'cockpit_create_post', 'mcp__desk__issue_edit', 'TodoWrite', 'TaskCreate']) expect(isFileEdit({ name, input: { content: 'x' } })).toBe(false);
  });
  test('a shell command is an edit when it applies a patch', () => {
    expect(isFileEdit({ name: 'shell', input: { command: ['bash', '-lc', "apply_patch <<'EOF'\n*** Begin Patch"] } })).toBe(true);
    expect(isFileEdit({ name: 'exec_command', input: { cmd: 'npm test' } })).toBe(false);
  });
});
