/**
 * Core-agent docs guard (#2181).
 *
 * New squads get four built-in members: Scribe, Ralph, Rai and Fact Checker
 * (.squad-templates/squad.agent.md and the coordinator-init-mode skill). The docs pages that
 * introduce the built-in members must cover all four, not just Scribe and Ralph.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const DOCS = join(process.cwd(), 'docs', 'src', 'content', 'docs');
const read = (rel: string): string => readFileSync(join(DOCS, rel), 'utf8');

const CORE_AGENTS = ['Scribe', 'Ralph', 'Rai', 'Fact Checker'];

describe('core agent documentation', () => {
  it('first-session roster proposal lists all four always-on built-ins', () => {
    const text = read('get-started/first-session.md');
    for (const name of CORE_AGENTS) {
      expect(text).toMatch(new RegExp(`^\\S+\\s+${name}\\s+—`, 'm'));
    }
    expect(text).toContain('**Scribe**, **Ralph**, **Rai**, and **Fact Checker** are always on every roster');
  });

  it.each(['concepts/what-is-squad.md', 'concepts/architecture.md'])(
    '%s has a section for each built-in member',
    (page) => {
      const text = read(page);
      for (const name of CORE_AGENTS) {
        expect(text).toMatch(new RegExp(`^### ${name}$`, 'm'));
      }
    },
  );

  it.each(['concepts/your-team.md', 'features/team-setup.md'])(
    '%s default composition table lists each built-in member',
    (page) => {
      const text = read(page);
      for (const name of CORE_AGENTS) {
        expect(text).toMatch(new RegExp(`^\\| \\*\\*${name}\\*\\* \\|`, 'm'));
      }
      expect(text).toContain('../scenarios/upgrading.md#opting-optional-built-ins-into-the-roster');
    },
  );
});
