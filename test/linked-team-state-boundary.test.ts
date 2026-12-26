/**
 * A linked team on a git state backend writes its state into the team repo, and only
 * into it (#2320). The team repo's git top level must be the team repo itself, compared
 * canonically; containing the team dir is not enough.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { clearResolveSquadCache, resolveSquadState } from '../packages/squad-sdk/src/resolution.js';

// Outside this checkout: anywhere under it, `git rev-parse` would find the Squad repo itself.
let root: string;

const git = (cwd: string, args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test', ...args], {
    cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'README.md'), '# repo\n');
  git(dir, ['init']);
  // The state backends run git themselves (commit-tree), so the identity must be in the repo's
  // config, not only on this helper's command line: CI runners have no global identity.
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'init']);
}

function makeTeam(dir: string): void {
  mkdirSync(join(dir, '.squad'), { recursive: true });
  writeFileSync(join(dir, '.squad', 'team.md'), '# Team\n');
}

function makeProject(teamRoot: string, stateBackend = 'orphan'): string {
  const project = join(root, 'project');
  mkdirSync(join(project, '.squad'), { recursive: true });
  writeFileSync(join(project, '.squad', 'config.json'), JSON.stringify({ version: 1, teamRoot, stateBackend }));
  return project;
}

function linkDir(target: string, link: string): void {
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

const real = (p: string) => realpathSync.native(p);
const same = (a: string, b: string) =>
  process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

/** The repository the resolved git backend runs in (the same fields state-backend-store.ts reads). */
function stateRepo(ctx: NonNullable<ReturnType<typeof resolveSquadState>>): string {
  const b = ctx.backend as unknown as { cwd?: string; repoRoot?: string; orphan?: { cwd?: string } };
  const dir = b.orphan?.cwd ?? b.cwd ?? b.repoRoot;
  if (!dir) throw new Error(`backend ${ctx.backend.name} exposes no repository`);
  return dir;
}

/** No state ref of any git backend was created in `repo`. */
function expectNoStateRefs(repo: string): void {
  expect(git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/squad-state', 'refs/notes'])).toBe('');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'squad-linked-boundary-'));
  clearResolveSquadCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  clearResolveSquadCache();
  rmSync(root, { recursive: true, force: true });
});

describe('linked team on a git state backend: repository boundary (#2320)', () => {
  describe('uses the team repo when its git root is the team repo', () => {
    it.each([
      ['a relative teamRoot', () => '../team'],
      ['an absolute teamRoot', () => join(root, 'team')],
      ["a teamRoot that names the team's .squad dir", () => '../team/.squad'],
      ['a teamRoot with a .. segment that lands on the team repo', () => '../other/../team'],
    ])('%s', (_label, teamRoot) => {
      const team = join(root, 'team');
      makeTeam(team);
      initRepo(team);
      mkdirSync(join(root, 'other'));
      const project = makeProject(teamRoot());

      const ctx = resolveSquadState(project);
      expect(ctx).not.toBeNull();
      expect(same(real(stateRepo(ctx!)), real(team)), `${stateRepo(ctx!)} vs ${real(team)}`).toBe(true);
    });

    it('a team repo that is a linked git worktree', () => {
      const main = join(root, 'team-main');
      makeTeam(main);
      initRepo(main);
      const worktree = join(root, 'team-wt');
      git(main, ['worktree', 'add', '-b', 'team-wt', worktree]);
      const project = makeProject('../team-wt');

      const ctx = resolveSquadState(project);
      expect(same(real(stateRepo(ctx!)), real(worktree)), `${stateRepo(ctx!)} vs ${real(worktree)}`).toBe(true);
    });

    it('a teamRoot that is a symlink or junction to a team repo of its own', () => {
      const team = join(root, 'team');
      makeTeam(team);
      initRepo(team);
      linkDir(team, join(root, 'team-link'));
      const project = makeProject('../team-link');

      const ctx = resolveSquadState(project);
      expect(same(real(stateRepo(ctx!)), real(team)), `${stateRepo(ctx!)} vs ${real(team)}`).toBe(true);
    });

    it.runIf(process.platform === 'win32').each([
      ['the team repo', ''],
      ["the team's .squad dir (spelled .SQUAD)", '\\.SQUAD'],
    ])('[platform: win32] a teamRoot naming %s, with a different drive-letter and path case', (_label, suffix) => {
      const team = join(root, 'team');
      makeTeam(team);
      initRepo(team);
      const absolute = real(team);
      const respelled = absolute[0]!.toLowerCase() + absolute.slice(1).toUpperCase() + suffix;
      expect(respelled.slice(0, absolute.length)).not.toBe(absolute);
      const project = makeProject(respelled);

      const ctx = resolveSquadState(project);
      expect(same(real(stateRepo(ctx!)), absolute), `${stateRepo(ctx!)} vs ${absolute}`).toBe(true);
    });
  });

  describe("keeps repoRoot at the project's repository; only the state backend moves to the team repo", () => {
    it.each(['orphan', 'two-layer'])('%s', (stateBackend) => {
      const team = join(root, 'team');
      makeTeam(team);
      initRepo(team);
      const project = makeProject('../team', stateBackend);
      initRepo(project);

      const ctx = resolveSquadState(project)!;
      expect(same(real(ctx.repoRoot), real(project)), `${ctx.repoRoot} vs ${real(project)}`).toBe(true);
      expect(same(real(stateRepo(ctx)), real(team)), `${stateRepo(ctx)} vs ${real(team)}`).toBe(true);
      expect(same(real(ctx.stateRepoRoot), real(team)), `${ctx.stateRepoRoot} vs ${real(team)}`).toBe(true);
    });

    it('an unlinked project keeps stateRepoRoot equal to repoRoot', () => {
      const project = join(root, 'solo');
      makeTeam(project);
      writeFileSync(join(project, '.squad', 'config.json'), JSON.stringify({ version: 1, stateBackend: 'orphan' }));
      initRepo(project);

      const ctx = resolveSquadState(project)!;
      expect(ctx.stateRepoRoot).toBe(ctx.repoRoot);
      expect(same(real(stateRepo(ctx)), real(project))).toBe(true);
    });
  });

  describe("a fresh clone of the team repo keeps the team's published state", () => {
    /** A team repo published to a bare remote, with `key` written on its squad-state branch. */
    function publishTeam(key: string, content: string): string {
      const remote = join(root, 'team.git');
      git(root, ['init', '-q', '--bare', '-b', 'main', remote]);
      const seed = join(root, 'seed');
      makeTeam(seed);
      initRepo(seed);
      const seedProject = join(root, 'seed-project');
      mkdirSync(join(seedProject, '.squad'), { recursive: true });
      writeFileSync(join(seedProject, '.squad', 'config.json'), JSON.stringify({ version: 1, teamRoot: '../seed', stateBackend: 'orphan' }));
      resolveSquadState(seedProject)!.backend.write(key, content);
      clearResolveSquadCache();
      git(seed, ['push', remote, 'HEAD:refs/heads/main', 'refs/heads/squad-state:refs/heads/squad-state']);
      return remote;
    }

    function cloneTeam(remote: string, dir: string): void {
      git(root, ['clone', '-q', remote, dir]);
      git(dir, ['config', 'user.name', 'Test']);
      git(dir, ['config', 'user.email', 'test']);
    }

    it.each(['orphan', 'two-layer'])('%s: adopts origin/squad-state instead of starting an empty branch', { timeout: 60_000 }, (stateBackend) => {
      const remote = publishTeam('decisions/inbox/published.md', '# Published\n');
      const team = join(root, 'team');
      cloneTeam(remote, team);
      expect(git(team, ['for-each-ref', '--format=%(refname)', 'refs/heads/squad-state'])).toBe('');
      const published = git(team, ['rev-parse', 'origin/squad-state']);
      const project = makeProject('../team', stateBackend);

      const ctx = resolveSquadState(project)!;
      expect(git(team, ['rev-parse', 'squad-state'])).toBe(published);
      expect(ctx.backend.read('decisions/inbox/published.md')).toBe('# Published\n');

      ctx.backend.write('decisions/inbox/local.md', '# Local\n');
      // The new write builds on the published state, so it can be pushed without diverging.
      git(team, ['merge-base', '--is-ancestor', published, 'squad-state']);
    });

    it('fails instead of picking one when remotes disagree, and creates no branch', { timeout: 60_000 }, () => {
      const remote = publishTeam('decisions/inbox/published.md', '# Published\n');
      const team = join(root, 'team');
      cloneTeam(remote, team);
      // A second remote whose squad-state is a different commit.
      const other = join(root, 'other.git');
      git(root, ['clone', '-q', '--bare', remote, other]);
      const otherWork = join(root, 'other-work');
      cloneTeam(other, otherWork);
      git(otherWork, ['fetch', '-q', 'origin', 'squad-state:squad-state']);
      const diverged = git(otherWork, ['commit-tree', '-m', 'diverge', '-p', 'squad-state', 'squad-state^{tree}']);
      git(otherWork, ['push', '-q', 'origin', `${diverged}:refs/heads/squad-state`]);
      git(team, ['remote', 'add', 'other', other]);
      git(team, ['fetch', '-q', 'other']);
      const project = makeProject('../team');

      expect(() => resolveSquadState(project)).toThrow(/no local squad-state branch and its remotes disagree/);
      expect(git(team, ['for-each-ref', '--format=%(refname)', 'refs/heads/squad-state'])).toBe('');
    });

    it('starts a new branch when no remote has published state', { timeout: 60_000 }, () => {
      const team = join(root, 'team');
      makeTeam(team);
      initRepo(team);
      const project = makeProject('../team');

      const ctx = resolveSquadState(project)!;
      expect(git(team, ['for-each-ref', '--format=%(refname)', 'refs/heads/squad-state'])).toBe('');
      ctx.backend.write('decisions/inbox/first.md', '# First\n');
      expect(git(team, ['show', 'squad-state:decisions/inbox/first.md'])).toBe('# First');
    });

    it.each(['orphan', 'two-layer'])('%s: a --single-branch clone fetches the published squad-state before first use', { timeout: 60_000 }, (stateBackend) => {
      const remote = publishTeam('decisions/inbox/published.md', '# Published\n');
      const team = join(root, 'team');
      git(root, ['clone', '-q', '--single-branch', '--branch', 'main', remote, team]);
      git(team, ['config', 'user.name', 'Test']);
      git(team, ['config', 'user.email', 'test']);
      // The clone has no trace of the state branch, not even a remote-tracking ref.
      expect(git(team, ['for-each-ref', '--format=%(refname)'])).not.toContain('squad-state');
      const published = git(remote, ['rev-parse', 'squad-state']);
      const project = makeProject('../team', stateBackend);

      const ctx = resolveSquadState(project)!;
      expect(git(team, ['rev-parse', 'squad-state'])).toBe(published);
      expect(ctx.backend.read('decisions/inbox/published.md')).toBe('# Published\n');
      ctx.backend.write('decisions/inbox/local.md', '# Local\n');
      git(team, ['merge-base', '--is-ancestor', published, 'squad-state']);
    });

    it('checks the remote, then starts a new branch when the remote has no published state', { timeout: 60_000 }, () => {
      const remote = join(root, 'team.git');
      git(root, ['init', '-q', '--bare', '-b', 'main', remote]);
      const seed = join(root, 'seed');
      makeTeam(seed);
      initRepo(seed);
      git(seed, ['push', '-q', remote, 'HEAD:refs/heads/main']);
      const team = join(root, 'team');
      cloneTeam(remote, team);
      const project = makeProject('../team');

      const ctx = resolveSquadState(project)!;
      expect(git(team, ['for-each-ref', '--format=%(refname)', 'refs/heads/squad-state'])).toBe('');
      ctx.backend.write('decisions/inbox/first.md', '# First\n');
      expect(git(team, ['show', 'squad-state:decisions/inbox/first.md'])).toBe('# First');
    });

    it.each(['orphan', 'two-layer'])('%s: fails clearly, and creates no branch, when a --single-branch clone cannot reach its remote', { timeout: 60_000 }, (stateBackend) => {
      const remote = publishTeam('decisions/inbox/published.md', '# Published\n');
      const team = join(root, 'team');
      git(root, ['clone', '-q', '--single-branch', '--branch', 'main', remote, team]);
      git(team, ['remote', 'set-url', 'origin', join(root, 'unreachable.git')]);
      const project = makeProject('../team', stateBackend);

      expect(() => resolveSquadState(project)).toThrow(/could not check 'origin' for the team's published state[\s\S]*squad sync --pull/);
      expect(git(team, ['for-each-ref', '--format=%(refname)', 'refs/heads/squad-state'])).toBe('');
    });

    it('offline, an orphan clone still adopts its remote-tracking squad-state; a two-layer clone fails, since its notes need the remote', { timeout: 60_000 }, () => {
      const remote = publishTeam('decisions/inbox/published.md', '# Published\n');
      const team = join(root, 'team');
      cloneTeam(remote, team);
      const published = git(team, ['rev-parse', 'origin/squad-state']);
      git(team, ['remote', 'set-url', 'origin', join(root, 'unreachable.git')]);

      expect(() => resolveSquadState(makeProject('../team', 'two-layer'))).toThrow(/squad sync --pull/);
      expect(git(team, ['for-each-ref', '--format=%(refname)', 'refs/heads/squad-state'])).toBe('');

      rmSync(join(root, 'project'), { recursive: true, force: true });
      clearResolveSquadCache();
      const ctx = resolveSquadState(makeProject('../team', 'orphan'))!;
      expect(git(team, ['rev-parse', 'squad-state'])).toBe(published);
      expect(ctx.backend.read('decisions/inbox/published.md')).toBe('# Published\n');
    });
  });

  describe('fails closed instead of writing into another repository', () => {
    const outer = () => join(root, 'outer');
    const nestedTeam = () => join(outer(), 'teams', 'team');
    const setupNested = () => {
      initRepo(outer());
      makeTeam(nestedTeam());
    };

    it.each([
      ['a relative teamRoot', () => '../outer/teams/team'],
      ['an absolute teamRoot', () => nestedTeam()],
      ['a teamRoot with .. traversal', () => '../outer/teams/x/../team'],
    ])('a non-git team dir inside another repository, via %s', (_label, teamRoot) => {
      setupNested();
      const project = makeProject(teamRoot());

      expect(() => resolveSquadState(project)).toThrow(/is not the root of a git repository: it is inside the repository at/);
      expectNoStateRefs(outer());
    });

    it.each(['orphan', 'two-layer'])('the same refusal on the %s backend', (stateBackend) => {
      setupNested();
      const project = makeProject('../outer/teams/team', stateBackend);

      expect(() => resolveSquadState(project)).toThrow(/is not the root of a git repository/);
      expectNoStateRefs(outer());
    });

    it('a teamRoot symlink or junction to a non-git team dir inside another repository', () => {
      setupNested();
      linkDir(nestedTeam(), join(root, 'team-link'));
      const project = makeProject('../team-link');

      expect(() => resolveSquadState(project)).toThrow(/is not the root of a git repository/);
      expectNoStateRefs(outer());
    });

    it("a team .squad that is a symlink or junction into another repository", () => {
      const other = join(root, 'other-repo');
      makeTeam(other);
      initRepo(other);
      const team = join(root, 'team');
      initRepo(team);
      linkDir(join(other, '.squad'), join(team, '.squad'));
      const project = makeProject('../team');

      expect(() => resolveSquadState(project)).toThrow(/squad dir resolves to .*outside the team repo/);
      expectNoStateRefs(other);
      expectNoStateRefs(team);
    });

    it.each(['orphan', 'two-layer'])('a stale teamRoot naming an existing repository with no team squad dir (%s)', (stateBackend) => {
      const unrelated = join(root, 'unrelated');
      initRepo(unrelated);
      const project = makeProject('../unrelated', stateBackend);

      expect(() => resolveSquadState(project)).toThrow(/there is no team squad directory at/);
      expectNoStateRefs(unrelated);
    });

    it('a team root that is not in any git repository', () => {
      makeTeam(join(root, 'team'));
      const project = makeProject('../team');

      expect(() => resolveSquadState(project)).toThrow(/team root is not in a git repository/);
    });

    it('a team root that does not exist', () => {
      const project = makeProject('../missing-team');

      expect(() => resolveSquadState(project)).toThrow(/team root does not exist or cannot be resolved/);
    });
  });

  it("still refuses to modify or delete the team's state root", () => {
    const team = join(root, 'team');
    makeTeam(team);
    initRepo(team);
    const project = makeProject('../team');

    const ctx = resolveSquadState(project)!;
    const rootError = /Squad state root.*cannot be modified or deleted/i;
    expect(() => ctx.storage.deleteSync(ctx.paths.teamSquadDir)).toThrow(rootError);
    expect(() => ctx.storage.deleteDirSync(ctx.paths.teamSquadDir)).toThrow(rootError);
    expect(() => ctx.storage.writeSync(ctx.paths.teamSquadDir, 'x')).toThrow(rootError);
    expect(dirname(ctx.paths.teamSquadDir)).toBe(team);
  });
});

describe('adopting published state safely (#2351 review)', () => {
  /** A bare team remote. With `two-layer`, the seed's write also publishes the notes ref. */
  function publish(stateBackend: 'orphan' | 'two-layer', extraCommit = false): string {
    const remote = join(root, 'team.git');
    git(root, ['init', '-q', '--bare', '-b', 'main', remote]);
    const seed = join(root, 'seed');
    makeTeam(seed);
    initRepo(seed);
    if (extraCommit) {
      writeFileSync(join(seed, 'NOTES.md'), 'second commit\n');
      git(seed, ['add', '-A']);
      git(seed, ['commit', '-m', 'second']);
    }
    const seedProject = join(root, 'seed-project');
    mkdirSync(join(seedProject, '.squad'), { recursive: true });
    writeFileSync(join(seedProject, '.squad', 'config.json'), JSON.stringify({ version: 1, teamRoot: '../seed', stateBackend }));
    resolveSquadState(seedProject)!.backend.write('decisions/inbox/published.md', '# Published\n');
    clearResolveSquadCache();
    const refs = ['HEAD:refs/heads/main', 'refs/heads/squad-state:refs/heads/squad-state'];
    if (stateBackend === 'two-layer') refs.push('refs/notes/squad:refs/notes/squad');
    git(seed, ['push', '-q', remote, ...refs]);
    return remote;
  }

  const clone = (remote: string, extra: string[] = []): string => {
    const team = join(root, 'team');
    git(root, ['clone', '-q', ...extra, remote, team]);
    git(team, ['config', 'user.name', 'Test']);
    git(team, ['config', 'user.email', 'test']);
    return team;
  };
  const refs = (repo: string, prefix: string) => git(repo, ['for-each-ref', '--format=%(refname)', prefix]);

  it('refuses a teamRoot that is a git directory planted in a folder, before running any of its commands', () => {
    // A folder with HEAD, objects/, refs/ and a config whose core.worktree makes git treat it as a
    // repository, and whose remote runs a command on fetch.
    const target = join(root, 'target.git');
    git(root, ['init', '-q', '--bare', target]);
    const planted = join(root, 'project-tree', 'vendor', 'team');
    git(root, ['init', '-q', '--bare', planted]);
    const marker = join(root, 'uploadpack-ran');
    git(planted, ['config', 'core.bare', 'false']);
    git(planted, ['config', 'core.worktree', '.']);
    git(planted, ['config', 'remote.origin.url', target]);
    git(planted, ['config', 'remote.origin.uploadpack', `touch '${marker.replace(/\\/g, '/')}'; git-upload-pack`]);
    mkdirSync(join(planted, '.squad'), { recursive: true });
    writeFileSync(join(planted, '.squad', 'team.md'), '# Team\n');
    const project = makeProject('../project-tree/vendor/team');

    expect(() => resolveSquadState(project)).toThrow(/has no \.git of its own/);
    expect(existsSync(marker)).toBe(false);
    expect(refs(planted, 'refs/heads/squad-state')).toBe('');
  });

  it('adopts the published branch through a remote whose name contains a slash', { timeout: 60_000 }, () => {
    const remote = publish('orphan');
    const team = clone(remote, ['--single-branch', '--branch', 'main', '--origin', 'team/origin']);
    const ctx = resolveSquadState(makeProject('../team'))!;
    expect(git(team, ['rev-parse', 'squad-state'])).toBe(git(remote, ['rev-parse', 'squad-state']));
    expect(ctx.backend.read('decisions/inbox/published.md')).toBe('# Published\n');
  });

  it('uses the only remote when there is no origin and HEAD is detached', { timeout: 60_000 }, () => {
    const remote = publish('orphan');
    const team = clone(remote, ['--single-branch', '--branch', 'main', '--origin', 'upstream']);
    git(team, ['checkout', '-q', '--detach']);
    resolveSquadState(makeProject('../team'));
    expect(git(team, ['rev-parse', 'squad-state'])).toBe(git(remote, ['rev-parse', 'squad-state']));
  });

  it('fails instead of guessing when several remotes could hold the state, none of them origin', { timeout: 60_000 }, () => {
    const remote = publish('orphan');
    const team = clone(remote, ['--single-branch', '--branch', 'main', '--origin', 'upstream']);
    git(team, ['remote', 'add', 'backup', remote]);
    git(team, ['checkout', '-q', '--detach']);
    expect(() => resolveSquadState(makeProject('../team'))).toThrow(/can't tell which of its remotes \(backup, upstream\)[\s\S]*squad sync --pull --remote/);
    expect(refs(team, 'refs/heads/squad-state')).toBe('');
  });

  it('two-layer: adopts the published notes through a holding ref, and fetches nothing else under refs/notes/', { timeout: 60_000 }, () => {
    const remote = publish('two-layer');
    const team = clone(remote);
    const ctx = resolveSquadState(makeProject('../team', 'two-layer'))!;
    expect(git(team, ['rev-parse', 'refs/notes/squad'])).toBe(git(remote, ['rev-parse', 'refs/notes/squad']));
    expect(refs(team, 'refs/notes/')).toBe('refs/notes/squad');
    expect(refs(team, 'refs/squad-fetch/')).toBe('');
    expect(ctx.backend.read('decisions/inbox/published.md')).toBe('# Published\n');
  });

  it('two-layer: adopts the notes even when the branch is already local (a clone first used with orphan)', { timeout: 60_000 }, () => {
    const remote = publish('two-layer');
    const team = clone(remote);
    resolveSquadState(makeProject('../team', 'orphan'));
    expect(refs(team, 'refs/heads/squad-state')).toBe('refs/heads/squad-state');
    expect(refs(team, 'refs/notes/')).toBe('');

    rmSync(join(root, 'project'), { recursive: true, force: true });
    clearResolveSquadCache();
    resolveSquadState(makeProject('../team', 'two-layer'));
    expect(git(team, ['rev-parse', 'refs/notes/squad'])).toBe(git(remote, ['rev-parse', 'refs/notes/squad']));
  });

  it("two-layer: doesn't import per-agent notes refs, which would block the backend's own ref", { timeout: 60_000 }, () => {
    const remote = publish('orphan');
    // An agent's note published under refs/notes/squad/<agent>, and no backend notes ref.
    const agentWork = join(root, 'agent-work');
    git(root, ['clone', '-q', remote, agentWork]);
    git(agentWork, ['notes', '--ref=squad/alice', 'add', '-m', '{"agent":"alice"}', 'HEAD']);
    git(agentWork, ['push', '-q', 'origin', 'refs/notes/squad/alice']);
    const team = clone(remote);
    const ctx = resolveSquadState(makeProject('../team', 'two-layer'))!;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    ctx.backend.write('decisions/inbox/local.md', '# Local\n');
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/notes write failed/);
    expect(refs(team, 'refs/notes/')).toBe('refs/notes/squad');
  });

  it("two-layer: never replaces the clone's own notes", { timeout: 60_000 }, () => {
    const remote = publish('two-layer');
    const team = clone(remote);
    const rootCommit = git(team, ['rev-list', '--max-parents=0', 'HEAD']);
    git(team, ['notes', '--ref=squad', 'add', '-m', '{"decisions/inbox/mine.md":"# Mine\\n"}', rootCommit]);
    const mine = git(team, ['rev-parse', 'refs/notes/squad']);
    resolveSquadState(makeProject('../team', 'two-layer'));
    expect(git(team, ['rev-parse', 'refs/notes/squad'])).toBe(mine);
  });

  it('two-layer: refuses to adopt notes into a shallow clone, whose root commit is not the one they are on', { timeout: 60_000 }, () => {
    const remote = publish('two-layer', true);
    const team = clone(pathToFileURL(remote).href, ['--depth', '1']);
    expect(git(team, ['rev-parse', '--is-shallow-repository'])).toBe('true');
    expect(() => resolveSquadState(makeProject('../team', 'two-layer'))).toThrow(/shallow clone[\s\S]*fetch --unshallow/);
    expect(refs(team, 'refs/notes/')).toBe('');
  });

  it("doesn't fetch anything when asked not to adopt", { timeout: 60_000 }, () => {
    const remote = publish('two-layer');
    const team = clone(remote, ['--single-branch', '--branch', 'main']);
    git(team, ['remote', 'set-url', 'origin', join(root, 'unreachable.git')]);
    const ctx = resolveSquadState(makeProject('../team', 'two-layer'), undefined, { adoptPublishedState: false })!;
    expect(same(real(ctx.stateRepoRoot), real(team))).toBe(true);
    expect(refs(team, 'refs/heads/squad-state')).toBe('');
    expect(refs(team, 'refs/notes/')).toBe('');
  });
});
