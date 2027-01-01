/**
 * The project path of an OpenCode session.
 *
 * OpenCode gives every folder outside a git repository one project whose worktree
 * is `/`. The folder of the session then names the project, so an exclusion rule
 * for that folder finds it.
 */
export function opencodeProjectPath(worktree: string | null | undefined, directory: string | null | undefined): string {
  return (worktree && worktree !== '/' ? worktree : directory || worktree) || '';
}
