/**
 * `squad_state_read` with a TEAM ROOT (#2577, #2578 review).
 *
 * The state MCP server is bound to the root it started in. A member told to read its history under
 * a TEAM ROOT passes that root as `teamRoot`, and the read fails unless the server can confirm it
 * serves that team: the same team directory (as the root or its `.squad` folder), or another
 * worktree of the served repository whose own config selects the same git-ref backend, since
 * worktrees share those refs. Everything else fails closed, and the refusal names no paths.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStateMcpSession } from '../packages/squad-cli/src/cli/commands/state-mcp.js';
import { clearResolveSquadCache, resolveExternalStateDir } from '../packages/squad-sdk/src/resolution.js';

type Rpc = { id?: number; result?: { content?: Array<{ text: string }>; isError?: boolean }; error?: { message: string } };

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-team-root-'));
});

afterEach(() => {
  clearResolveSquadCache();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

const writeConfig = (dir: string, config: Record<string, unknown>) =>
  fs.writeFileSync(path.join(dir, '.squad', 'config.json'), JSON.stringify({ version: 1, ...config }, null, 2));

/** A git repo with a committed `.squad/config.json` for `backend`. */
function team(name: string, backend: string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, '.squad'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  writeConfig(dir, { stateBackend: backend });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** A worktree of `repo` on a new branch, optionally with its own committed `.squad/config.json`. */
function worktree(repo: string, config?: Record<string, unknown>): string {
  const wt = path.join(tmp, `${path.basename(repo)}-feature`);
  git(repo, 'worktree', 'add', '-q', '-b', 'feature', wt);
  if (config) {
    writeConfig(wt, config);
    git(wt, 'commit', '-q', '-am', 'feature config');
  }
  return wt;
}

/** A directory link; a junction on Windows, which needs no privilege. */
const link = (target: string, at: string) => fs.symlinkSync(target, at, 'junction');

async function call(startDir: string, name: string, args: Record<string, unknown>) {
  clearResolveSquadCache();
  const out: Rpc[] = [];
  const session = createStateMcpSession(startDir, m => out.push(m as Rpc));
  await session.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  expect(out[0]?.error).toBeUndefined();
  return { text: out[0]?.result?.content?.[0]?.text ?? '', isError: out[0]?.result?.isError === true };
}

const KEY = 'agents/dallas/history.md';
// A fixed text, so no refusal names a path or says whether it exists; it says what to do next,
// with a disk copy only where it's current (the local backend).
const REFUSED = 'Not read: this squad_state server cannot confirm that it serves the team at that TEAM ROOT. ' +
  'Check that TEAM ROOT is right. If that team keeps its state in files (its config.json, if it has one, ' +
  'sets no `teamRoot` other than ".", no `stateLocation` of "external", and no `stateBackend` other than "local", ' +
  `"worktree", "external" or "external-stub"), read ${KEY} under its squad folder; otherwise don't use a disk copy: ask the coordinator for it.`;

describe('squad_state_read with teamRoot', () => {
  it('reads as before when the TEAM ROOT is the served team, as the root or its .squad folder, or none is given', async () => {
    const a = team('a', 'local');
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas in A\n' });
    const served = { text: '# Dallas in A\n', isError: false };
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: a })).toEqual(served);
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: path.join(a, '.squad') })).toEqual(served);
    expect(await call(a, 'squad_state_read', { key: KEY })).toEqual(served);
  });

  it('refuses another checkout, without returning either team\'s history or naming a path', async () => {
    const a = team('a', 'local');
    const b = team('b', 'local');
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas in A\n' });
    fs.mkdirSync(path.join(b, '.squad', 'agents', 'dallas'), { recursive: true });
    fs.writeFileSync(path.join(b, '.squad', KEY), '# Dallas in B\n');

    for (const teamRoot of [b, path.join(b, '.squad')]) {
      const res = await call(a, 'squad_state_read', { key: KEY, teamRoot });
      expect(res).toEqual({ text: REFUSED, isError: true });
    }
  });

  it('refuses a local-backend worktree: its .squad files are its own', async () => {
    const a = team('a', 'local');
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas on main\n' });
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: worktree(a) })).toEqual({ text: REFUSED, isError: true });
  });

  it.each(['orphan', 'two-layer'])('serves a %s worktree whose config selects the same backend: the state refs are shared', async backend => {
    const a = team('a', backend);
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas on squad-state\n' });
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: worktree(a) })).toEqual({ text: '# Dallas on squad-state\n', isError: false });
  }, 60_000);

  it('refuses a worktree of the same repository that selects a different backend', async () => {
    const a = team('a', 'orphan');
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas on squad-state\n' });
    const wt = worktree(a, { stateBackend: 'local' });
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: wt })).toEqual({ text: REFUSED, isError: true });
  }, 60_000);

  it('refuses a worktree whose config links another team', async () => {
    const a = team('a', 'orphan');
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas on squad-state\n' });
    const wt = worktree(a, { stateBackend: 'orphan', teamRoot: path.join(tmp, 'elsewhere') });
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: wt })).toEqual({ text: REFUSED, isError: true });
  }, 60_000);

  it('refuses a TEAM ROOT that does not exist, without naming it', async () => {
    const a = team('a', 'local');
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: path.join(tmp, 'nowhere') })).toEqual({ text: REFUSED, isError: true });
  });

  it('refuses a squad-folder TEAM ROOT that is not the served squad dir, such as a missing .ai-team next to .squad', async () => {
    const a = team('a', 'local');
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas in A\n' });
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: path.join(a, '.ai-team') })).toEqual({ text: REFUSED, isError: true });
  });

  it('serves a worktree whose config says teamRoot ".", the "not linked" sentinel', async () => {
    const a = team('a', 'orphan');
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas on squad-state\n' });
    const wt = worktree(a, { stateBackend: 'orphan', teamRoot: '.' });
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: wt })).toEqual({ text: '# Dallas on squad-state\n', isError: false });
  }, 60_000);

  it('serves a worktree of a legacy .ai-team team on a git backend', async () => {
    const a = path.join(tmp, 'legacy');
    fs.mkdirSync(path.join(a, '.ai-team'), { recursive: true });
    git(a, 'init', '-q', '-b', 'main');
    git(a, 'config', 'user.name', 'Test');
    git(a, 'config', 'user.email', 'test@example.com');
    fs.writeFileSync(path.join(a, '.ai-team', 'config.json'), JSON.stringify({ version: 1, stateBackend: 'orphan' }));
    git(a, 'add', '-A');
    git(a, 'commit', '-q', '-m', 'init');
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas on squad-state\n' });
    const wt = worktree(a);
    const served = { text: '# Dallas on squad-state\n', isError: false };
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: wt })).toEqual(served);
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: path.join(wt, '.ai-team') })).toEqual(served);
  }, 60_000);

  // On a git backend the state is in a repository's refs, so a squad dir alone proves nothing.
  it.each(['orphan', 'two-layer'])('%s: refuses another repository whose .squad is a link to the served one', async backend => {
    const a = team('a', backend);
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas in A\n' });
    const b = path.join(tmp, 'b');
    fs.mkdirSync(b);
    git(b, 'init', '-q', '-b', 'main');
    link(path.join(a, '.squad'), path.join(b, '.squad'));
    for (const teamRoot of [b, path.join(b, '.squad')]) {
      expect(await call(a, 'squad_state_read', { key: KEY, teamRoot })).toEqual({ text: REFUSED, isError: true });
    }
    // And the other way round: a server started in B keeps its state in B's refs, not A's.
    expect(await call(b, 'squad_state_read', { key: KEY, teamRoot: a })).toEqual({ text: REFUSED, isError: true });
  }, 60_000);

  it('refuses a worktree whose .squad is a link to another team', async () => {
    const a = team('a', 'orphan');
    const b = team('b', 'orphan');
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas in A\n' });
    const wt = worktree(a);
    fs.rmSync(path.join(wt, '.squad'), { recursive: true });
    link(path.join(b, '.squad'), path.join(wt, '.squad'));
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: wt })).toEqual({ text: REFUSED, isError: true });
  }, 60_000);

  it('refuses a nested repository at the served path inside a worktree', async () => {
    const mono = path.join(tmp, 'mono');
    const api = path.join(mono, 'packages', 'api');
    fs.mkdirSync(path.join(api, '.squad'), { recursive: true });
    git(mono, 'init', '-q', '-b', 'main');
    git(mono, 'config', 'user.name', 'Test');
    git(mono, 'config', 'user.email', 'test@example.com');
    writeConfig(api, { stateBackend: 'orphan' });
    git(mono, 'add', '-A');
    git(mono, 'commit', '-q', '-m', 'init');
    await call(api, 'squad_state_write', { key: KEY, content: '# Dallas on squad-state\n' });
    const nested = path.join(worktree(mono), 'packages', 'api');
    git(nested, 'init', '-q', '-b', 'main');
    expect(await call(api, 'squad_state_read', { key: KEY, teamRoot: nested })).toEqual({ text: REFUSED, isError: true });
  }, 60_000);

  it('refuses a registered worktree path that now holds another repository', async () => {
    const a = team('a', 'orphan');
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas in A\n' });
    const wt = worktree(a);
    fs.rmSync(path.join(wt, '.git'));
    git(wt, 'init', '-q', '-b', 'main');
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: wt })).toEqual({ text: REFUSED, isError: true });
  }, 60_000);

  it('serves a linked team whose files sit directly in its root, with no .squad folder', async () => {
    const project = team('project', 'local');
    const shared = path.join(tmp, 'shared-team');
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'team.md'), '# Team\n');
    writeConfig(project, { teamRoot: shared });
    await call(project, 'squad_state_write', { key: KEY, content: '# Dallas, shared\n' });
    expect(await call(project, 'squad_state_read', { key: KEY, teamRoot: shared })).toEqual({ text: '# Dallas, shared\n', isError: false });
  });

  // The state is in the team repository's refs, so that is the store a TEAM ROOT must match (#2320).
  it.each(['orphan', 'two-layer'])('%s: serves a linked team from its own repository, and refuses the project', async backend => {
    const shared = team('shared-team', backend);
    const project = team('project', backend);
    writeConfig(project, { stateBackend: backend, teamRoot: shared });
    await call(project, 'squad_state_write', { key: KEY, content: '# Dallas, shared\n' });
    const served = { text: '# Dallas, shared\n', isError: false };
    expect(await call(project, 'squad_state_read', { key: KEY, teamRoot: shared })).toEqual(served);
    expect(await call(project, 'squad_state_read', { key: KEY, teamRoot: worktree(shared) })).toEqual(served);
    expect(await call(project, 'squad_state_read', { key: KEY, teamRoot: project })).toEqual({ text: REFUSED, isError: true });
  }, 60_000);

  // `squad externalize` moves the state out of .squad; the TEAM ROOT is still the folder that holds .squad.
  it.each(['local', 'orphan'])('%s: serves an externalized team by its TEAM ROOT, and refuses another team', async backend => {
    vi.stubEnv('APPDATA', path.join(tmp, 'appdata'));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tmp, 'appdata'));
    vi.stubEnv('HOME', path.join(tmp, 'appdata'));
    const a = team('a', backend);
    const external = { stateBackend: backend, teamRoot: '.', stateLocation: 'external', projectKey: 'team-root-a' };
    writeConfig(a, external);
    const b = team('b', backend);
    writeConfig(b, external);
    const externalDir = resolveExternalStateDir('team-root-a');
    expect(externalDir.startsWith(tmp)).toBe(true);
    expect((await call(a, 'squad_state_health', {})).text).toContain(`Team squad dir: ${externalDir}`);
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas, external\n' });
    const served = { text: '# Dallas, external\n', isError: false };
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: a })).toEqual(served);
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: path.join(a, '.squad') })).toEqual(served);
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: b })).toEqual({ text: REFUSED, isError: true });
  }, 60_000);

  it('takes .SQUAD as the squad folder exactly when the file system does', async () => {
    const a = team('a', 'local');
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas in A\n' });
    const upper = path.join(a, '.SQUAD');
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: upper }))
      .toEqual(fs.existsSync(upper) ? { text: '# Dallas in A\n', isError: false } : { text: REFUSED, isError: true });
  });

  it('serves the same subfolder squad in another worktree of a monorepo, and nothing else there', async () => {
    const mono = path.join(tmp, 'mono');
    const api = path.join(mono, 'packages', 'api');
    fs.mkdirSync(path.join(api, '.squad'), { recursive: true });
    git(mono, 'init', '-q', '-b', 'main');
    git(mono, 'config', 'user.name', 'Test');
    git(mono, 'config', 'user.email', 'test@example.com');
    fs.writeFileSync(path.join(api, '.squad', 'config.json'), JSON.stringify({ version: 1, stateBackend: 'orphan' }));
    git(mono, 'add', '-A');
    git(mono, 'commit', '-q', '-m', 'init');
    await call(api, 'squad_state_write', { key: KEY, content: '# Dallas on squad-state\n' });
    const wt = worktree(mono);
    expect(await call(api, 'squad_state_read', { key: KEY, teamRoot: path.join(wt, 'packages', 'api') }))
      .toEqual({ text: '# Dallas on squad-state\n', isError: false });
    expect(await call(api, 'squad_state_read', { key: KEY, teamRoot: wt })).toEqual({ text: REFUSED, isError: true });
  }, 60_000);
});
