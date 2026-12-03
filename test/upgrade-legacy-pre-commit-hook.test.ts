/**
 * #2172: `squad upgrade` on an existing two-layer install refreshes the legacy
 * pre-commit guard, which blocked `casting/` and `routing/`, and the complete
 * casting registry pair can then be committed on the source branch (#2439).
 *
 * Runs the built CLI end to end, as a user would. The legacy hook is the exact
 * file that Squad installed before #2439 (fixtures/legacy-hooks).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { commitCastingRegistryPair } from '../packages/squad-sdk/src/casting/durable-registry.js';

const execFileAsync = promisify(execFile);
const cliEntry = resolve(process.cwd(), 'packages/squad-cli/dist/cli-entry.js');
const legacyHook = readFileSync(resolve(__dirname, 'fixtures/legacy-hooks/pre-commit-before-2439.sh'), 'utf8').replace(/\r\n/g, '\n');

let tmp: string;
let repo: string;
let configHome: string;
let sharedHooks: string;
let savedGlobalConfig: string | undefined;

/**
 * Git, and the CLI's own git calls, see only the repo's config: not the developer's ~/.gitconfig,
 * which may set an absolute core.hooksPath (then init and upgrade would write the shared hooks, and
 * the fixture under .git/hooks wouldn't be the hook that runs), and not the system config.
 */
const isolatedGit = () => ({ GIT_CONFIG_GLOBAL: join(tmp, 'empty.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' });

const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...isolatedGit(), SQUAD_SYNC_ACTIVE: '' } }).trim();

async function squad(...args: string[]): Promise<void> {
  await execFileAsync('node', [cliEntry, ...args], {
    cwd: repo,
    env: {
      ...process.env,
      NODE_NO_WARNINGS: '1',
      NO_COLOR: '1',
      // Keep the CLI's config and profile writes inside the test dir.
      APPDATA: configHome,
      LOCALAPPDATA: configHome,
      XDG_CONFIG_HOME: configHome,
      ...isolatedGit(),
      SQUAD_SYNC_ACTIVE: '',
    },
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

/**
 * Write the next revision of the casting registry pair (registry, history and commit marker)
 * through the atomic protocol, plus routing, and stage them.
 */
function stageCastingPair(): void {
  const castingDir = join(repo, '.squad', 'casting');
  mkdirSync(castingDir, { recursive: true });
  const current = (name: string) => {
    const file = join(castingDir, name);
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  };
  const previousRegistry = current('registry.json');
  const previousHistory = current('history.json');
  const revision = (previousRegistry ? Number((JSON.parse(previousRegistry) as { revision?: number }).revision ?? 0) : 0) + 1;
  commitCastingRegistryPair(castingDir, previousRegistry, {
    schema: 'squad-agent-provenance/v1', schema_version: 1, revision,
    generated_at: '2026-12-03T00:00:00.000Z', agents: {},
  }, previousHistory, { assignment_cast_snapshots: {}, universe_usage_history: [] }, revision);
  expect(existsSync(join(castingDir, 'registry-history.commit.json'))).toBe(true);
  writeFileSync(join(repo, '.squad', 'routing.md'), `# Routing (revision ${revision})\n`);
  git('add', '.squad/casting', '.squad/routing.md');
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'squad-legacy-hook-'));
  repo = join(tmp, 'repo');
  configHome = join(tmp, 'config');
  mkdirSync(repo, { recursive: true });
  mkdirSync(configHome, { recursive: true });
  writeFileSync(join(tmp, 'empty.gitconfig'), '');
  // Stand in for a developer whose global config points every repo at a shared hooks folder.
  sharedHooks = join(tmp, 'shared-hooks');
  mkdirSync(sharedHooks);
  writeFileSync(join(tmp, 'developer.gitconfig'), `[core]\n\thooksPath = ${sharedHooks.replace(/\\/g, '/')}\n`);
  savedGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = join(tmp, 'developer.gitconfig');
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'README.md'), '# repo\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
});

afterEach(() => {
  if (savedGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = savedGlobalConfig;
  rmSync(tmp, { recursive: true, force: true });
});

describe('squad upgrade refreshes a legacy two-layer pre-commit hook (#2172)', () => {
  it('replaces the casting/routing guard and lets the complete casting pair be committed', { timeout: 300_000 }, async () => {
    // An existing two-layer install...
    await squad('init', '--no-workflows', '--state-backend', 'two-layer');
    git('add', '-A');
    git('commit', '-qm', 'squad init');
    // ...whose pre-commit hook is still the one installed before #2439. It is the hook git runs.
    expect(resolve(repo, git('rev-parse', '--git-path', 'hooks'))).toBe(join(repo, '.git', 'hooks'));
    const hook = join(repo, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, legacyHook, { mode: 0o755 });

    // The legacy guard refuses the casting pair, as reported.
    stageCastingPair();
    expect(() => git('commit', '-qm', 'casting pair under the legacy hook')).toThrow(/refusing to commit two-layer state/);
    git('reset', '-q');

    await squad('upgrade');

    const refreshed = readFileSync(hook, 'utf8');
    expect(refreshed).not.toMatch(/casting\/\|routing\//);
    expect(refreshed).toMatch(/memory\/\|identity\//);
    expect(refreshed.match(/# --- squad-sync-hook ---/g)?.length).toBe(1);

    // The complete pair commits on the source branch.
    stageCastingPair();
    git('commit', '-qm', 'casting pair after upgrade');
    const committed = git('show', '--name-only', '--format=', 'HEAD').split('\n');
    expect(committed).toEqual(expect.arrayContaining([
      '.squad/casting/registry.json',
      '.squad/casting/history.json',
      '.squad/casting/registry-history.commit.json',
      '.squad/routing.md',
    ]));

    // Governed mutable state is still refused.
    writeFileSync(join(repo, '.squad', 'decisions.md'), '# Decisions\n\nnew entry\n');
    git('add', '-f', '.squad/decisions.md');
    expect(() => git('commit', '-qm', 'decisions in the working tree')).toThrow(/refusing to commit two-layer state/);

    // The developer's shared hooks were never touched.
    expect(readdirSync(sharedHooks)).toEqual([]);
  });
});
