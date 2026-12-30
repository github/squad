/**
 * Pull requests install from the committed root lockfile (#2615).
 *
 * squad-ci.yml's `test` job used to repair package-lock.json and run `npm install`, so a PR could
 * build and test a tree different from the one release verification proves with a clean `npm ci`.
 * The job now runs `npm ci` with no repair and then checks the lockfiles are unchanged. These tests
 * read the steps from the workflow and run them against a small npm workspace: a lockfile that is
 * in sync installs and stays byte-identical, and a manifest-only change (what a per-workspace
 * Dependabot PR produces) fails before build and tests, where the old repair-plus-install path
 * passed and rewrote the lockfile.
 */

import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

type Step = { name?: string; uses?: string; run?: string; 'working-directory'?: string };
type Workflow = { jobs: Record<string, { steps?: Step[] }> };

const ROOT = path.resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflow = parse(readFileSync(path.join(ROOT, '.github', 'workflows', 'squad-ci.yml'), 'utf8')) as Workflow;
const steps = workflow.jobs['test']?.steps ?? [];
const stepIndex = (name: string) => steps.findIndex((step) => step.name === name);
const runIndex = (command: string) => steps.findIndex((step) => step.run?.trim() === command);
const INSTALL = 'Install dependencies';
const GUARD = 'Verify installs left the committed lockfiles unchanged';
const install = steps[stepIndex(INSTALL)];
const guard = steps[stepIndex(GUARD)];
const listing = steps.map((step) => `${step.name ?? step.uses}: ${step.run?.trim() ?? ''}`).join('\n');

describe('squad-ci test job installs from the committed root lockfile', () => {
  it('installs the root with npm ci and never repairs or re-resolves the lockfile', () => {
    expect(install?.run, listing).toMatch(/^\s*if npm ci; then/m);
    for (const step of steps) {
      // Ignore quoted text, such as the recovery hint in the install step's error message.
      const commands = (step.run ?? '').replace(/"[^"]*"|'[^']*'/g, '""');
      expect(commands, `${step.name}`).not.toMatch(/workspace-lockfile\.mjs fix/);
      expect(commands, `${step.name}`).not.toMatch(/\bnpm (?:install|i|update)\b/);
    }
  });

  it('checks the committed lockfiles are unchanged after installing, before build and tests', () => {
    expect(guard?.run?.trim()).toBe('git diff --exit-code --stat -- package-lock.json docs/package-lock.json');
    expect(stepIndex(GUARD)).toBeGreaterThan(stepIndex(INSTALL));
    expect(stepIndex(GUARD)).toBeGreaterThan(stepIndex('Install docs dependencies'));
    for (const command of ['npm run build', 'npm run lint', 'npm run lint:eslint', 'npm test']) {
      expect(runIndex(command), `${command}\n${listing}`).toBeGreaterThan(stepIndex(GUARD));
    }
  });
});

describe.skipIf(process.platform === 'win32')('the install step against a workspace fixture', () => {
  let sandbox: string;
  let bin: string;
  const env: NodeJS.ProcessEnv = {};

  beforeAll(() => {
    sandbox = mkdtempSync(path.join(tmpdir(), 'squad-npm-ci-'));
    bin = path.join(sandbox, 'bin');
    mkdirSync(bin);
    // The step sleeps 5s between retries; the fixture never needs the network, so skip the wait.
    writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\nexit 0\n');
    chmodSync(path.join(bin, 'sleep'), 0o755);
    for (const [key, value] of Object.entries(process.env)) {
      if (!key.toLowerCase().startsWith('npm_')) env[key] = value;
    }
    Object.assign(env, {
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      npm_config_offline: 'true',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_update_notifier: 'false',
      npm_config_cache: path.join(sandbox, 'npm-cache'),
    });
  });

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  function sh(cwd: string, command: string, args: string[]) {
    const result = spawnSync(command, args, { cwd, env, encoding: 'utf8' });
    return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
  }

  function git(cwd: string, ...args: string[]) {
    const result = sh(cwd, 'git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args]);
    expect(result.status, result.output).toBe(0);
  }

  /** Runs a workflow step's script the way the runner's default bash shell does. */
  function runStep(cwd: string, script: string) {
    const file = path.join(sandbox, `step-${Math.random().toString(36).slice(2)}.sh`);
    writeFileSync(file, script);
    return sh(cwd, 'bash', ['--noprofile', '--norc', '-eo', 'pipefail', file]);
  }

  /** A committed npm workspace whose package `a` depends on a local `dep`, with a lockfile in sync. */
  function workspace(name: string): string {
    const repo = path.join(sandbox, name);
    const write = (file: string, json: object) => {
      mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      writeFileSync(path.join(repo, file), `${JSON.stringify(json, null, 2)}\n`);
    };
    write('package.json', { name: 'fixture', version: '1.0.0', private: true, workspaces: ['packages/*'] });
    write('packages/a/package.json', { name: 'a', version: '1.0.0', dependencies: { dep: 'file:../../vendor/dep-1' } });
    write('vendor/dep-1/package.json', { name: 'dep', version: '1.0.0' });
    write('vendor/dep-2/package.json', { name: 'dep', version: '2.0.0' });
    writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
    const lock = runStep(repo, 'npm install --package-lock-only --ignore-scripts\n');
    expect(lock.status, lock.output).toBe(0);
    git(repo, 'init', '-q');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'fixture');
    return repo;
  }

  /** A manifest-only dependency bump, as a per-workspace Dependabot PR makes. */
  function bumpManifestOnly(repo: string): void {
    const file = path.join(repo, 'packages', 'a', 'package.json');
    writeFileSync(file, readFileSync(file, 'utf8').replace('vendor/dep-1', 'vendor/dep-2'));
    git(repo, 'commit', '-q', '-am', 'bump dep');
  }

  const lockfile = (repo: string) => readFileSync(path.join(repo, 'package-lock.json'), 'utf8');

  it('installs a lockfile that is in sync and leaves it unchanged', () => {
    const repo = workspace('in-sync');
    const before = lockfile(repo);

    const installed = runStep(repo, install!.run!);
    expect(installed.status, installed.output).toBe(0);
    expect(lockfile(repo)).toBe(before);

    const checked = runStep(repo, guard!.run!);
    expect(checked.status, checked.output).toBe(0);
  }, 120_000);

  it('fails on a manifest change the lockfile does not record, without touching the lockfile', () => {
    const repo = workspace('out-of-sync');
    bumpManifestOnly(repo);
    const before = lockfile(repo);

    const installed = runStep(repo, install!.run!);
    expect(installed.status, installed.output).not.toBe(0);
    expect(installed.output).toMatch(/in sync/);
    expect(installed.output).toContain("run 'npm install' at the repo root and commit package-lock.json");
    expect(lockfile(repo)).toBe(before);
  }, 120_000);

  it('the previous repair-plus-install path passed the same change and rewrote the lockfile', () => {
    const repo = workspace('repair');
    bumpManifestOnly(repo);
    const before = lockfile(repo);

    const repaired = runStep(repo, `node ${JSON.stringify(path.join(ROOT, 'scripts', 'release', 'workspace-lockfile.mjs'))} fix\nnpm install\n`);
    expect(repaired.status, repaired.output).toBe(0);
    expect(lockfile(repo)).not.toBe(before);

    const checked = runStep(repo, guard!.run!);
    expect(checked.status, checked.output).not.toBe(0);
  }, 120_000);
});
