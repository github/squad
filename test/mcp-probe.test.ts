/**
 * `squad doctor` starts the configured squad_state bridge to check that it answers.
 *
 * On Windows, `npx` and other `.cmd` shims only run through cmd.exe. The probe must reach the
 * shim, and every configured argument must arrive unchanged (#2606).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
  const originalPath = process.env['PATH'];
  let root: string;
  let bin: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-mcp-probe-'));
    bin = path.join(root, 'fake bin'); // a space in the directory, as in "Program Files"
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'bridge.cjs'), BRIDGE);
    // Like npm's own shims, this one finds its script next to itself.
    fs.writeFileSync(path.join(bin, 'npx.cmd'), '@ECHO OFF\r\nSETLOCAL\r\nnode "%~dp0\\bridge.cjs" %*\r\n');
    process.env['PATH'] = `${bin}${path.delimiter}${originalPath}`;
  });
  afterEach(() => {
    process.env['PATH'] = originalPath;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('starts npx from PATH with the arguments that squad init writes', async () => {
    const args = ['-y', '@bradygaster/squad-cli@2.0.0', 'state-mcp'];
    const probe = await probeSquadStateBridge(root, { command: 'npx', args });
    expect(probe).toMatchObject({ version: '1.2.3', tools: ['squad_state_health'] });
    expect(JSON.parse(probe.healthText)).toEqual(args);
  });

  it.each([
    ['a command on PATH', () => 'npx'],
    ['a path with a space', () => path.join(bin, 'npx.cmd')],
  ])('passes every argument unchanged to %s', async (_, command) => {
    const probe = await probeSquadStateBridge(root, { command: command(), args: HOSTILE });
    expect(JSON.parse(probe.healthText)).toEqual(HOSTILE);
  });
});
