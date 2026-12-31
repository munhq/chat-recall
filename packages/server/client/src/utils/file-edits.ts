/** The tools that change a file, by the exact name in each transcript. `file-edits.test.ts` compares them with the backends. */
const FILE_TOOLS = new Set([
  // Claude Code
  'Edit', 'Write', 'MultiEdit', 'NotebookEdit',
  // OpenCode and Pi
  'edit', 'write',
  // Codex
  'apply_patch',
  // Antigravity
  'write_to_file', 'replace_file_content', 'multi_replace_file_content',
  // Cursor
  'StrReplace', 'edit_file', 'edit_file_v2', 'search_replace', 'create_file', 'delete_file',
  // Hermes
  'write_file', 'patch',
]);

/** Codex also runs `apply_patch` as a command of its shell. */
export const SHELL_TOOLS = new Set(['shell', 'exec_command', 'local_shell']);

export function isFileEdit(call: { name: string; input?: Record<string, unknown> }): boolean {
  if (FILE_TOOLS.has(call.name)) return true;
  if (!SHELL_TOOLS.has(call.name)) return false;
  const command = call.input?.command ?? call.input?.cmd;
  return /\bapply_patch\b/.test(Array.isArray(command) ? command.join(' ') : String(command ?? ''));
}
