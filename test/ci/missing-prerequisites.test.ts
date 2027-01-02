/**
 * Runs the sitemap and workflow concurrency suites with `node --test` in a temporary copy of the
 * files they read, so a missing build output or workflow file cannot be reported as a pass.
 */

import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SITEMAP_SUITE = 'docs/tests/astro-features.test.mjs';
const SITEMAP_TEST = 'sitemap-index.xml exists in dist after build';
const CONCURRENCY_SUITE = 'test/ci-concurrency.test.cjs';
const REQUIRED_WORKFLOWS = [
  'squad-ci.yml',
  'squad-heartbeat.yml',
  'squad-triage.yml',
  'squad-label-enforce.yml',
  'squad-issue-assign.yml',
];

let dir: string;

function copy(...files: string[]): void {
  for (const file of files) cpSync(path.join(ROOT, file), path.join(dir, file), { recursive: true });
}

function runSuite(args: string[], ci = false): { status: number | null; output: string } {
  const env = { ...process.env };
  delete env.CI;
  if (ci) env.CI = 'true';
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...args], {
    cwd: dir,
    env,
    encoding: 'utf8',
  });
  return { status, output: stdout + stderr };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'squad-prerequisites-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('sitemap test', () => {
  const run = (ci: boolean) => runSuite([`--test-name-pattern=${SITEMAP_TEST}`, SITEMAP_SUITE], ci);
  const addDist = (...files: string[]) => {
    mkdirSync(path.join(dir, 'docs', 'dist'));
    for (const file of files) writeFileSync(path.join(dir, 'docs', 'dist', file), '');
  };

  beforeEach(() => copy(SITEMAP_SUITE, 'scripts/docs-site-location.mjs'));

  it('is skipped locally when the docs are not built', () => {
    const { status, output } = run(false);

    expect(status, output).toBe(0);
    expect(output).toMatch(/^# pass 0$/m);
    expect(output).toMatch(/^# skipped 1$/m);
  });

  it('fails in CI when the docs are not built', () => {
    const { status, output } = run(true);

    expect(status, output).toBe(1);
    expect(output).toContain('sitemap should exist in dist/');
  });

  it.each([false, true])('passes with a built sitemap and fails without it (CI: %s)', (ci) => {
    addDist('sitemap-index.xml');
    const built = run(ci);
    expect(built.status, built.output).toBe(0);
    expect(built.output).toMatch(/^# pass 1$/m);

    rmSync(path.join(dir, 'docs', 'dist', 'sitemap-index.xml'));
    const removed = run(ci);
    expect(removed.status, removed.output).toBe(1);
    expect(removed.output).toContain('sitemap should exist in dist/');
  });
});

describe('workflow concurrency suite', () => {
  beforeEach(() => copy(CONCURRENCY_SUITE, ...REQUIRED_WORKFLOWS.map((file) => `.github/workflows/${file}`)));

  it('passes when every required workflow is present', () => {
    const { status, output } = runSuite([CONCURRENCY_SUITE]);

    expect(status, output).toBe(0);
    expect(output).toMatch(/^# skipped 0$/m);
  });

  it.each(REQUIRED_WORKFLOWS)('fails and names the path when %s is missing', (file) => {
    rmSync(path.join(dir, '.github', 'workflows', file));
    const { status, output } = runSuite([CONCURRENCY_SUITE]);

    expect(status, output).toBe(1);
    expect(output).toContain(`Required workflow is missing: .github/workflows/${file}`);
  });
});
