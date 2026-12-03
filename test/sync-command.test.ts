/**
 * `squad sync` command — basic unit coverage.
 *
 * Gap 1 from iteration-2 smoke: post-commit hook invokes `squad sync --quiet`
 * but the subcommand did not exist. This test confirms the entrypoint resolves
 * and exits cleanly on local/worktree backends (no-op), and that it correctly
 * detects an orphan-style backend without crashing when there is no remote.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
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
});
