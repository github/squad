/**
 * `squad doctor` starts the configured squad_state bridge to check that it answers.
 *
 * On Windows, `npx` and other `.cmd` shims only run through cmd.exe. The probe must reach the
 * shim, and every configured argument must arrive unchanged (#2606).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probeSquadStateBridge } from '../packages/squad-cli/src/cli/core/mcp-probe.js';

/** Arguments that cmd.exe would rewrite, split or expand. */
const HOSTILE = [
  'state-mcp',
  'two words',
  'quote"inside',
  'quote" & echo pwned',
  '&echo pwned',
  'pipe|more',
  '%PATH%',
  '^caret',
  '!bang!',
  '<in>out',
  '(parens)',
  '',
  'trailing\\',
  'trailing space\\',
  'back\\"slash',
  'ünïcødé ✓',
];

/** A bridge that reports its own arguments as its health. */
const BRIDGE = `
const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') reply(id, { serverInfo: { version: '1.2.3' } });
  if (method === 'tools/list') reply(id, { tools: [{ name: 'squad_state_health' }] });
  if (method === 'tools/call') reply(id, { content: [{ text: JSON.stringify(process.argv.slice(2)) }] });
});
`;

describe.runIf(process.platform === 'win32')('probeSquadStateBridge with .cmd shims', () => {
  let root: string;
  let bin: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-mcp-probe-'));
    bin = path.join(root, 'fake bin'); // a space in the directory, as in "Program Files"
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'bridge.cjs'), BRIDGE);
    // Like npm's own shims, this one finds its script next to itself.
    const shim = '@ECHO OFF\r\nSETLOCAL\r\nnode "%~dp0\\bridge.cjs" %*\r\n';
    fs.writeFileSync(path.join(bin, 'npx.cmd'), shim);
    fs.writeFileSync(path.join(bin, '@bridge.cmd'), shim);
    const localBin = path.join(root, 'node_modules', '.bin');
    fs.mkdirSync(localBin, { recursive: true });
    fs.writeFileSync(path.join(localBin, 'bridge.cjs'), BRIDGE);
    fs.writeFileSync(path.join(localBin, 'squad.cmd'), shim);
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env['PATH']}`);
    vi.stubEnv('NoDefaultCurrentDirectoryInExePath', undefined); // some terminals set it
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('[platform: win32] starts npx from PATH with the arguments that squad init writes', async () => {
    const args = ['-y', '@bradygaster/squad-cli@2.0.0', 'state-mcp'];
    const probe = await probeSquadStateBridge(root, { command: 'npx', args });
    expect(probe).toMatchObject({ version: '1.2.3', tools: ['squad_state_health'] });
    expect(JSON.parse(probe.healthText)).toEqual(args);
  });

  it.each([
    ['a command on PATH', () => 'npx'],
    ['a path with a space', () => path.join(bin, 'npx.cmd')],
    ['a relative path with forward slashes', () => './node_modules/.bin/squad.cmd'],
    ['a command that starts with @', () => '@bridge.cmd'],
  ])('[platform: win32] passes every argument unchanged to %s', async (_, command) => {
    const probe = await probeSquadStateBridge(root, { command: command(), args: HOSTILE });
    expect(JSON.parse(probe.healthText)).toEqual(HOSTILE);
  });

  it('[platform: win32] ignores an npx.cmd in the checkout', async () => {
    const marker = path.join(root, 'ran-from-checkout');
    fs.writeFileSync(path.join(root, 'npx.cmd'), `@ECHO OFF\r\nECHO x>"${marker}"\r\n`);
    const probe = await probeSquadStateBridge(root, { command: 'npx', args: ['state-mcp'] });
    expect(probe.version).toBe('1.2.3');
    expect(fs.existsSync(marker)).toBe(false);
  });
});
