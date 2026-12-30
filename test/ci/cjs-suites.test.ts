/**
 * Pull requests run the Node CJS regression suites (#2609).
 *
 * Vitest selects only test/**\/*.test.ts, so the test/*.test.cjs suites ran only in release
 * verification. squad-ci.yml's `test` job now runs them through scripts/run-cjs-tests.mjs.
 * These tests fail if that step goes away or moves before the build, if the runner's inventory
 * drifts from release verification's, or if the runner passes with no suites or a failing suite.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';

type Step = { name?: string; uses?: string; run?: string; env?: Record<string, string> };
type Workflow = { jobs: Record<string, { steps?: Step[] }> };

const ROOT = path.resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RUNNER = path.join(ROOT, 'scripts', 'run-cjs-tests.mjs');
const readWorkflow = (name: string) =>
  parse(readFileSync(path.join(ROOT, '.github', 'workflows', name), 'utf8')) as Workflow;

const sandboxes: string[] = [];
afterEach(() => {
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'squad-cjs-runner-'));
  sandboxes.push(dir);
  for (const [name, body] of Object.entries(files)) writeFileSync(path.join(dir, name), body);
  return dir;
}

function runRunner(...args: string[]) {
  const result = spawnSync(process.execPath, [RUNNER, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

const PASSING = "const test = require('node:test');\ntest('passes', () => {});\n";
const FAILING = "const test = require('node:test');\nconst assert = require('node:assert');\ntest('fails', () => assert.equal(1, 2));\n";

describe('squad-ci test job runs the CJS suites', () => {
  const steps = readWorkflow('squad-ci.yml').jobs['test']?.steps ?? [];
  const commands = steps.map((step) => step.run?.trim() ?? `uses: ${step.uses}`);

  it('runs npm run test:cjs after the build, without secrets', () => {
    const cjs = commands.indexOf('npm run test:cjs');
    const build = commands.indexOf('npm run build');

    expect(cjs, `test job steps:\n${commands.join('\n')}`).toBeGreaterThan(-1);
    expect(build).toBeGreaterThan(-1);
    expect(cjs).toBeGreaterThan(build);
    expect(JSON.stringify(steps[cjs])).not.toMatch(/secrets\./);
  });

  it('test:cjs runs scripts/run-cjs-tests.mjs', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts['test:cjs']).toBe('node scripts/run-cjs-tests.mjs');
  });

  it('selects the same inventory release verification runs', () => {
    const verify = Object.values(readWorkflow('squad-release-verify.yml').jobs).flatMap((job) => job.steps ?? []);
    expect(verify.map((step) => step.run?.trim())).toContain('node --test test/*.test.cjs');

    const released = readdirSync(path.join(ROOT, 'test')).filter((name) => name.endsWith('.test.cjs')).sort();
    const listed = runRunner('--list');
    const selected = [...listed.output.matchAll(/^ {2}test\/(\S+\.test\.cjs)$/gm)].map((match) => match[1]);

    expect(listed.status, listed.output).toBe(0);
    expect(released.length).toBeGreaterThan(0);
    expect(selected).toEqual(released);
  });
});

describe('scripts/run-cjs-tests.mjs', () => {
  it('fails when no *.test.cjs suite is selected', () => {
    const result = runRunner(fixture({ 'other.test.ts': '' }));

    expect(result.status, result.output).not.toBe(0);
    expect(result.output).toContain('No *.test.cjs suites found');
  });

  it('names each suite and reports test counts', () => {
    const result = runRunner(fixture({ 'a.test.cjs': PASSING, 'b.test.cjs': PASSING }));

    expect(result.status, result.output).toBe(0);
    expect(result.output).toMatch(/Selected 2 CJS suite\(s\)/);
    expect(result.output).toMatch(/a\.test\.cjs/);
    expect(result.output).toMatch(/b\.test\.cjs/);
    expect(result.output).toMatch(/tests 2/);
    expect(result.output).toMatch(/pass 2/);
  });

  it('fails when any suite fails', () => {
    const result = runRunner(fixture({ 'a.test.cjs': PASSING, 'b.test.cjs': FAILING }));

    expect(result.status, result.output).not.toBe(0);
    expect(result.output).toMatch(/fail 1/);
  });
});
