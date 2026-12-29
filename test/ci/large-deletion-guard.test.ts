/**
 * Runs the "Large deletion guard" step of squad-ci.yml the way CI does.
 *
 * The step counts the files a pull request deletes with `git diff`, so it only works if the
 * checkout in the same job fetched the base commit. These tests read the checkout depth and the
 * script from the workflow, fetch a pull request's merge commit at that depth, and run the script
 * with the runner's default shell (`bash -e`). A stand-in `gh` prints the pull request's labels.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

type Step = { name?: string; uses?: string; run?: string; with?: Record<string, string | number> };
type Workflow = { jobs: Record<string, { steps: Step[] }> };

const ROOT = path.resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflow = parse(readFileSync(path.join(ROOT, '.github', 'workflows', 'squad-ci.yml'), 'utf8')) as Workflow;
const steps = workflow.jobs['test']?.steps ?? [];
const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'));
const guard = steps.find((step) => step.name?.includes('Large deletion guard'));

/** What actions/checkout uses when the workflow does not set fetch-depth. */
const DEFAULT_FETCH_DEPTH = 1;
const FETCH_DEPTH = Number(checkout?.with?.['fetch-depth'] ?? DEFAULT_FETCH_DEPTH);
const FILES = 60;

let sandbox: string;
let origin: string;

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  });
  expect(result.status, `git ${args.join(' ')}\n${result.stderr}`).toBe(0);
  return result.stdout.trim();
}

/** Creates refs/pull/<number>/merge in the origin: a pull request that deletes `deleted` files, merged into dev. */
function openPullRequest(number: number, deleted: number): void {
  git(origin, 'checkout', '-q', '-b', `pr-${number}`, 'dev');
  git(origin, 'rm', '-q', ...Array.from({ length: deleted }, (_, i) => `src/file-${i}.ts`));
  git(origin, 'commit', '-q', '-m', `delete ${deleted} files`);
  git(origin, 'checkout', '-q', '--detach', 'dev');
  git(origin, 'merge', '-q', '--no-ff', '-m', 'merge', `pr-${number}`);
  git(origin, 'update-ref', `refs/pull/${number}/merge`, 'HEAD');
}

/** Checks the pull request out like actions/checkout does, then runs the guard step in it. */
function runGuard(number: number, options: { labels?: string[]; fetchDepth?: number } = {}) {
  const dir = mkdtempSync(path.join(sandbox, 'run-'));
  const repo = path.join(dir, 'repo');
  const bin = path.join(dir, 'bin');
  mkdirSync(repo);
  mkdirSync(bin);

  const depth = options.fetchDepth ?? FETCH_DEPTH;
  const ref = `refs/remotes/pull/${number}/merge`;
  git(repo, 'init', '-q');
  git(repo, 'remote', 'add', 'origin', pathToFileURL(origin).href);
  git(repo, 'fetch', '-q', '--no-tags', ...(depth > 0 ? [`--depth=${depth}`] : []), 'origin', `+refs/pull/${number}/merge:${ref}`);
  git(repo, 'checkout', '-q', ref);

  const labels = (options.labels ?? []).map((label) => `echo '${label}'`);
  writeFileSync(path.join(bin, 'gh'), ['#!/bin/sh', ...labels, ''].join('\n'), { mode: 0o755 });

  const script = path.join(dir, 'step.sh');
  writeFileSync(
    script,
    (guard?.run ?? 'exit 99')
      .replaceAll('${{ github.base_ref }}', 'dev')
      .replaceAll('${{ github.event.pull_request.number }}', String(number)),
  );
  const result = spawnSync('bash', ['-e', script], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env['PATH'] ?? ''}` },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe.skipIf(process.platform === 'win32')('large deletion guard', () => {
  beforeAll(() => {
    sandbox = mkdtempSync(path.join(tmpdir(), 'squad-deletion-guard-'));
    origin = path.join(sandbox, 'origin');
    mkdirSync(path.join(origin, 'src'), { recursive: true });
    git(origin, 'init', '-q', '-b', 'dev');
    for (let i = 0; i < FILES; i++) writeFileSync(path.join(origin, 'src', `file-${i}.ts`), `export const value${i} = ${i};\n`);
    git(origin, 'add', 'src');
    git(origin, 'commit', '-q', '-m', 'base');
    openPullRequest(1, 51);
    openPullRequest(2, 50);
  });

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('fails a pull request that deletes more than 50 files', () => {
    const { status, output } = runGuard(1);

    expect(output).toContain('Files deleted in this PR: 51');
    expect(status, output).toBe(1);
  });

  it('passes that pull request once it has the large-deletion-approved label', () => {
    const { status, output } = runGuard(1, { labels: ['bug', 'large-deletion-approved'] });

    expect(output).toContain('Files deleted in this PR: 51');
    expect(status, output).toBe(0);
  });

  it('passes a pull request that deletes 50 files', () => {
    const { status, output } = runGuard(2);

    expect(output).toContain('Files deleted in this PR: 50');
    expect(status, output).toBe(0);
  });

  it('fails instead of counting 0 when the base commit was not fetched', () => {
    const { status, output } = runGuard(1, { fetchDepth: 1 });

    expect(output).not.toContain('Files deleted in this PR');
    expect(status, output).not.toBe(0);
  });
});
