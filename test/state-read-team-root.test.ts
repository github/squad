/**
 * `squad_state_read` with a TEAM ROOT (#2577, #2578 review).
 *
 * The state MCP server is bound to the root it started in. A member told to read its history under
 * a different TEAM ROOT (another worktree or checkout) passes that root as `teamRoot`, and the read
 * fails instead of returning the other team's history. Worktrees of one repository on a git backend
 * share the state refs, so for them the read still succeeds.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStateMcpSession } from '../packages/squad-cli/src/cli/commands/state-mcp.js';
import { clearResolveSquadCache } from '../packages/squad-sdk/src/resolution.js';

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

/** A git repo with a committed `.squad/config.json` for `backend`. */
function team(name: string, backend: string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, '.squad'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  fs.writeFileSync(path.join(dir, '.squad', 'config.json'), JSON.stringify({ version: 1, stateBackend: backend }, null, 2));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

async function call(startDir: string, name: string, args: Record<string, unknown>) {
  clearResolveSquadCache();
  const out: Rpc[] = [];
  const session = createStateMcpSession(startDir, m => out.push(m as Rpc));
  await session.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  expect(out[0]?.error).toBeUndefined();
  return { text: out[0]?.result?.content?.[0]?.text ?? '', isError: out[0]?.result?.isError === true };
}

const KEY = 'agents/dallas/history.md';

describe('squad_state_read with teamRoot', () => {
  it('reads as before when the TEAM ROOT is the team the server serves, or none is given', async () => {
    const a = team('a', 'local');
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas in A\n' });
    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: a })).toEqual({ text: '# Dallas in A\n', isError: false });
    expect(await call(a, 'squad_state_read', { key: KEY })).toEqual({ text: '# Dallas in A\n', isError: false });
  });

  it('refuses to return another checkout\'s history when the TEAM ROOT names a different team', async () => {
    const a = team('a', 'local');
    const b = team('b', 'local');
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas in A\n' });
    fs.mkdirSync(path.join(b, '.squad', 'agents', 'dallas'), { recursive: true });
    fs.writeFileSync(path.join(b, '.squad', KEY), '# Dallas in B\n');

    const res = await call(a, 'squad_state_read', { key: KEY, teamRoot: b });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(`serves the team at ${a}, not the TEAM ROOT ${b}`);
    expect(res.text).toContain(`Read ${KEY} under that TEAM ROOT's .squad/ folder instead`);
    expect(res.text).not.toContain('Dallas in A');
  });

  it('refuses a local-backend worktree: its .squad files are its own', async () => {
    const a = team('a', 'local');
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas on main\n' });
    const wt = path.join(tmp, 'a-feature');
    git(a, 'worktree', 'add', '-q', '-b', 'feature', wt);

    const res = await call(a, 'squad_state_read', { key: KEY, teamRoot: wt });
    expect(res.isError).toBe(true);
    expect(res.text).not.toContain('Dallas on main');
  });

  it.each(['orphan', 'two-layer'])('serves a %s worktree of the same repository: the state refs are shared', async backend => {
    const a = team('a', backend);
    await call(a, 'squad_state_write', { key: KEY, content: '# Dallas on squad-state\n' });
    const wt = path.join(tmp, 'a-feature');
    git(a, 'worktree', 'add', '-q', '-b', 'feature', wt);

    expect(await call(a, 'squad_state_read', { key: KEY, teamRoot: wt })).toEqual({ text: '# Dallas on squad-state\n', isError: false });
  }, 60_000);

  it('refuses a TEAM ROOT that does not exist', async () => {
    const a = team('a', 'local');
    const missing = path.join(tmp, 'nowhere');
    const res = await call(a, 'squad_state_read', { key: KEY, teamRoot: missing });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(`the TEAM ROOT ${missing} doesn't exist here`);
  });
});
