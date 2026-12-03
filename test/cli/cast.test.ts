/**
 * squad cast — session cast display tests
 *
 * Verifies the cast command correctly discovers project agents
 * by deriving the correct base path from resolveSquadPaths():
 *   - local mode:  parent of paths.projectDir (repo root)
 *   - remote mode: paths.teamSquadDir/agents (either teamRoot form, #2107)
 * Regression tests for #871 (double-nested .squad/.squad/agents path).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, rm, writeFile, readFile } from 'fs/promises';
import { join } from 'path';
import { existsSync } from 'fs';
import { randomBytes } from 'crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const TEST_ROOT = join(tmpdir(), `.test-cast-${randomBytes(4).toString('hex')}`);

/**
 * Charter using ## Identity sections, as expected by parseCharterMetadata().
 * The agent name and role are read from these sections; fallback is the
 * directory name when the section is absent.
 */
const SAMPLE_CHARTER = `## Identity

**Name:** TestAgent
**Role:** Core Dev

Test agent for cast command tests.
`;

async function scaffold(root: string): Promise<void> {
  const sq = join(root, '.squad');
  await mkdir(join(sq, 'agents', 'test-agent'), { recursive: true });
  await writeFile(join(sq, 'agents', 'test-agent', 'charter.md'), SAMPLE_CHARTER);
  await mkdir(join(sq, 'casting'), { recursive: true });
  await writeFile(join(sq, 'team.md'), '# Team\n\n## Members\n\n- TestAgent\n');
  await writeFile(join(sq, 'routing.md'), '# Routing\n');
  await writeFile(join(sq, 'decisions.md'), '# Decisions\n');
  await writeFile(
    join(sq, 'casting', 'registry.json'),
    JSON.stringify({ agents: [] }, null, 2),
  );
}

describe('squad cast', () => {
  beforeEach(async () => {
    if (existsSync(TEST_ROOT)) {
      await rm(TEST_ROOT, { recursive: true, force: true });
    }
    await mkdir(TEST_ROOT, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: TEST_ROOT });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (existsSync(TEST_ROOT)) {
      await rm(TEST_ROOT, { recursive: true, force: true });
    }
  });

  it('discovers project agents using repo root, not .squad/ dir (#871)', async () => {
    await scaffold(TEST_ROOT);

    // Suppress console output during test
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { runCast } = await import('@bradygaster/squad-cli/commands/cast');
    await runCast(TEST_ROOT);

    // If the bug were present (passing paths.teamDir = .squad/ to LocalAgentSource),
    // it would look in .squad/.squad/agents/ — which doesn't exist — and find 0 agents.
    // With the fix, it looks in TEST_ROOT/.squad/agents/ and finds our test agent.
    const output = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(output).toContain('TestAgent');
    expect(output).toContain('Session Cast');
  }, 15_000);

  it('does not look in double-nested .squad/.squad/agents/ path', async () => {
    await scaffold(TEST_ROOT);

    // Create a decoy agent at the WRONG double-nested path
    const wrongPath = join(TEST_ROOT, '.squad', '.squad', 'agents', 'decoy');
    await mkdir(wrongPath, { recursive: true });
    await writeFile(join(wrongPath, 'charter.md'), `## Identity\n\n**Name:** Decoy\n**Role:** Wrong\n`);

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { runCast } = await import('@bradygaster/squad-cli/commands/cast');
    await runCast(TEST_ROOT);

    const output = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
    // Should find TestAgent from correct path, not decoy from wrong path
    expect(output).toContain('TestAgent');
    expect(output).not.toContain('Decoy');
  });

  it('discovers agents when runCast is called from a nested subdirectory', async () => {
    await scaffold(TEST_ROOT);

    // Simulate invoking from a deep nested working directory — resolveSquadPaths
    // walks up the tree until it finds .squad/, then the fix computes the repo root
    // as path.resolve(projectDir, '..') so LocalAgentSource scans the right path.
    const nestedDir = join(TEST_ROOT, 'src', 'feature', 'deep');
    await mkdir(nestedDir, { recursive: true });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { runCast } = await import('@bradygaster/squad-cli/commands/cast');
    await runCast(nestedDir);

    const output = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(output).toContain('TestAgent');
    expect(output).toContain('Session Cast');
  });

  it('discovers agents from team repository in remote mode', async () => {
    // Remote mode: project has .squad/config.json with teamRoot pointing to a
    // separate team repo.  Agents live in <teamRoot>/.squad/agents/, not in the
    // project's own .squad/.
    const projectRoot = join(TEST_ROOT, 'project');
    const teamRoot = join(TEST_ROOT, 'team');

    // Bootstrap project's .squad with a config.json that enables remote mode
    const projectSq = join(projectRoot, '.squad');
    await mkdir(projectSq, { recursive: true });
    await writeFile(
      join(projectSq, 'config.json'),
      JSON.stringify({ version: 1, teamRoot: '../team' }),
    );

    // Team repo holds the agents
    await mkdir(join(teamRoot, '.squad', 'agents', 'remote-agent'), { recursive: true });
    await writeFile(
      join(teamRoot, '.squad', 'agents', 'remote-agent', 'charter.md'),
      `## Identity\n\n**Name:** RemoteAgent\n**Role:** Remote Engineer\n`,
    );

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { runCast } = await import('@bradygaster/squad-cli/commands/cast');
    await runCast(projectRoot);

    const output = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(output).toContain('RemoteAgent');
    expect(output).toContain('Session Cast');
  });

  it("discovers agents in remote mode when teamRoot names the team's .squad dir (#2107)", async () => {
    const projectRoot = join(TEST_ROOT, 'project');
    const teamRoot = join(TEST_ROOT, 'team');

    const projectSq = join(projectRoot, '.squad');
    await mkdir(projectSq, { recursive: true });
    await writeFile(
      join(projectSq, 'config.json'),
      JSON.stringify({ version: 1, teamRoot: '../team/.squad' }),
    );

    await mkdir(join(teamRoot, '.squad', 'agents', 'remote-agent'), { recursive: true });
    await writeFile(
      join(teamRoot, '.squad', 'agents', 'remote-agent', 'charter.md'),
      `## Identity\n\n**Name:** RemoteAgent\n**Role:** Remote Engineer\n`,
    );

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { runCast } = await import('@bradygaster/squad-cli/commands/cast');
    await runCast(projectRoot);

    const output = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(output, 'teamRoot=../team/.squad').toContain('RemoteAgent');
  });

  it('discovers agents from the external state dir when state is externalized (#1399)', async () => {
    const extGlobal = join(TEST_ROOT, 'global');
    const projectKey = `test-cast-ext-${randomBytes(4).toString('hex')}`;
    const origAppData = process.env['APPDATA'];
    const origXdg = process.env['XDG_CONFIG_HOME'];
    // Point resolveGlobalSquadPath() inside extGlobal (not the real user dir)
    if (process.platform === 'win32') process.env['APPDATA'] = extGlobal;
    else process.env['XDG_CONFIG_HOME'] = extGlobal;

    try {
      // Local repo: marker .squad as `squad externalize` leaves it, plus a
      // stale local agent that must NOT be discovered
      const sq = join(TEST_ROOT, '.squad');
      await mkdir(join(sq, 'agents', 'stale-agent'), { recursive: true });
      await writeFile(
        join(sq, 'config.json'),
        JSON.stringify({ version: 1, teamRoot: '.', projectKey, stateLocation: 'external' }),
      );
      await writeFile(
        join(sq, 'agents', 'stale-agent', 'charter.md'),
        `## Identity\n\n**Name:** StaleAgent\n**Role:** Leftover\n`,
      );

      // External state dir: agents live directly under it, no .squad nesting
      const extAgent = join(extGlobal, 'squad', 'projects', projectKey, 'agents', 'ext-agent');
      await mkdir(extAgent, { recursive: true });
      await writeFile(
        join(extAgent, 'charter.md'),
        `## Identity\n\n**Name:** ExternalAgent\n**Role:** External Dev\n`,
      );

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      const { runCast } = await import('@bradygaster/squad-cli/commands/cast');
      await runCast(TEST_ROOT);

      const output = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
      expect(output).toContain('ExternalAgent');
      expect(output).not.toContain('StaleAgent');
    } finally {
      if (origAppData === undefined) delete process.env['APPDATA'];
      else process.env['APPDATA'] = origAppData;
      if (origXdg === undefined) delete process.env['XDG_CONFIG_HOME'];
      else process.env['XDG_CONFIG_HOME'] = origXdg;
    }
  });

  it('persists a new agent to disk when runCastAdd is called with --name and --role (#2191)', async () => {
    const sq = join(TEST_ROOT, '.squad');
    await mkdir(join(sq, 'agents', 'test-agent'), { recursive: true });
    await writeFile(join(sq, 'agents', 'test-agent', 'charter.md'), SAMPLE_CHARTER);
    await writeFile(join(sq, 'team.md'), '# Team\n\n## Members\n\n| Name | Role | Charter | Status |\n|------|------|---------|--------|\n| TestAgent | Core Dev | `.squad/agents/test-agent/charter.md` | ✅ Active |\n');
    await writeFile(join(sq, 'routing.md'), '# Routing\n');
    await writeFile(join(sq, 'decisions.md'), '# Decisions\n');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { runCastAdd, runCast } = await import('@bradygaster/squad-cli/commands/cast');
    const created = await runCastAdd(TEST_ROOT, { name: 'Probe', role: 'developer' });

    expect(created.agentId).toBe('probe');
    expect(existsSync(join(sq, 'agents', 'probe', 'charter.md'))).toBe(true);
    expect(existsSync(join(sq, 'agents', 'probe', 'history.md'))).toBe(true);

    const charter = await readFile(join(sq, 'agents', 'probe', 'charter.md'), 'utf-8');
    expect(charter).toContain('Probe');

    const teamMd = await readFile(join(sq, 'team.md'), 'utf-8');
    expect(teamMd).toContain('| Probe |');
    expect(teamMd).toContain('.squad/agents/probe/charter.md');
    // No built-in charters were scaffolded here, so no built-in rows are invented (#2522).
    expect(teamMd).not.toContain('## Built-in Support Agents');

    const registryRaw = await readFile(join(sq, 'casting', 'registry.json'), 'utf-8');
    const registry = JSON.parse(registryRaw) as { agents: Record<string, { display_name: string }> };
    expect(registry.agents['probe']?.display_name).toBe('Probe');

    logSpy.mockClear();
    await runCast(TEST_ROOT);
    const castOutput = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(castOutput).toContain('Probe');
  });

  it('casts distinct active members with the same role (#2524)', async () => {
    const sq = join(TEST_ROOT, '.squad');
    await mkdir(join(sq, 'agents'), { recursive: true });
    await writeFile(join(sq, 'team.md'), '# Team\n\n## Members\n\n| Name | Role | Charter | Status |\n|------|------|---------|--------|\n');
    await writeFile(join(sq, 'routing.md'), '# Routing\n');
    await writeFile(join(sq, 'decisions.md'), '# Decisions\n');
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const { runCastAdd } = await import('@bradygaster/squad-cli/commands/cast');
    const alpha = await runCastAdd(TEST_ROOT, { name: 'Alpha', role: 'Test Engineer' });
    const beta = await runCastAdd(TEST_ROOT, { name: 'Beta', role: 'Test Engineer' });

    expect(alpha.agentId).toBe('alpha');
    expect(beta.agentId).toBe('beta');
    const registry = JSON.parse(await readFile(join(sq, 'casting', 'registry.json'), 'utf-8')) as {
      agents: Record<string, { display_name: string; role: string; status: string }>;
    };
    expect(Object.keys(registry.agents).sort()).toEqual(['alpha', 'beta']);
    expect(registry.agents).toMatchObject({
      alpha: { display_name: 'Alpha', role: 'Test Engineer', status: 'active' },
      beta: { display_name: 'Beta', role: 'Test Engineer', status: 'active' },
    });

    const teamMd = await readFile(join(sq, 'team.md'), 'utf-8');
    const routingMd = await readFile(join(sq, 'routing.md'), 'utf-8');
    for (const [name, id] of [['Alpha', 'alpha'], ['Beta', 'beta']] as const) {
      const teamRows = teamMd.split('\n').filter((row) => row.startsWith(`| ${name} |`));
      const routingRows = routingMd.split('\n').filter((row) => row.split('|')[2]?.trim() === name);
      expect(teamRows).toHaveLength(1);
      expect(teamRows[0]).toContain(`| ${name} | Test Engineer |`);
      expect(teamRows[0]).toContain(`.squad/agents/${id}/charter.md`);
      expect(routingRows).toEqual([`| Test Engineer | ${name} | — |`]);
    }
  });

  describe('built-in members in team.md (#2522)', () => {
    const INIT_TEAM_MD = [
      '# Squad Team',
      '',
      '## Coordinator',
      '',
      '| Name | Role | Notes |',
      '|------|------|-------|',
      '| Squad | Coordinator | Routes work, enforces handoffs and reviewer gates. |',
      '',
      '## Members',
      '',
      '| Name | Role | Charter | Status |',
      '|------|------|---------|--------|',
      '',
      '## Project Context',
      '',
      '- **Project:** demo',
      '',
    ].join('\n');

    async function scaffoldInitShape(
      teamMd: string,
      builtins: string[] = ['scribe', 'ralph', 'rai', 'fact-checker'],
    ): Promise<string> {
      const sq = join(TEST_ROOT, '.squad');
      for (const id of builtins) {
        await mkdir(join(sq, 'agents', id), { recursive: true });
        await writeFile(join(sq, 'agents', id, 'charter.md'), `# ${id}\n`);
      }
      await writeFile(join(sq, 'team.md'), teamMd);
      await writeFile(join(sq, 'routing.md'), '# Routing\n');
      await writeFile(join(sq, 'decisions.md'), '# Decisions\n');
      return sq;
    }

    it('lists the built-ins once, outside ## Members, after casting members into an init roster', async () => {
      const sq = await scaffoldInitShape(INIT_TEAM_MD);
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const { runCastAdd } = await import('@bradygaster/squad-cli/commands/cast');
      await runCastAdd(TEST_ROOT, { name: 'Penny', role: 'Lead' });
      await runCastAdd(TEST_ROOT, { name: 'Tally', role: 'Tester' });

      const teamMd = await readFile(join(sq, 'team.md'), 'utf-8');
      expect(teamMd.split('## Built-in Support Agents').length).toBe(2);
      for (const name of ['Scribe', 'Ralph', 'Rai', 'Fact Checker']) {
        expect(teamMd).toContain(`| ${name} |`);
      }
      // Placed before Project Context, and ## Members still holds only the cast members.
      expect(teamMd.indexOf('## Built-in Support Agents')).toBeLessThan(teamMd.indexOf('## Project Context'));
      const members = teamMd.slice(teamMd.indexOf('## Members'), teamMd.indexOf('## Built-in Support Agents'));
      expect(members).toContain('| Penny |');
      expect(members).toContain('| Tally |');
      expect(members).not.toContain('Scribe');
    });

    it('leaves a roster that already lists every built-in under ## Members alone', async () => {
      const allRows = [
        '| Scribe | Decision Merger | `.squad/agents/scribe/charter.md` | 📋 Silent |',
        '| Ralph | Work Monitor | `.squad/agents/ralph/charter.md` | 🔄 Monitor |',
        '| Rai | RAI Reviewer | `.squad/agents/rai/charter.md` | 🛡️ RAI |',
        '| Fact Checker | Fact Checker | `.squad/agents/fact-checker/charter.md` | 🔍 Verifier |',
      ].join('\n');
      const sq = await scaffoldInitShape(
        INIT_TEAM_MD.replace('|------|------|---------|--------|\n', `|------|------|---------|--------|\n${allRows}\n`),
      );
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const { runCastAdd } = await import('@bradygaster/squad-cli/commands/cast');
      await runCastAdd(TEST_ROOT, { name: 'Penny', role: 'Lead' });

      const teamMd = await readFile(join(sq, 'team.md'), 'utf-8');
      expect(teamMd).not.toContain('## Built-in Support Agents');
      for (const name of ['Scribe', 'Ralph', 'Rai', 'Fact Checker']) {
        expect(teamMd.split(`| ${name} |`).length).toBe(2);
      }
    });

    it('adds only the built-ins not already listed, even when Scribe is absent', async () => {
      // A legacy roster that lists Ralph (with no charter link) but not Scribe.
      const sq = await scaffoldInitShape(
        INIT_TEAM_MD.replace('|------|------|---------|--------|\n', '|------|------|---------|--------|\n| Ralph | Work Monitor | — | 🔄 Monitor |\n'),
      );
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const { runCastAdd } = await import('@bradygaster/squad-cli/commands/cast');
      await runCastAdd(TEST_ROOT, { name: 'Penny', role: 'Lead' });

      const teamMd = await readFile(join(sq, 'team.md'), 'utf-8');
      expect(teamMd.split('| Ralph |').length).toBe(2);
      const support = teamMd.slice(teamMd.indexOf('## Built-in Support Agents'));
      for (const name of ['Scribe', 'Rai', 'Fact Checker']) expect(support).toContain(`| ${name} |`);
    });

    it('adds rows only for built-ins whose charter exists', async () => {
      const sq = await scaffoldInitShape(INIT_TEAM_MD, ['scribe']);
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const { runCastAdd } = await import('@bradygaster/squad-cli/commands/cast');
      await runCastAdd(TEST_ROOT, { name: 'Penny', role: 'Lead' });

      const teamMd = await readFile(join(sq, 'team.md'), 'utf-8');
      expect(teamMd).toContain('| Scribe |');
      for (const name of ['Ralph', 'Rai', 'Fact Checker']) expect(teamMd).not.toContain(`| ${name} |`);
    });
  });

  it('rejects missing --name or --role with SquadError (#2191)', async () => {
    await scaffold(TEST_ROOT);
    const { runCastAdd } = await import('@bradygaster/squad-cli/commands/cast');

    await expect(runCastAdd(TEST_ROOT, { name: 'Probe', role: '' })).rejects.toThrow(
      /Usage: squad cast --name <name> --role <role>/,
    );
    await expect(runCastAdd(TEST_ROOT, { name: '', role: 'developer' })).rejects.toThrow(
      /Usage: squad cast --name <name> --role <role>/,
    );
  });
});
