/**
 * Git hooks export GIT_DIR (absolute in a linked worktree), GIT_INDEX_FILE and friends. Git obeys
 * them over the working directory, so a git call meant for a linked team's repo would read and
 * write the project's repository instead (#2685).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearResolveSquadCache, resolveSquadState } from '../packages/squad-sdk/src/resolution.js';
import { repoGitEnv } from '../packages/squad-sdk/src/git-env.js';
import { runSync } from '../packages/squad-cli/src/cli/commands/sync.js';
import { runNotesPromote } from '../packages/squad-cli/src/cli/commands/notes.js';

const LOCATION_VARS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_QUARANTINE_PATH',
];

let root: string;
let team: string;
let project: string;

/** Git for the test itself: never affected by the variables under test. */
function git(cwd: string, ...args: string[]): string {
  const env = { ...process.env };
  for (const name of LOCATION_VARS) delete env[name];
  return execFileSync('git', args, { cwd, env, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'README.md'), `# ${dir}\n`);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
}

const stateRefs = (repo: string, ...gitOptions: string[]) =>
  git(repo, ...gitOptions, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/squad-state', 'refs/remotes', 'refs/notes', 'refs/squad-fetch');

/** What git exports to a hook that runs in the project. */
function enterProjectHook(): void {
  const gitDir = realpathSync.native(join(project, '.git'));
  vi.stubEnv('GIT_DIR', gitDir);
  vi.stubEnv('GIT_INDEX_FILE', join(gitDir, 'index'));
}

function link(stateBackend: string): void {
  writeFileSync(join(project, '.squad', 'config.json'), JSON.stringify({ version: 1, teamRoot: '../team', stateBackend }));
}

beforeEach(() => {
  for (const name of LOCATION_VARS) vi.stubEnv(name, undefined);
  root = mkdtempSync(join(tmpdir(), 'squad-linked-git-env-'));
  team = join(root, 'team');
  project = join(root, 'project');
  mkdirSync(join(team, '.squad'), { recursive: true });
  writeFileSync(join(team, '.squad', 'team.md'), '# Team\n');
  initRepo(team);
  mkdirSync(join(project, '.squad'), { recursive: true });
  link('orphan');
  initRepo(project);
  clearResolveSquadCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearResolveSquadCache();
  rmSync(root, { recursive: true, force: true });
});

describe('a linked team\'s git calls ignore an inherited GIT_DIR (#2685)', () => {
  it.each(['orphan', 'two-layer'])('%s: state is written to and read from the team repo', (stateBackend) => {
    link(stateBackend);
    enterProjectHook();
    const { backend } = resolveSquadState(project)!;
    backend.write('decisions.md', '# Decisions\n');
    expect(backend.read('decisions.md')).toBe('# Decisions\n');

    expect(stateRefs(project)).toBe('');
    expect(git(team, 'show', 'squad-state:decisions.md')).toBe('# Decisions');
    if (stateBackend === 'two-layer') expect(git(team, 'for-each-ref', 'refs/notes/squad')).not.toBe('');
  });

  it('every other variable that relocates a repository is ignored too', () => {
    const projectGit = realpathSync.native(join(project, '.git'));
    enterProjectHook();
    vi.stubEnv('GIT_WORK_TREE', project);
    vi.stubEnv('GIT_COMMON_DIR', projectGit);
    vi.stubEnv('GIT_OBJECT_DIRECTORY', join(projectGit, 'objects'));
    vi.stubEnv('GIT_ALTERNATE_OBJECT_DIRECTORIES', join(projectGit, 'objects'));
    vi.stubEnv('GIT_NAMESPACE', 'elsewhere');
    resolveSquadState(project)!.backend.write('decisions.md', '# Decisions\n');

    expect(stateRefs(project)).toBe('');
    expect(git(team, 'show', 'squad-state:decisions.md')).toBe('# Decisions');
  });

  it('a real hook in a linked worktree of the project writes to the team repo', () => {
    // The case from the issue: git itself exports the variables here, none are set by the test.
    const worktree = join(root, 'project-wt');
    git(project, 'worktree', 'add', '-q', '-b', 'wt', worktree);
    const out = join(root, 'hook-env.json');
    const hooks = join(root, 'hooks');
    mkdirSync(hooks);
    const hook = join(hooks, 'post-commit');
    const script = join(root, 'dump-env.cjs');
    writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env))\n`);
    writeFileSync(hook, `#!/bin/sh\n"${process.execPath.replace(/\\/g, '/')}" "${script.replace(/\\/g, '/')}"\n`);
    chmodSync(hook, 0o755);
    git(worktree, '-c', `core.hooksPath=${hooks.replace(/\\/g, '/')}`, 'commit', '-q', '--allow-empty', '-m', 'run the hook');
    const exported = JSON.parse(execFileSync(process.execPath, ['-e', `process.stdout.write(require('fs').readFileSync(${JSON.stringify(out)}, 'utf8'))`], { encoding: 'utf-8' })) as Record<string, string>;
    expect(exported['GIT_DIR']).toBeTruthy();

    for (const name of LOCATION_VARS) if (exported[name] !== undefined) vi.stubEnv(name, exported[name]);
    resolveSquadState(worktree)!.backend.write('decisions.md', '# Decisions\n');

    expect(stateRefs(project)).toBe('');
    expect(git(team, 'show', 'squad-state:decisions.md')).toBe('# Decisions');
  });

  it('squad notes promote looks for notes in the team repo', async () => {
    link('two-layer');
    git(team, 'notes', '--ref=squad/ripley', 'add', '-m', '{}', 'HEAD');
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => void lines.push(args.join(' ')));
    enterProjectHook();
    await runNotesPromote(project, ['--dry-run']);
    expect(lines.join('\n')).toContain('squad/ripley');
  });

  it('state can be written while the project receives a push', () => {
    const objects = join(project, '.git', 'objects', 'tmp_objdir-incoming-x');
    mkdirSync(objects);
    enterProjectHook();
    vi.stubEnv('GIT_OBJECT_DIRECTORY', objects);
    vi.stubEnv('GIT_QUARANTINE_PATH', objects);
    resolveSquadState(project)!.backend.write('decisions.md', '# Decisions\n');
    expect(git(team, 'show', 'squad-state:decisions.md')).toBe('# Decisions');
  });

  it('a write fails when the team repo disappears, instead of reaching another repository', () => {
    initRepo(root); // a repository around both
    const { backend } = resolveSquadState(project)!;
    enterProjectHook();
    rmSync(join(team, '.git'), { recursive: true, force: true });
    expect(() => backend.write('decisions.md', '# Decisions\n')).toThrow();
    expect(stateRefs(project)).toBe('');
    expect(stateRefs(root)).toBe('');
  });

  it('without a linked team, the inherited variables still choose the repository', () => {
    // GIT_DIR set on purpose, in a project that has a `.git` of its own.
    writeFileSync(join(project, '.squad', 'config.json'), JSON.stringify({ version: 1, stateBackend: 'orphan' }));
    const other = join(root, 'other');
    initRepo(other);
    vi.stubEnv('GIT_DIR', join(other, '.git'));
    resolveSquadState(project)!.backend.write('decisions.md', '# Decisions\n');
    expect(git(other, 'show', 'squad-state:decisions.md')).toBe('# Decisions');
    expect(stateRefs(project)).toBe('');
  });

  it('preserves the inherited override when a previously linked repo is used unlinked', () => {
    const linkedBackend = resolveSquadState(project)!.backend;
    writeFileSync(join(team, '.squad', 'config.json'), JSON.stringify({ version: 1, stateBackend: 'orphan' }));
    clearResolveSquadCache();
    const other = join(root, 'other');
    initRepo(other);
    vi.stubEnv('GIT_DIR', join(other, '.git'));

    resolveSquadState(team)!.backend.write('unlinked.md', '# Unlinked\n');
    linkedBackend.write('linked.md', '# Linked\n');

    expect(git(other, 'show', 'squad-state:unlinked.md')).toBe('# Unlinked');
    expect(git(team, 'show', 'squad-state:linked.md')).toBe('# Linked');
    expect(git(team, 'ls-tree', '--name-only', 'squad-state')).toBe('linked.md');
    expect(git(other, 'ls-tree', '--name-only', 'squad-state')).toBe('unlinked.md');
    expect(stateRefs(project)).toBe('');
  });

  it('a team dir without a repository is still refused', () => {
    rmSync(join(team, '.git'), { recursive: true, force: true });
    enterProjectHook();
    expect(() => resolveSquadState(project)).toThrow(/not in a git repository/);
    expect(stateRefs(project)).toBe('');
  });

  describe('with a remote', () => {
    let teamRemote: string;

    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      link('two-layer');
      teamRemote = join(root, 'team.git');
      git(root, 'init', '-q', '--bare', '-b', 'main', teamRemote);
      git(team, 'remote', 'add', 'origin', teamRemote);
      git(team, 'push', '-q', '-u', 'origin', 'main');
      const projectRemote = join(root, 'project.git');
      git(root, 'init', '-q', '--bare', '-b', 'main', projectRemote);
      git(project, 'remote', 'add', 'origin', projectRemote);
    });

    it('squad sync pushes the team repo\'s state to the team remote', async () => {
      resolveSquadState(project)!.backend.write('decisions.md', '# Decisions\n');
      clearResolveSquadCache();
      enterProjectHook();
      await runSync({ direction: 'push', cwd: project, quiet: true });

      expect(git(root, '--git-dir', teamRemote, 'rev-parse', 'refs/heads/squad-state')).toBe(git(team, 'rev-parse', 'refs/heads/squad-state'));
      expect(git(root, '--git-dir', teamRemote, 'rev-parse', 'refs/notes/squad')).toBe(git(team, 'rev-parse', 'refs/notes/squad'));
      expect(stateRefs(root, '--git-dir', join(root, 'project.git'))).toBe('');
    });

    it('a fresh clone adopts the published state, and squad sync pulls into the team repo', async () => {
      resolveSquadState(project)!.backend.write('decisions.md', '# One\n');
      git(team, 'push', '-q', 'origin', 'squad-state', 'refs/notes/squad');
      const published = git(team, 'rev-parse', 'refs/heads/squad-state');
      rmSync(team, { recursive: true, force: true });
      git(root, 'clone', '-q', '--single-branch', teamRemote, team);
      git(team, 'config', 'user.name', 'Test');
      git(team, 'config', 'user.email', 'test@example.com');
      mkdirSync(join(team, '.squad'), { recursive: true });
      clearResolveSquadCache();
      enterProjectHook();

      expect(resolveSquadState(project)!.backend.read('decisions.md')).toBe('# One\n');
      expect(git(team, 'rev-parse', 'refs/heads/squad-state')).toBe(published);

      git(team, 'update-ref', '-d', 'refs/heads/squad-state');
      await runSync({ direction: 'pull', cwd: project, quiet: true });
      expect(git(team, 'rev-parse', 'refs/heads/squad-state')).toBe(published);
      expect(stateRefs(project)).toBe('');
    });
  });
});

describe('repoGitEnv', () => {
  it('drops what relocates a repository and keeps the rest', () => {
    const env = Object.fromEntries(LOCATION_VARS.map((name) => [name, 'x']));
    const kept = { PATH: '/bin', GIT_SSH_COMMAND: 'ssh -i key', GIT_CONFIG_COUNT: '0', GIT_AUTHOR_NAME: 'A' };
    expect(repoGitEnv({ cwd: team, linked: true }, { ...env, ...kept })).toEqual({ ...kept, GIT_CEILING_DIRECTORIES: root });
  });

  it('leaves the environment alone for any repository but a linked team\'s', () => {
    const env = { GIT_DIR: '/elsewhere/.git', PATH: '/bin' };
    expect(repoGitEnv({ cwd: project, linked: false }, env)).toEqual(env);
  });

  it('matches names the way the platform does: in any case only on Windows', () => {
    const ceiling = { GIT_CEILING_DIRECTORIES: root };
    const expected = process.platform === 'win32' ? { Path: 'y', ...ceiling } : { Git_Dir: 'x', Path: 'y', ...ceiling };
    expect(repoGitEnv({ cwd: team, linked: true }, { Git_Dir: 'x', Path: 'y' })).toEqual(expected);
  });
});
