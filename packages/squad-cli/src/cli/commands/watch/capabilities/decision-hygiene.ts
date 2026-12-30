/**
 * DecisionHygiene capability — merge decision inbox when >5 files.
 */

import path from 'node:path';
import { FSStorageProvider } from '@bradygaster/squad-sdk';
import type { WatchCapability, WatchContext, PreflightResult, CapabilityResult } from '../types.js';
import { buildAgentCommand, spawnWithTimeout } from '../agent-spawn.js';

const storage = new FSStorageProvider();

const inboxFiles = (inboxDir: string): string[] =>
  storage.existsSync(inboxDir) ? (storage.listSync?.(inboxDir) ?? []).filter((f) => f.endsWith('.md')) : [];

export class DecisionHygieneCapability implements WatchCapability {
  readonly name = 'decision-hygiene';
  readonly description = 'Auto-merge decision inbox when >5 files accumulate';
  readonly configShape = 'boolean' as const;
  readonly requires = ['gh'];
  readonly phase = 'housekeeping' as const;

  async preflight(context: WatchContext): Promise<PreflightResult> {
    const inboxDir = path.join(context.stateRoot, 'decisions', 'inbox');
    if (!storage.existsSync(inboxDir)) {
      return { ok: false, reason: 'no decision inbox directory found' };
    }
    return { ok: true };
  }

  async execute(context: WatchContext): Promise<CapabilityResult> {
    try {
      const inboxDir = path.join(context.stateRoot, 'decisions', 'inbox');
      if (!storage.existsSync(inboxDir)) {
        return { success: true, summary: 'no decision inbox' };
      }

      let files: string[];
      try {
        files = inboxFiles(inboxDir);
      } catch {
        return { success: true, summary: 'decision inbox empty' };
      }

      if (files.length <= 5) {
        return { success: true, summary: `decision inbox: ${files.length} files (threshold: >5)` };
      }

      const prompt =
        'You are the Scribe. Read .squad/agents/scribe/charter.md and follow it, except where this prompt rules a duty out. ' +
        `TEAM ROOT: ${context.teamRoot}. ` +
        'Merge the accepted, current decisions in .squad/decisions/inbox/ into .squad/decisions.md. ' +
        'Leave any other inbox file where it is and report it. ' +
        'Append each decision as a new section. ' +
        'Before splicing an inbox body beneath an "###" entry, DEMOTE its headings so the ' +
        'shallowest heading lands at "####" — never leave an "##" under an "###". Be ' +
        'fence-aware: "#" lines inside fenced code blocks are comments, not headings. ' +
        'Delete an inbox file only after confirming its content is literally present in ' +
        'decisions.md. Do not archive, write logs or edit agent histories: size hygiene is ' +
        'the `squad nap` CLI command.';

      const { cmd, args, checkStdout } = buildAgentCommand(prompt, context);
      await spawnWithTimeout(cmd, args, context.teamRoot, 60_000, checkStdout);

      // The agent's own report isn't shown, so look at what it left. New files are for the next round.
      const after = new Set(inboxFiles(inboxDir));
      const left = files.filter((f) => after.has(f));
      if (left.length > 0) {
        return {
          success: false, // watch only prints unsuccessful results
          summary: `decision inbox: ${files.length - left.length} of ${files.length} files merged. ` +
            `Still in the inbox, for you to accept or remove: ${left.join(', ')}`,
        };
      }
      return { success: true, summary: `decision inbox merged (${files.length} files)` };
    } catch (e) {
      return { success: false, summary: `decision hygiene: ${(e as Error).message}` };
    }
  }
}
