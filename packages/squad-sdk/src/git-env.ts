/**
 * The environment for git commands that must run in one particular repository.
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * Variables that make git use another repository, index or object store than the one its working
 * directory is in. Git exports some of them to hooks: in a linked worktree, an absolute GIT_DIR
 * and GIT_INDEX_FILE. Configuration, identity, ssh and tracing variables are not in this list.
 */
const REPO_LOCATION_VARS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  // Set by git alongside the ones above, and just as tied to the repository it was run for.
  'GIT_PREFIX',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_SHALLOW_FILE',
  'GIT_GRAFT_FILE',
]);

/** `env` without the variables that point git at another repository. */
export function withoutRepoLocation(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // A copy of process.env is case-sensitive even on Windows, where the variables themselves aren't.
  const name = (key: string) => (process.platform === 'win32' ? key.toUpperCase() : key);
  return Object.fromEntries(Object.entries(env).filter(([key]) => !REPO_LOCATION_VARS.has(name(key))));
}

/** A `.git` directory, or a gitfile (`gitdir: …`, as in a worktree), directly in `dir`. */
export function hasOwnGitEntry(dir: string): boolean {
  const entry = path.join(dir, '.git');
  try {
    const stat = fs.statSync(entry);
    if (stat.isDirectory()) return true;
    return stat.isFile() && fs.readFileSync(entry, 'utf-8').startsWith('gitdir:');
  } catch {
    return false;
  }
}

/**
 * The environment for a git command run with `repo` as its working directory, so that it acts on
 * that repository even inside a git hook of another one (#2685). When `repo` has no `.git` of its
 * own, the environment is left alone: an inherited GIT_DIR may be the only thing naming the
 * repository (a bare dotfiles setup, for example).
 */
export function repoGitEnv(repo: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return hasOwnGitEntry(repo) ? withoutRepoLocation(env) : { ...env };
}
