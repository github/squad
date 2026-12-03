/**
 * `squad upgrade` over a team whose Scribe charter was customized (#2321, #2322 review).
 *
 * The coordinator's Scribe spawn template changed (Scribe only merges decisions), so an upgrade must
 * keep a customized live charter (and back up a customized `.squad/templates` copy before refreshing
 * it), and the upgraded prompts must still point Scribe at the live charter, so its team-specific
 * duties are read.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runInit } from '@bradygaster/squad-cli/core/init';
import { runUpgrade } from '@bradygaster/squad-cli/core/upgrade';

const CUSTOM_CHARTER = [
  '# Scribe',
  '',
  '> Customized for this team.',
  '',
  '## Duties',
  '',
  '- Merge accepted decisions from `decisions/inbox` into `decisions.md`.',
  '- Team rule: after merging, add one line per merged decision to `docs/decision-digest.md`.',
  '- Write a session log to `.squad/log/` after every batch.',
  '',
].join('\n');

/** The Scribe spawn prompt (from `prompt: |` to the end of its fenced block) that follows `marker`. */
function scribePrompt(text: string, marker: string): string {
  const normalized = text.replace(/\r\n/g, '\n');
  const at = normalized.indexOf(marker);
  expect(at, `no ${marker} in prompt file`).toBeGreaterThanOrEqual(0);
  const open = normalized.indexOf('```', at);
  const block = normalized.slice(open + 3, normalized.indexOf('```', open + 3));
  return block.slice(block.indexOf('prompt: |'));
}

describe('squad upgrade with a customized Scribe charter', () => {
  let dest: string;
  let home: string;
  let savedTty: boolean | undefined;

  beforeEach(() => {
    dest = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-upgrade-scribe-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-upgrade-scribe-home-'));
    process.env.SQUAD_HOME_DIR_OVERRIDE = home;
    savedTty = process.stdin.isTTY;
    (process.stdin as { isTTY?: boolean }).isTTY = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.SQUAD_HOME_DIR_OVERRIDE;
    (process.stdin as { isTTY?: boolean }).isTTY = savedTty;
    fs.rmSync(dest, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('keeps the live charter byte for byte, backs up the template copy, and the new spawn prompt still has Scribe read the live charter', async () => {
    await runInit(dest, { includeWorkflows: false } as never);
    const live = path.join(dest, '.squad', 'agents', 'scribe', 'charter.md');
    const template = path.join(dest, '.squad', 'templates', 'scribe-charter.md');
    fs.mkdirSync(path.dirname(live), { recursive: true });
    fs.writeFileSync(live, CUSTOM_CHARTER);
    expect(fs.existsSync(template)).toBe(true);
    const customizedTemplate = `${fs.readFileSync(template, 'utf8')}\n- Team rule: keep the decision digest current.\n`;
    fs.writeFileSync(template, customizedTemplate);

    await runUpgrade(dest, { force: true });

    // Upgrade never rewrites the live charter, the one Scribe reads. The `.squad/templates` copy is
    // Squad-owned: refreshed, with the customized version backed up first (squad-owned-files.ts).
    expect(fs.readFileSync(live, 'utf8')).toBe(CUSTOM_CHARTER);
    expect(fs.readFileSync(`${template}.local-backup`, 'utf8')).toBe(customizedTemplate);
    expect(fs.readFileSync(template, 'utf8')).not.toBe(customizedTemplate);

    // The upgraded coordinator and the after-agent reference carry the same Scribe spawn template.
    const coordinator = fs.readFileSync(path.join(dest, '.github', 'agents', 'squad.agent.md'), 'utf8');
    const reference = fs.readFileSync(path.join(dest, '.squad', 'templates', 'after-agent-reference.md'), 'utf8');
    const spawn = scribePrompt(coordinator, '**Scribe Spawn Template**');
    expect(scribePrompt(reference, '**Spawn Scribe**')).toBe(spawn);

    // It sends Scribe to the live charter, so team-specific duties are still read, and it says the
    // retired ones stay retired even though this charter still lists a session log. Its own task
    // list is merge, verify then delete, and no commits of state.
    expect(spawn).toContain('Read .squad/agents/scribe/charter.md');
    const retiredLine = spawn.split('\n').find((line) => line.includes("Your charter's team-specific duties still apply")) ?? '';
    expect(retiredLine).toMatch(/except retired ones, even if your charter lists them: no session or orchestration logs, no writes to other agents' `history\.md`, no archiving/);
    const tasks = spawn.split('\n').filter((line) => line !== retiredLine).join('\n');
    expect(tasks).toMatch(/DECISION INBOX/);
    expect(tasks).not.toMatch(/session log|orchestration log|\.squad\/log\/|archive|history\.md/i);
  }, 120_000);
});
