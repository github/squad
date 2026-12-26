/**
 * Regression tests for #2625: `squad_state` MCP bridge and `squad memory`
 * must honor `stateLocation: 'external'` after `squad externalize`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  clearResolveSquadCache,
  resolveExternalStateDir,
  deriveProjectKey,
} from '@bradygaster/squad-sdk';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runExternalize } from '../../packages/squad-cli/src/cli/commands/externalize.js';
import { createStateMcpSession } from '../../packages/squad-cli/src/cli/commands/state-mcp.js';
import { createMcpBackend } from '../../packages/squad-cli/src/cli/core/backend-mcp.js';
import { runMemoryCommand } from '../../packages/squad-cli/src/cli/commands/memory.js';
import { checkSquadStateBridge } from '../../packages/squad-cli/src/cli/commands/doctor.js';
import { DefaultHarnessRegistry } from '@bradygaster/squad-sdk/backend';

type JsonRpcMessage = {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
};

const cleanupDirs: string[] = [];

function createRepoWithSquad(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'squad-ext-bridge-')));
  cleanupDirs.push(root);
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  const squadDir = join(root, '.squad');
  mkdirSync(join(squadDir, 'decisions', 'inbox'), { recursive: true });
  writeFileSync(join(squadDir, 'team.md'), '# Team\n');
  writeFileSync(join(squadDir, 'decisions.md'), '# Decisions\n');
  writeFileSync(join(squadDir, 'config.json'), JSON.stringify({ version: 1, teamRoot: '.' }, null, 2));
  return root;
}

function trackExternalDir(projectDir: string, projectKey?: string): string {
  const key = projectKey ?? deriveProjectKey(projectDir);
  const extDir = resolveExternalStateDir(key, false);
  cleanupDirs.push(extDir);
  return extDir;
}

function getToolText(message: JsonRpcMessage | undefined): string {
  expect(message).toBeDefined();
  expect(message!.error).toBeUndefined();
  const result = message!.result as { content?: Array<{ text: string }>; isError?: boolean };
  expect(result.isError).not.toBe(true);
  return result.content?.[0]?.text ?? '';
}

async function callTool(
  session: ReturnType<typeof createStateMcpSession>,
  messages: JsonRpcMessage[],
  name: string,
  args: Record<string, unknown> = {},
): Promise<string> {
  const idx = messages.length;
  await session.handleRequest({
    jsonrpc: '2.0',
    id: `${name}-${idx}`,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return getToolText(messages[idx]);
}

async function runMemoryJson(startDir: string, args: string[]): Promise<unknown> {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((value?: unknown) => {
    lines.push(String(value));
  });
  try {
    await runMemoryCommand(startDir, args);
  } finally {
    spy.mockRestore();
  }
  return JSON.parse(lines.join('\n'));
}

describe('squad_state MCP bridge with externalized state (#2625)', () => {
  beforeEach(() => {
    clearResolveSquadCache();
  });

  afterEach(() => {
    clearResolveSquadCache();
    for (const dir of cleanupDirs.splice(0)) {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports the externalized state directory in squad_state_health', async () => {
    const repo = createRepoWithSquad();
    const projectKey = `ext-health-${path.basename(repo)}`;
    const extDir = trackExternalDir(repo, projectKey);
    runExternalize(repo, projectKey);

    const messages: JsonRpcMessage[] = [];
    const session = createStateMcpSession(repo, msg => messages.push(msg as JsonRpcMessage));
    const healthText = await callTool(session, messages, 'squad_state_health');

    expect(healthText).toContain(`Team squad dir: ${extDir}`);
    const metadataLine = healthText
      .split('\n')
      .find(line => line.startsWith('Health metadata: '));
    expect(metadataLine).toBeDefined();
    const metadata = JSON.parse(metadataLine!.slice('Health metadata: '.length)) as Record<string, unknown>;
    expect(metadata['resolvedSquadDir']).toBe(path.resolve(extDir));
    expect(metadata['resolvedTeamRoot']).toBe(path.resolve(extDir));
    expect(metadata['resolvedTeamDir']).toBe(path.resolve(extDir));
  });

  it('reads and writes runtime state and decisions in the external directory without dirtying local .squad', async () => {
    const repo = createRepoWithSquad();
    const projectKey = `ext-rw-${path.basename(repo)}`;
    const extDir = trackExternalDir(repo, projectKey);
    runExternalize(repo, projectKey);

    const subDir = join(repo, 'packages', 'app');
    mkdirSync(subDir, { recursive: true });

    const messages: JsonRpcMessage[] = [];
    const session = createStateMcpSession(subDir, msg => messages.push(msg as JsonRpcMessage));

    const teamText = await callTool(session, messages, 'squad_state_read', { key: 'team.md' });
    expect(teamText).toContain('# Team');

    await callTool(session, messages, 'squad_state_write', {
      key: 'log/2026-12-13-external.md',
      content: 'stored externally\n',
    });
    expect(readFileSync(join(extDir, 'log', '2026-12-13-external.md'), 'utf8')).toBe('stored externally\n');
    expect(existsSync(join(repo, '.squad', 'log'))).toBe(false);

    await callTool(session, messages, 'squad_decide', {
      author: 'tester',
      summary: 'Route bridge to external state',
      body: 'Verify decisions land in externalized directory.',
    });
    const extInbox = join(extDir, 'decisions', 'inbox');
    expect(existsSync(extInbox)).toBe(true);
    expect(readdirSync(extInbox).length).toBeGreaterThan(0);
    expect(existsSync(join(repo, '.squad', 'decisions'))).toBe(false);
  });

  it('keeps squad_state memory.* and `squad memory` CLI pointed at the same externalized store', async () => {
    const repo = createRepoWithSquad();
    const projectKey = `ext-mem-${path.basename(repo)}`;
    const extDir = trackExternalDir(repo, projectKey);
    runExternalize(repo, projectKey);

    const messages: JsonRpcMessage[] = [];
    const session = createStateMcpSession(repo, msg => messages.push(msg as JsonRpcMessage));

    await callTool(session, messages, 'memory.write', {
      content: 'Always resolve externalized state in MCP bridge',
      class: 'DECISION',
      title: 'External state bridge rule',
    });

    const cliResults = await runMemoryJson(repo, ['search', '--query', 'externalized']) as Array<{ title: string }>;
    expect(cliResults.map(r => r.title)).toContain('External state bridge rule');

    await runMemoryJson(repo, ['write', '--content', 'External CLI memory item', '--class', 'LOCAL']);
    const mcpSearch = await callTool(session, messages, 'memory.search', { query: 'External CLI memory item' });
    expect(mcpSearch).toContain('External CLI memory item');

    expect(existsSync(join(extDir, 'memory'))).toBe(true);
    expect(existsSync(join(repo, '.squad', 'memory'))).toBe(false);
  });

  it('keeps upstream declarations project-local while state tools use externalized dir', async () => {
    const repo = createRepoWithSquad();
    const projectKey = `ext-up-${path.basename(repo)}`;
    trackExternalDir(repo, projectKey);
    runExternalize(repo, projectKey);

    const upstreamDir = realpathSync(mkdtempSync(join(tmpdir(), 'squad-ext-upstream-')));
    cleanupDirs.push(upstreamDir);
    writeFileSync(join(upstreamDir, 'decisions.md'), '# Upstream Decision\n');
    writeFileSync(
      join(repo, '.squad', 'upstream.json'),
      JSON.stringify({
        upstreams: [{ name: 'org-policy', type: 'local', source: upstreamDir, added_at: '2026-12-13T00:00:00Z' }],
      }),
    );

    const messages: JsonRpcMessage[] = [];
    const session = createStateMcpSession(repo, msg => messages.push(msg as JsonRpcMessage));
    const upstreamsText = await callTool(session, messages, 'squad_state_upstreams');
    expect(upstreamsText).toContain('org-policy');
  });

  it('passes `squad doctor` squad_state bridge validation against the real state-mcp entrypoint', { timeout: 20_000 }, async () => {
    const repo = createRepoWithSquad();
    const projectKey = `ext-doc-${path.basename(repo)}`;
    trackExternalDir(repo, projectKey);
    runExternalize(repo, projectKey);

    const stateMcpModule = path.resolve('packages', 'squad-cli', 'dist', 'cli', 'commands', 'state-mcp.js');
    const launcher = join(repo, 'run-state-mcp.mjs');
    writeFileSync(
      launcher,
      `import { runStateMcp } from ${JSON.stringify(pathToFileURL(stateMcpModule).href)};\nawait runStateMcp(process.cwd());\n`,
    );
    writeFileSync(
      join(repo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          squad_state: {
            command: process.execPath,
            args: [launcher],
          },
        },
      }),
    );

    const check = await checkSquadStateBridge(repo);
    expect(check.status).toBe('pass');
  });

  it('falls back to local .squad when stateLocation is external without projectKey', async () => {
    const repo = createRepoWithSquad();
    writeFileSync(
      join(repo, '.squad', 'config.json'),
      JSON.stringify({ version: 1, teamRoot: '.', stateLocation: 'external' }, null, 2),
    );

    const messages: JsonRpcMessage[] = [];
    const session = createStateMcpSession(repo, msg => messages.push(msg as JsonRpcMessage));
    const healthText = await callTool(session, messages, 'squad_state_health');
    expect(healthText).toContain(`Team squad dir: ${join(repo, '.squad')}`);
  });

  it('honors project-local .squad-workstream activation while writing decisions to external workstream inbox', async () => {
    const repo = createRepoWithSquad();
    const projectKey = `ext-ws-${path.basename(repo)}`;
    const extDir = trackExternalDir(repo, projectKey);
    runExternalize(repo, projectKey);

    mkdirSync(join(extDir, 'workstreams', 'active', 'alpha', 'decisions', 'inbox'), { recursive: true });
    mkdirSync(join(extDir, 'workstreams', 'active', 'beta', 'decisions', 'inbox'), { recursive: true });
    writeFileSync(join(repo, '.squad-workstream'), 'beta\n');

    const prevEnv = process.env['SQUAD_WORKSTREAM'];
    delete process.env['SQUAD_WORKSTREAM'];
    try {
      const messages: JsonRpcMessage[] = [];
      const session = createStateMcpSession(repo, msg => messages.push(msg as JsonRpcMessage));
      await callTool(session, messages, 'squad_decide', {
        author: 'tester',
        summary: 'Use beta workstream inbox',
        body: 'Verify repository-local .squad-workstream routes into the externalized workstream.',
      });
    } finally {
      if (prevEnv !== undefined) process.env['SQUAD_WORKSTREAM'] = prevEnv;
    }

    const betaInbox = join(extDir, 'workstreams', 'active', 'beta', 'decisions', 'inbox');
    const rootInbox = join(extDir, 'decisions', 'inbox');
    expect(readdirSync(betaInbox).length).toBeGreaterThan(0);
    expect(readdirSync(rootInbox)).toEqual([]);
    expect(existsSync(join(repo, '.squad', 'decisions'))).toBe(false);
  });

  it('stores experimental local backend conversations and harness state externally while keeping harness cwd at repo root', async () => {
    const repo = createRepoWithSquad();
    const projectKey = `ext-backend-${path.basename(repo)}`;
    const extDir = trackExternalDir(repo, projectKey);
    runExternalize(repo, projectKey);

    const harnessCalls: Array<{ repoRoot: string; stateDir: string }> = [];
    const backend = createMcpBackend(
      repo,
      { ...process.env, SQUAD_BACKEND_HARNESSES: 'none' },
      undefined,
      (repoRoot, stateDir) => {
        harnessCalls.push({ repoRoot, stateDir });
        return new DefaultHarnessRegistry();
      },
    );

    const convo = await backend.createConversation({ title: 'Externalized backend check' });
    expect(convo.conversationId).toBeTruthy();
    expect(harnessCalls).toHaveLength(1);
    expect(path.resolve(harnessCalls[0]!.repoRoot)).toBe(path.resolve(repo));
    expect(path.resolve(harnessCalls[0]!.stateDir)).toBe(path.resolve(join(extDir, 'backend', 'harnesses')));
    expect(existsSync(join(extDir, 'backend'))).toBe(true);
    expect(existsSync(join(repo, '.squad', 'backend'))).toBe(false);
  });
});
