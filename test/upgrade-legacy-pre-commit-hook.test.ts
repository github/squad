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
import { delimiter, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { commitCastingRegistryPair } from '../packages/squad-sdk/src/casting/durable-registry.js';

const execFileAsync = promisify(execFile);
const cliEntry = resolve(process.cwd(), 'packages/squad-cli/dist/cli-entry.js');
const legacyHook = readFileSync(resolve(__dirname, 'fixtures/legacy-hooks/pre-commit-before-2439.sh'), 'utf8').replace(/\r\n/g, '\n');

let tmp: string;
let repo: string;
let configHome: string;
let sharedHooks: string;
let stubCalls: string;
let developerCalls: string;
const savedEnv = new Map<string, string | undefined>();

/**
 * The environment for git and the CLI: only the repo's own config applies. Every inherited GIT_*
 * variable is dropped (command-scope config such as GIT_CONFIG_PARAMETERS or GIT_CONFIG_COUNT,
 * GIT_TEMPLATE_DIR, GIT_DIR and the like), the global and system config are replaced by an empty
 * file, and the template dir is empty. Otherwise an absolute core.hooksPath or a hook template
 * from the developer's setup would make init and upgrade write hooks outside this test, and the
 * fixture under .git/hooks wouldn't be the hook git runs.
 *
 * The installed post-commit hook runs whichever `squad` is first on PATH, so a stub comes first:
 * a commit here must never start the developer's own CLI.
 */
function isolatedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    // PATH is spelled Path on Windows; keep a single one.
    if (!/^GIT_/i.test(name) && !/^PATH$/i.test(name)) env[name] = value;
  }
  return {
    ...env,
    PATH: [join(tmp, 'stub-bin'), process.env['PATH'] ?? ''].join(delimiter),
    GIT_CONFIG_GLOBAL: join(tmp, 'empty.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TEMPLATE_DIR: join(tmp, 'empty-template'),
    SQUAD_SYNC_ACTIVE: '',
    ...extra,
  };
}

/** Stand in for the developer's environment during one test; restored in afterEach. */
function setInherited(name: string, value: string): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  process.env[name] = value;
}

/** Bounded, so a prompt or a stuck hook fails the test instead of hanging the run. */
const git = (...args: string[]) =>
  execFileSync('git', args, {
    cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, killSignal: 'SIGKILL',
    env: isolatedEnv({ GIT_TERMINAL_PROMPT: '0' }),
  }).trim();

/** A `squad` command in `dir` that only records its arguments in `log`. */
function recordingSquad(dir: string, log: string): void {
  mkdirSync(dir);
  writeFileSync(join(dir, 'squad'), `#!/bin/sh\necho "$*" >> '${log.replace(/\\/g, '/')}'\n`, { mode: 0o755 });
}

const calls = (log: string) => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);

async function squad(...args: string[]): Promise<void> {
  await execFileAsync('node', [cliEntry, ...args], {
    cwd: repo,
    env: isolatedEnv({
      NODE_NO_WARNINGS: '1',
      NO_COLOR: '1',
      // Keep the CLI's config and profile writes inside the test dir.
      APPDATA: configHome,
      LOCALAPPDATA: configHome,
      XDG_CONFIG_HOME: configHome,
    }),
    timeout: 120_000,
    killSignal: 'SIGKILL',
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
  mkdirSync(join(tmp, 'empty-template'));
  stubCalls = join(tmp, 'stub-calls.log');
  recordingSquad(join(tmp, 'stub-bin'), stubCalls);
  // Stand in for a developer whose setup points every repo at shared hooks, through each way git
  // takes config and templates from the environment. All of it is disposable, inside tmp.
  sharedHooks = join(tmp, 'shared-hooks');
  mkdirSync(sharedHooks);
  const shared = sharedHooks.replace(/\\/g, '/');
  writeFileSync(join(tmp, 'developer.gitconfig'), `[core]\n\thooksPath = ${shared}\n`);
  setInherited('GIT_CONFIG_GLOBAL', join(tmp, 'developer.gitconfig'));
  setInherited('GIT_CONFIG_PARAMETERS', `'core.hookspath'='${shared}'`);
  setInherited('GIT_CONFIG_COUNT', '1');
  setInherited('GIT_CONFIG_KEY_0', 'core.hooksPath');
  setInherited('GIT_CONFIG_VALUE_0', shared);
  const developerTemplate = join(tmp, 'developer-template');
  mkdirSync(join(developerTemplate, 'hooks'), { recursive: true });
  writeFileSync(join(developerTemplate, 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  setInherited('GIT_TEMPLATE_DIR', developerTemplate);
  developerCalls = join(tmp, 'developer-calls.log');
  recordingSquad(join(tmp, 'developer-bin'), developerCalls);
  setInherited('PATH', [join(tmp, 'developer-bin'), process.env['PATH'] ?? ''].join(delimiter));
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'README.md'), '# repo\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
});

afterEach(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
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
    mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
    writeFileSync(hook, legacyHook, { mode: 0o755 });

    // The legacy guard refuses the casting pair, as reported. Only the pair: its `routing/` pattern
    // is a folder, and never matched the staged `.squad/routing.md`.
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

    // Governed mutable state is still refused, each kind on its own.
    for (const file of ['decisions.md', 'agents/ripley/history.md', 'memory/notes.md', 'identity/now.md']) {
      mkdirSync(dirname(join(repo, '.squad', file)), { recursive: true });
      writeFileSync(join(repo, '.squad', file), 'new entry\n');
      git('add', '-f', `.squad/${file}`);
      expect(git('diff', '--cached', '--name-only')).toBe(`.squad/${file}`);
      expect(() => git('commit', '-qm', `${file} in the working tree`), file).toThrow(/refusing to commit two-layer state/);
      git('reset', '-q');
    }

    // The developer's shared hooks were never touched.
    expect(readdirSync(sharedHooks)).toEqual([]);
    // The post-commit hook ran the stub, never the developer's squad.
    expect(calls(stubCalls)).toContain('sync --quiet');
    expect(calls(developerCalls)).toEqual([]);
  });
});
