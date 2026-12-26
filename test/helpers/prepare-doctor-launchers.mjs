import { execFileSync } from 'node:child_process';
import { accessSync, appendFileSync, constants, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { GITHUB_ENV, RUNNER_TEMP, npm_execpath } = process.env;
if (!GITHUB_ENV || !npm_execpath) {
  throw new Error('Set GITHUB_ENV and run the fixture builder through npm exec.');
}

const repo = fileURLToPath(new URL('../../', import.meta.url));
const fixtures = mkdtempSync(join(RUNNER_TEMP || tmpdir(), 'squad-doctor-launchers-'));
const prefix = join(fixtures, 'npm');
const standalone = join(fixtures, 'standalone');
const env = { ...process.env };
for (const name of Object.keys(env)) {
  if (/^npm_config_(?:local_prefix|workspaces?)$/i.test(name)) delete env[name];
}
const runNode = args => execFileSync(process.execPath, args, { cwd: repo, env, stdio: 'inherit' });

runNode([npm_execpath, 'pack', '--ignore-scripts', '--silent',
  '--workspace', 'packages/squad-sdk', '--workspace', 'packages/squad-cli', '--pack-destination', fixtures]);
const tarballs = readdirSync(fixtures).filter(file => file.endsWith('.tgz'));
if (tarballs.length !== 2) throw new Error('Expected one SDK tarball and one CLI tarball.');

runNode([npm_execpath, 'install', '--global', '--prefix', prefix, '--ignore-scripts',
  '--omit=optional', '--no-audit', '--no-fund', ...tarballs.map(file => join(fixtures, file))]);
runNode([join(repo, 'scripts', 'build-standalone.mjs'), '--out-dir', standalone]);

const windows = process.platform === 'win32';
const npmBin = windows ? join(prefix, 'squad.cmd') : join(prefix, 'bin', 'squad');
const bundle = join(standalone, `squad-${process.platform}-${process.arch}`);
const bundleBins = windows ? ['squad.exe', 'squad.cmd', 'squad.ps1'] : ['squad'];
for (const file of [npmBin, ...bundleBins.map(name => join(bundle, name))]) {
  accessSync(file, windows ? constants.F_OK : constants.X_OK);
}

appendFileSync(GITHUB_ENV, `SQUAD_TEST_CRLF_NPM_BIN=${npmBin}\nSQUAD_TEST_CRLF_STANDALONE_DIR=${bundle}\n`);
