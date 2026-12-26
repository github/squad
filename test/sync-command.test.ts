/**
 * `squad sync` command — basic unit coverage.
 *
 * Gap 1 from iteration-2 smoke: post-commit hook invokes `squad sync --quiet`
 * but the subcommand did not exist. This test confirms the entrypoint resolves
 * and exits cleanly on local/worktree backends (no-op), and that it correctly
 * detects an orphan-style backend without crashing when there is no remote.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { clearResolveSquadCache, resolveSquadState } from '@bradygaster/squad-sdk';
import { runSync } from '../packages/squad-cli/src/cli/commands/sync.js';

function mkRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-sync-cmd-'));
  execFileSync('git', ['init', '-q', '-b', 'main', dir], { stdio: ['pipe', 'pipe', 'pipe'] });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# t\n');
  execFileSync('git', ['-C', dir, 'add', '.']);
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'init']);
  fs.mkdirSync(path.join(dir, '.squad'), { recursive: true });
  return dir;
}

describe('squad sync command', () => {
  let dir: string;
  beforeEach(() => { dir = mkRepo(); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('no-ops cleanly when backend is local', async () => {
    fs.writeFileSync(path.join(dir, '.squad', 'config.json'),
      JSON.stringify({ version: 1, stateBackend: 'local' }, null, 2));
    await expect(runSync({ direction: 'both', cwd: dir, quiet: true })).resolves.toBeUndefined();
  });

  it('no-ops cleanly when no .squad/config.json exists', async () => {
    fs.rmSync(path.join(dir, '.squad'), { recursive: true, force: true });
    await expect(runSync({ direction: 'both', cwd: dir, quiet: true })).resolves.toBeUndefined();
  });

  it('runs without throwing for two-layer backend even with no remote configured', async () => {
    fs.writeFileSync(path.join(dir, '.squad', 'config.json'),
      JSON.stringify({ version: 1, stateBackend: 'two-layer' }, null, 2));
    // No remote — fetch will fail silently inside syncPull; push will report "no branches".
    await expect(runSync({ direction: 'both', cwd: dir, quiet: true })).resolves.toBeUndefined();
  });
});

describe('squad sync in a linked project on a git backend (#2320)', () => {
  // The team repo holds the state branch, so sync must push and pull there, not in the project.
  let root: string;
  const git = (cwd: string, args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  const identify = (dir: string) => {
    git(dir, ['config', 'user.name', 'Test']);
    git(dir, ['config', 'user.email', 'test@example.com']);
  };
  const cloneTeam = (remote: string, name: string) => {
    const dir = path.join(root, name);
    git(root, ['clone', '-q', remote, dir]);
    identify(dir);
    return dir;
  };
  const linkProject = (name: string, team: string, stateBackend: string) => {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, '.squad'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.squad', 'config.json'), JSON.stringify({ version: 1, teamRoot: `../${team}`, stateBackend }));
    git(root, ['init', '-q', '-b', 'main', dir]);
    identify(dir);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'init']);
    return dir;
  };
  const write = (project: string, key: string, content: string) => {
    clearResolveSquadCache();
    resolveSquadState(project)!.backend.write(key, content);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-sync-linked-'));
    clearResolveSquadCache();
  });
  afterEach(() => {
    clearResolveSquadCache();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(['orphan', 'two-layer'])('%s: pushes and pulls the team repo state', { timeout: 60_000 }, async (stateBackend) => {
    const remote = path.join(root, 'team.git');
    git(root, ['init', '-q', '--bare', '-b', 'main', remote]);
    const seed = path.join(root, 'seed');
    fs.mkdirSync(path.join(seed, '.squad'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.squad', 'team.md'), '# Team\n');
    git(root, ['init', '-q', '-b', 'main', seed]);
    identify(seed);
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'team']);
    git(seed, ['push', '-q', remote, 'main']);

    // Project A writes state into its team clone and pushes it.
    const teamA = cloneTeam(remote, 'team-a');
    const projectA = linkProject('project-a', 'team-a', stateBackend);
    write(projectA, 'decisions/inbox/first.md', '# First\n');
    await runSync({ direction: 'push', cwd: projectA, quiet: true });
    expect(git(remote, ['show', 'squad-state:decisions/inbox/first.md'])).toBe('# First');
    expect(git(projectA, ['for-each-ref', '--format=%(refname)', 'refs/heads/squad-state'])).toBe('');

    // Project B links to a separate clone that is now behind; pulling brings in A's newer state.
    const teamB = cloneTeam(remote, 'team-b');
    const projectB = linkProject('project-b', 'team-b', stateBackend);
    write(projectA, 'decisions/inbox/second.md', '# Second\n');
    await runSync({ direction: 'push', cwd: projectA, quiet: true });
    expect(git(teamB, ['rev-parse', 'origin/squad-state'])).not.toBe(git(teamA, ['rev-parse', 'squad-state']));

    clearResolveSquadCache();
    await runSync({ direction: 'pull', cwd: projectB, quiet: true });
    expect(git(teamB, ['rev-parse', 'squad-state'])).toBe(git(teamA, ['rev-parse', 'squad-state']));
    expect(git(teamB, ['show', 'squad-state:decisions/inbox/second.md'])).toBe('# Second');
  });

  /** A bare team remote with one commit on main, no Squad state yet. */
  const bareTeam = () => {
    const remote = path.join(root, 'team.git');
    git(root, ['init', '-q', '--bare', '-b', 'main', remote]);
    const seed = path.join(root, 'seed');
    fs.mkdirSync(path.join(seed, '.squad'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.squad', 'team.md'), '# Team\n');
    git(root, ['init', '-q', '-b', 'main', seed]);
    identify(seed);
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'team']);
    git(seed, ['push', '-q', remote, 'main']);
    return remote;
  };
  /** The two-layer notes blob on `repo`'s refs/notes/squad (one note, on the root commit). */
  const notesOf = (repo: string, team: string): Record<string, string> =>
    JSON.parse(git(repo, ['show', `refs/notes/squad:${git(team, ['rev-list', '--max-parents=0', 'HEAD'])}`])) as Record<string, string>;

  it('two-layer: a fresh clone adopts the published notes, so its new note reaches the remote on sync --push', { timeout: 60_000 }, async () => {
    const remote = bareTeam();
    const teamA = cloneTeam(remote, 'team-a');
    const projectA = linkProject('project-a', 'team-a', 'two-layer');
    write(projectA, 'decisions/inbox/first.md', '# First\n');
    await runSync({ direction: 'push', cwd: projectA, quiet: true });
    expect(notesOf(remote, teamA)).toHaveProperty(['decisions/inbox/first.md']);

    // A clone never fetches refs/notes/*: before #2351's fix, team B's first note started a new
    // notes history, its push was rejected without a word, and the remote kept only the first note.
    const teamB = cloneTeam(remote, 'team-b');
    expect(git(teamB, ['for-each-ref', '--format=%(refname)', 'refs/notes'])).toBe('');
    const projectB = linkProject('project-b', 'team-b', 'two-layer');
    write(projectB, 'decisions/inbox/second.md', '# Second\n');
    await runSync({ direction: 'push', cwd: projectB, quiet: true });

    const notes = notesOf(remote, teamB);
    expect(notes).toHaveProperty(['decisions/inbox/first.md']);
    expect(notes).toHaveProperty(['decisions/inbox/second.md']);
    expect(git(remote, ['rev-parse', 'refs/notes/squad'])).toBe(git(teamB, ['rev-parse', 'refs/notes/squad']));
    expect(git(remote, ['show', 'squad-state:decisions/inbox/second.md'])).toBe('# Second');
  });

  it('two-layer: reports a rejected notes push instead of swallowing it', { timeout: 60_000 }, async () => {
    const remote = bareTeam();
    cloneTeam(remote, 'team-a');
    const projectA = linkProject('project-a', 'team-a', 'two-layer');
    write(projectA, 'decisions/inbox/first.md', '# First\n');
    await runSync({ direction: 'push', cwd: projectA, quiet: true });

    cloneTeam(remote, 'team-b');
    const projectB = linkProject('project-b', 'team-b', 'two-layer');
    write(projectB, 'decisions/inbox/second.md', '# Second\n');
    // A moves on and pushes first, so B's state branch and notes are both behind.
    write(projectA, 'decisions/inbox/third.md', '# Third\n');
    await runSync({ direction: 'push', cwd: projectA, quiet: true });

    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.join(' ')); });
    try {
      await runSync({ direction: 'push', cwd: projectB });
    } finally {
      log.mockRestore();
    }
    expect(lines.join('\n')).toMatch(/notes push rejected \(non-fast-forward\)/);
  });

  it('--remote picks where to pull from, even when the remote resolution would use is unreachable', { timeout: 60_000 }, async () => {
    const remote = bareTeam();
    cloneTeam(remote, 'team-a');
    const projectA = linkProject('project-a', 'team-a', 'orphan');
    write(projectA, 'decisions/inbox/first.md', '# First\n');
    await runSync({ direction: 'push', cwd: projectA, quiet: true });

    // A fresh --single-branch clone: no state yet, origin unreachable, the same remote as `backup`.
    const teamB = path.join(root, 'team-b');
    git(root, ['clone', '-q', '--single-branch', '--branch', 'main', remote, teamB]);
    identify(teamB);
    git(teamB, ['remote', 'set-url', 'origin', path.join(root, 'unreachable.git')]);
    git(teamB, ['remote', 'add', 'backup', remote]);
    const projectB = linkProject('project-b', 'team-b', 'orphan');

    clearResolveSquadCache();
    await runSync({ direction: 'pull', remote: 'backup', cwd: projectB, quiet: true });
    expect(git(teamB, ['rev-parse', 'squad-state'])).toBe(git(remote, ['rev-parse', 'squad-state']));
  });

  it('syncs the team repo for a linked squad in a monorepo subfolder', { timeout: 60_000 }, async () => {
    const remote = bareTeam();
    const team = cloneTeam(remote, 'team');
    // The project's squad lives in packages/app, not at the repository root.
    const mono = path.join(root, 'mono');
    const app = path.join(mono, 'packages', 'app');
    fs.mkdirSync(path.join(app, '.squad'), { recursive: true });
    fs.writeFileSync(path.join(app, '.squad', 'config.json'),
      JSON.stringify({ version: 1, teamRoot: path.relative(app, team).replace(/\\/g, '/'), stateBackend: 'orphan' }));
    git(root, ['init', '-q', '-b', 'main', mono]);
    identify(mono);
    git(mono, ['add', '-A']);
    git(mono, ['commit', '-q', '-m', 'init']);

    write(app, 'decisions/inbox/sub.md', '# Sub\n');
    await runSync({ direction: 'push', cwd: app, quiet: true });
    expect(git(remote, ['show', 'squad-state:decisions/inbox/sub.md'])).toBe('# Sub');
    expect(git(mono, ['for-each-ref', '--format=%(refname)', 'refs/heads/squad-state'])).toBe('');
  });
});
