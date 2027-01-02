/**
 * Squad Sync — synchronizes squad-state branches and git notes with a remote.
 *
 * Used directly (`squad sync`) or invoked by git hooks (pre-push, post-merge, post-rewrite).
 * Handles both orphan and two-layer backends transparently.
 *
 * Design:
 * - Fetches remote squad-state branch(es) and fast-forwards local refs
 * - Pushes local squad-state branch(es) to remote
 * - For two-layer, also syncs refs/notes/squad* namespaces
 * - Uses fast-forward-only semantics, for notes too, to avoid data loss on divergence
 * - Recursion guard via SQUAD_SYNC_ACTIVE env var
 * - A linked project on a git backend keeps its state in the team repo (#2320), so
 *   sync runs there, not in the project repo
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { resolveSquadState } from '@bradygaster/squad-sdk';
import { projectRepoRoot, repoGitEnv, resolveSquadPaths, stateSyncRemote } from '@bradygaster/squad-sdk/resolution';

const SQUAD_SYNC_ENV = 'SQUAD_SYNC_ACTIVE';
const STATE_BRANCH_PREFIX = 'squad-state';

export interface SyncOptions {
  direction: 'push' | 'pull' | 'both';
  remote?: string;
  cwd?: string;
  quiet?: boolean;
}

/**
 * Detect the configured state backend from the squad dir's config.json
 */
function detectBackend(squadDir: string): string | null {
  try {
    const configPath = path.join(squadDir, 'config.json');
    const raw = fs.readFileSync(configPath, 'utf-8').replace(/^\uFEFF/, '');
    const config = JSON.parse(raw);
    // The SDK runs the legacy name as two-layer, so its notes have to sync as well.
    return config.stateBackend === 'git-notes' ? 'two-layer' : config.stateBackend || null;
  } catch {
    return null;
  }
}

/**
 * The repository whose squad-state branch and notes to sync. For a linked project on a git
 * backend, the state lives in the team repo (#2320); resolving it also validates the team repo,
 * and its error explains what to fix. Unlinked projects sync their own repository, as before.
 * Resolution doesn't adopt published state here: sync fetches it itself, from the remote that was
 * asked for (`--remote`) rather than the one resolution would pick.
 */
function stateRepoRoot(cwd: string, projectRoot: string, linked: boolean): string {
  if (!linked) return projectRoot;
  const state = resolveSquadState(cwd, undefined, { adoptPublishedState: false });
  if (!state) throw new Error(`Could not resolve the linked team's state from ${cwd}.`);
  return state.stateRepoRoot;
}

/**
 * Get git repo root for the given working directory.
 */
function getRepoRoot(cwd: string): string {
  return execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

/**
 * Discover all local squad-state branches (supports subsquads).
 * Uses strict prefix matching: squad-state or squad-state/<name>
 */
function discoverStateBranches(cwd: string): string[] {
  try {
    const output = execFileSync('git', ['for-each-ref', '--format=%(refname:short)', `refs/heads/${STATE_BRANCH_PREFIX}`], {
      cwd, env: repoGitEnv(cwd), encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    const exact = output ? output.split('\n').filter(Boolean) : [];

    // Also find squad-state/* (subsquad branches)
    const subOutput = execFileSync('git', ['for-each-ref', '--format=%(refname:short)', `refs/heads/${STATE_BRANCH_PREFIX}/`], {
      cwd, env: repoGitEnv(cwd), encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    const subs = subOutput ? subOutput.split('\n').filter(Boolean) : [];

    return [...exact, ...subs];
  } catch {
    return [];
  }
}

/**
 * Resolve the default remote for the current branch (or fallback to 'origin').
 */
function resolveRemote(cwd: string): string {
  try {
    const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd, env: repoGitEnv(cwd), encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    const remote = execFileSync('git', ['config', `branch.${branch}.remote`], {
      cwd, env: repoGitEnv(cwd), encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    return remote || 'origin';
  } catch {
    return 'origin';
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: repoGitEnv(cwd), encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

/** The last line git printed about a failure. */
function gitErrorDetail(err: unknown): string {
  const stderr = (err as { stderr?: unknown } | null)?.stderr;
  const text = typeof stderr === 'string' && stderr.trim() ? stderr : err instanceof Error ? err.message : String(err);
  return text.trim().split(/\r?\n/).filter(Boolean).pop() ?? 'unknown error';
}

function refSha(cwd: string, ref: string): string | null {
  try {
    return git(cwd, ['rev-parse', '--verify', '--quiet', ref]) || null;
  } catch {
    return null;
  }
}

function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  try {
    git(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Bring `incoming` into a local ref without ever dropping local history: create it, fast-forward
 * it, or leave it alone and say so. Each update names the value it expects to replace, so a write
 * made meanwhile is kept too.
 */
function advanceLocalRef(cwd: string, label: string, localRef: string, incoming: string, quiet: boolean): void {
  const local = refSha(cwd, localRef);
  if (local === incoming) return;
  if (local !== null && !isAncestor(cwd, local, incoming)) {
    if (quiet || isAncestor(cwd, incoming, local)) return; // ahead: the next push publishes it
    console.log(git(cwd, ['rev-parse', '--is-shallow-repository']) === 'true'
      ? `  ⚠ ${label}: can't compare with the remote in a shallow clone; run 'git fetch --unshallow' there first. Kept the local one.`
      : `  ⚠ ${label}: diverged from remote (manual merge needed). Kept the local one.`);
    return;
  }
  try {
    git(cwd, ['update-ref', localRef, incoming, local ?? '']);
    if (!quiet) console.log(`  ✓ ${label}: ${local === null ? 'created from remote' : 'fast-forwarded'}`);
  } catch (err) {
    if (!quiet) console.log(`  ⚠ ${label}: not updated (${gitErrorDetail(err)})`);
  }
}

/**
 * Pull: fetch the state branches and (two-layer) notes the remote publishes, and fast-forward the
 * local refs. The remote is asked what it has first, so a missing branch doesn't stop the notes,
 * and an unreachable remote isn't mistaken for an empty one. A linked team's sync fails on an
 * unreachable remote, since resolution errors tell the user to run it.
 */
function syncPull(cwd: string, remote: string, backend: string | null, quiet: boolean, linked: boolean): void {
  const holding = `refs/squad-fetch/sync-${process.pid}-${randomUUID()}/`;
  let branches: string[];
  let notes: string[];
  try {
    const patterns = [`refs/heads/${STATE_BRANCH_PREFIX}`, `refs/heads/${STATE_BRANCH_PREFIX}/*`];
    if (backend === 'two-layer') patterns.push('refs/notes/squad*');
    const published = git(cwd, ['ls-remote', remote, ...patterns])
      .split(/\r?\n/).map((line) => line.split('\t')[1]?.trim()).filter((ref): ref is string => Boolean(ref));
    branches = published.filter((ref) => ref.startsWith('refs/heads/')).map((ref) => ref.slice('refs/heads/'.length));
    notes = published.filter((ref) => ref.startsWith('refs/notes/')).map((ref) => ref.slice('refs/notes/'.length));
    if (branches.length > 0) {
      git(cwd, ['fetch', '--quiet', remote, ...branches.map((b) => `+refs/heads/${b}:refs/remotes/${remote}/${b}`)]);
    }
  } catch (err) {
    const message = `could not fetch Squad state from '${remote}': ${gitErrorDetail(err)}`;
    if (linked) throw new Error(`squad sync: ${message}`);
    if (!quiet) console.log(`  ⚠ ${message}`);
    return;
  }

  if (branches.length === 0 && !quiet) console.log('  No remote squad-state refs found (first push will create them).');
  for (const branch of branches) {
    const incoming = refSha(cwd, `refs/remotes/${remote}/${branch}`);
    if (incoming) advanceLocalRef(cwd, branch, `refs/heads/${branch}`, incoming, quiet);
  }

  if (notes.length === 0) return;
  // Git doesn't require a fast-forward under refs/notes/, so fetching there directly would replace
  // local notes that were never pushed. Fetch them aside and compare first.
  try {
    git(cwd, ['fetch', '--quiet', '--no-tags', remote, ...notes.map((n) => `+refs/notes/${n}:${holding}${n}`)]);
    for (const note of notes) {
      const incoming = refSha(cwd, `${holding}${note}`);
      if (incoming) advanceLocalRef(cwd, `notes ${note}`, `refs/notes/${note}`, incoming, quiet);
    }
  } catch (err) {
    const message = `could not fetch Squad notes from '${remote}': ${gitErrorDetail(err)}`;
    if (linked) throw new Error(`squad sync: ${message}`);
    if (!quiet) console.log(`  ⚠ ${message}`);
  } finally {
    for (const note of notes) {
      try {
        git(cwd, ['update-ref', '-d', `${holding}${note}`]);
      } catch {
        // Best-effort cleanup; nothing reads the holding refs again.
      }
    }
  }
}

function pushStateBranches(cwd: string, remote: string, branches: string[], quiet: boolean): void {
  // Build refspecs for all state branches
  const refspecs = branches.map(b => `refs/heads/${b}:refs/heads/${b}`);

  try {
    execFileSync('git', ['push', '--no-verify', remote, ...refspecs], {
      cwd, env: repoGitEnv(cwd), encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (!quiet) console.log(`  ✓ pushed: ${branches.join(', ')}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? (err as any).stderr || err.message : String(err);
    if (msg.includes('non-fast-forward')) {
      if (!quiet) console.log(`  ⚠ push rejected (non-fast-forward). Run 'squad sync --pull' first.`);
    } else {
      if (!quiet) console.log(`  ⚠ push failed: ${msg}`);
    }
  }
}

/**
 * Push: push local state branches, and for two-layer the notes, to remote.
 */
function syncPush(cwd: string, remote: string, backend: string | null, quiet: boolean): void {
  const branches = discoverStateBranches(cwd);
  // No early return: a two-layer clone can hold notes without a state branch.
  if (branches.length === 0) {
    if (!quiet) console.log('  No local squad-state branches to push.');
  } else {
    pushStateBranches(cwd, remote, branches, quiet);
  }

  // For two-layer: also push notes
  if (backend === 'two-layer') {
    try {
      execFileSync('git', ['push', '--no-verify', remote, 'refs/notes/squad*:refs/notes/squad*'], {
        cwd, env: repoGitEnv(cwd), encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'],
      });
      if (!quiet) console.log('  ✓ notes pushed');
    } catch (err: unknown) {
      const msg = err instanceof Error ? String((err as { stderr?: unknown }).stderr || err.message) : String(err);
      // A clone with no Squad notes pushes nothing and succeeds, so any failure here is real.
      if (msg.includes('non-fast-forward') || msg.includes('fetch first')) {
        if (!quiet) console.log(`  ⚠ notes push rejected (non-fast-forward): the remote's Squad notes have history this clone doesn't have, so they were not pushed.`);
      } else if (!quiet) {
        console.log(`  ⚠ notes push failed: ${msg.trim()}`);
      }
    }
  }
}

/**
 * Main sync entrypoint.
 */
export async function runSync(options: SyncOptions): Promise<void> {
  // Recursion guard — prevent re-entry when our push triggers pre-push
  if (process.env[SQUAD_SYNC_ENV]) {
    return;
  }
  process.env[SQUAD_SYNC_ENV] = '1';

  try {
    const cwd = options.cwd || process.cwd();
    // The squad this cwd uses, as every other command resolves it: it can sit in a monorepo
    // subfolder or come from the main worktree, so the git root's .squad isn't necessarily it.
    const paths = resolveSquadPaths(cwd);
    const linked = paths?.mode === 'remote';
    // A linked project need not be a git repository itself: its state is in the team repo.
    const projectRoot = linked ? projectRepoRoot(cwd, paths) : getRepoRoot(cwd);
    const backend = detectBackend(paths?.projectDir ?? path.join(projectRoot, '.squad'));
    const quiet = options.quiet ?? false;

    // Skip sync for backends that don't need it
    if (backend === 'local' || backend === 'external' || backend === 'external-stub' || backend === null) {
      if (!quiet) console.log(`squad sync: backend is '${backend || 'local'}' — no remote sync needed.`);
      return;
    }

    const repoRoot = stateRepoRoot(cwd, projectRoot, linked);
    // For a linked team, the same remote that adoption reads published state from.
    const remote = options.remote || (linked ? stateSyncRemote(repoRoot) : resolveRemote(repoRoot));
    if (!remote) {
      if (!quiet) console.log(`squad sync: the team repo ${repoRoot} has no remote; nothing to sync.`);
      return;
    }
    const where = repoRoot === projectRoot ? '' : `, team repo: ${repoRoot}`;
    if (!quiet) console.log(`squad sync: ${options.direction} (remote: ${remote}, backend: ${backend || 'orphan'}${where})`);

    if (options.direction === 'pull' || options.direction === 'both') {
      syncPull(repoRoot, remote, backend, quiet, linked);
    }
    if (options.direction === 'push' || options.direction === 'both') {
      syncPush(repoRoot, remote, backend, quiet);
    }
  } finally {
    delete process.env[SQUAD_SYNC_ENV];
  }
}
