/** The decision-hygiene watch step says which inbox files the merge left behind. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const agent = vi.hoisted(() => ({ run: () => {} }));
vi.mock('../../packages/squad-cli/src/cli/commands/watch/agent-spawn.js', () => ({
  buildAgentCommand: () => ({ cmd: 'agent', args: [] }),
  spawnWithTimeout: async () => agent.run(),
}));

import { DecisionHygieneCapability } from '../../packages/squad-cli/src/cli/commands/watch/capabilities/decision-hygiene.js';
import type { WatchContext } from '../../packages/squad-cli/src/cli/commands/watch/types.js';

describe('decision-hygiene result', () => {
  let root: string;
  let inbox: string;
  const names = ['a.md', 'b.md', 'c.md', 'd.md', 'e.md', 'f.md'];
  const remove = (...files: string[]) => files.forEach((f) => fs.rmSync(path.join(inbox, f)));
  const execute = () => new DecisionHygieneCapability().execute({ teamRoot: root, stateRoot: root } as WatchContext);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-decision-hygiene-'));
    inbox = path.join(root, 'decisions', 'inbox');
    fs.mkdirSync(inbox, { recursive: true });
    for (const f of names) fs.writeFileSync(path.join(inbox, f), 'x');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('is a success when every file was merged, even if a new one arrived meanwhile', async () => {
    agent.run = () => { remove(...names); fs.writeFileSync(path.join(inbox, 'new.md'), 'x'); };
    expect(await execute()).toEqual({ success: true, summary: 'decision inbox merged (6 files)' });
  });

  it('names the files that were left', async () => {
    agent.run = () => remove('a.md', 'b.md', 'c.md', 'd.md');
    const result = await execute();
    expect(result.success).toBe(false);
    expect(result.summary).toContain('4 of 6 files merged');
    expect(result.summary).toMatch(/: e\.md, f\.md$/);
  });

  it('does not claim a merge when nothing was merged', async () => {
    agent.run = () => {};
    expect((await execute()).summary).toContain('0 of 6 files merged');
  });
});
