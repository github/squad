import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function verifyDoctorCrlf(launcher, smokeRoot, env = process.env) {
  const cwd = mkdtempSync(join(smokeRoot, 'doctor-crlf-'));
  const smokeEnv = { ...env };
  for (const name of Object.keys(smokeEnv)) {
    if (/^(?:GIT_|SQUAD_STANDALONE_HOME$)/i.test(name)) delete smokeEnv[name];
  }
  const filename = 'tool.mjs';
  const file = join(cwd, filename);
  const git = (...args) => execFileSync('git', args, { cwd, env: smokeEnv, encoding: 'utf8' });
  const staged = '#!/usr/bin/env node\n// staged\n';
  const working = `${staged}// unstaged\r\n`;

  git('init', '--quiet');
  git('config', '--local', 'core.autocrlf', 'false');
  mkdirSync(join(cwd, '.squad'));
  writeFileSync(join(cwd, '.gitattributes'), '*.mjs text eol=lf\n');
  writeFileSync(file, staged);
  git('add', '--', '.gitattributes', filename);
  writeFileSync(file, working);
  assert.match(git('ls-files', '--eol', '--', filename), /w\/mixed/);
  assert.equal(git('show', `:${filename}`), staged);

  const options = { cwd, env: smokeEnv, encoding: 'utf8', windowsHide: true, timeout: 60_000 };
  const result = process.platform === 'win32'
    ? spawnSync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `& '${launcher.replace(/'/g, "''")}' doctor; exit $LASTEXITCODE`,
      ], options)
    : spawnSync(launcher, ['doctor'], options);
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (result.error) throw result.error;
  assert.equal(result.status, 1, output);
  const diagnostic = output.split('\n').find(line => line.includes('working tree line endings')) ?? '';
  assert.match(diagnostic, /tool\.mjs.*git ls-files --eol.*w\/crlf or w\/mixed/, output);
  assert.match(diagnostic, /line endings to LF, and save without staging it/);
  assert.doesNotMatch(diagnostic, /npm run fix:crlf/);
  assert.equal(readFileSync(file, 'utf8'), working, 'Doctor changed the working copy');
  assert.equal(git('show', `:${filename}`), staged, 'Doctor changed the index');
}
