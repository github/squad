/**
 * A linked team's git backend that can't be opened is an error, not a reason to use the project's
 * own folder (#2351 review): state written there would never reach the team.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// `git rev-parse --git-dir` is what opening a git backend runs; the checks on the team repo before it don't.
const broken = vi.hoisted(() => ({ on: false }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFileSync: ((file: string, args: string[], ...rest: unknown[]) => {
      if (broken.on && file === 'git' && args.includes('--git-dir')) throw new Error('fatal: simulated git failure');
      return (actual.execFileSync as (...a: unknown[]) => unknown)(file, args, ...rest);
    }) as typeof actual.execFileSync,
  };
});

import { execFileSync } from 'node:child_process';
import { clearResolveSquadCache, resolveSquadState } from '../packages/squad-sdk/src/resolution.js';

let root: string;

function repo(name: string, config: Record<string, unknown>): string {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, '.squad'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.squad', 'team.md'), '# Team\n');
  fs.writeFileSync(path.join(dir, '.squad', 'config.json'), JSON.stringify({ version: 1, ...config }));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-no-fallback-'));
  clearResolveSquadCache();
});

afterEach(() => {
  broken.on = false;
  vi.restoreAllMocks();
  clearResolveSquadCache();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe.each(['orphan', 'two-layer'])('%s backend that cannot be opened', (stateBackend) => {
  it('is an error for a linked team, which names the team repo and the cause', () => {
    const team = repo('team', { stateBackend });
    const project = repo('project', { stateBackend, teamRoot: '../team' });
    expect(resolveSquadState(project)?.backend.name).toBe(stateBackend);

    broken.on = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let message = '';
    try {
      resolveSquadState(project);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain(`State backend '${stateBackend}' failed in `);
    expect(message).toContain(path.basename(team));
    expect(message).toContain('simulated git failure');
    expect(warn).not.toHaveBeenCalled();
  });

  it('still falls back to local with a warning for a project with its own team', () => {
    const project = repo('project', { stateBackend });
    broken.on = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(resolveSquadState(project)?.backend.name).toBe('local');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Falling back to 'local'"));
  });
});
