#!/usr/bin/env node
// Runs every <dir>/*.test.cjs suite (default: test/) with node:test — the same inventory
// release verification runs as `node --test test/*.test.cjs`. Vitest only selects *.test.ts.
//
// Usage: node scripts/run-cjs-tests.mjs [--list] [dir]
//   --list  print the selected suites and exit without running them
// Exits non-zero when no suite is selected, so an emptied or moved inventory cannot pass.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const listOnly = args.includes('--list');
const dir = path.resolve(args.find((arg) => arg !== '--list') ?? 'test');

let names = [];
try {
  names = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.cjs'))
    .map((entry) => entry.name)
    .sort();
} catch (error) {
  console.error(`::error::Cannot read ${dir}: ${error.message}`);
  process.exit(1);
}

if (names.length === 0) {
  console.error(`::error::No *.test.cjs suites found in ${dir}`);
  process.exit(1);
}

const files = names.map((name) => path.join(dir, name));
const shown = files.map((file) => path.relative(process.cwd(), file).split(path.sep).join('/'));
console.log(`Selected ${files.length} CJS suite(s):`);
for (const file of shown) console.log(`  ${file}`);
if (listOnly) process.exit(0);

const result = spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...files], { stdio: 'inherit' });
if (result.error) console.error(`::error::Could not start node --test: ${result.error.message}`);
process.exit(result.status ?? 1);
