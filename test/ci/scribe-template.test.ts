/**
 * Contract tests for the bounded Scribe support identity.
 *
 * Canonical source: .squad-templates/scribe-charter.md
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '../..');
const content = readFileSync(resolve(ROOT, '.squad-templates/scribe-charter.md'), 'utf-8');
/** Retired-phrase check; case-insensitive so a lowercased variant ("Scribe / logger") is still caught. */
const containsRetired = (text: string, phrase: string) => text.toLowerCase().includes(phrase.toLowerCase());

describe('Scribe charter — bounded durable-decision contract', () => {
  it('limits ownership to durable decisions and their inbox', () => {
    expect(content).toContain('`.squad/decisions.md`');
    expect(content).toContain('`.squad/decisions/inbox/`');
    expect(content).toContain('does not create specialist histories, orchestration logs, session logs');
  });

  it('uses runtime state tools for non-local backends', () => {
    expect(content).toContain('Use runtime state tools for non-local backends');
    expect(content).toContain('If required state tools');
    expect(content).toContain('are unavailable, stop without mutating state');
  });

  it('preserves inbox content structure while merging', () => {
    expect(content).toContain('Merge only accepted, current decisions');
    expect(content).toContain('Demote inbox headings');
    expect(content).toContain('preserving relative');
    expect(content).toContain('fenced code blocks');
  });

  it('verifies persistence before deleting inbox sources', () => {
    expect(content).toContain('Re-read `decisions.md`');
    expect(content).toContain('confirm each merged entry is present before deleting');
    expect(content).toContain('Run the state health check');
  });

  it('forbids unrelated work and remains invisible', () => {
    expect(content).toContain("**I don't handle:** Session logging");
    expect(content).toContain('review, implementation,');
    expect(content).toContain('or decision-making.');
    expect(content).toContain('**I am invisible.**');
  });

  it('names no session log or retrospective as an exclusive artifact', () => {
    const paragraph = content.split(/\r?\n/).find(line => line.startsWith('**Exclusive canonical artifacts:**')) ?? '';
    expect(paragraph).toContain('squad_state_create_if_absent');
    expect(paragraph).not.toMatch(/session log|retrospective/i);
  });
});

/** Lines that give Scribe a job other than merging accepted decisions (#2322). */
const retiredInDocs = [
  /Memory, decisions, session logs/i,
  /Scribe \/ Logger/i,
  /\bScribe\b.*\b(?:decision|session) logger\b/i,
  // A status line: `📋 Scribe — logging session`, with or without `(model)`. `(silent)` is the roster form.
  /📋\s*Scribe\s+(?:\([^)]*\)\s+)?—\s+(?!\(silent\)|merg)/,
  /\(scribe\)\W+logging/i,
  /^> Scribe, (?!merge\b)/,
  /\bask Scribe\b/i,
  /\bScribe (?:writes|logs|archives|summarizes|tracks everything)\b/,
];

describe('Scribe contract — every prompt surface agrees with the charter', () => {
  const read = (relPath: string) => readFileSync(resolve(ROOT, relPath), 'utf-8').replace(/\r\n/g, '\n');
  const promptAfter = (text: string, marker: string) => {
    const open = text.indexOf('```', text.indexOf(marker));
    const block = text.slice(open + 3, text.indexOf('```', open + 3));
    return block.slice(block.indexOf('prompt: |'));
  };
  const inline = promptAfter(read('.squad-templates/squad.agent.md'), '**Scribe Spawn Template**');
  const afterAgent = promptAfter(read('.squad-templates/after-agent-reference.md'), '**Spawn Scribe**');

  it('after-agent-reference.md repeats the coordinator inline Scribe prompt exactly', () => {
    expect(afterAgent).toBe(inline);
  });

  it('no Scribe spawn prompt asks for logs, history writes or archival', () => {
    for (const prompt of [inline, afterAgent]) {
      expect(prompt).not.toMatch(/SESSION LOG|ORCHESTRATION LOG|CROSS-AGENT|HISTORY SUMMARIZATION|DECISIONS ARCHIVE/);
    }
  });

  it('no template file assigns Scribe a retired duty', () => {
    // Retired phrases from the pre-#2030 broad Scribe. Checked in every file under
    // .squad-templates/ (mirrors are pinned to it by template-sync.test.ts).
    const retired = [
      '**Scribe always runs**',
      'handled by Scribe',
      'Scribe handles',
      'Spawn Scribe (background) at ceremony start',
      'Spawn Scribe (background) to record',
      'Scribe (cross-agent updates',
      'Memory, decisions, session logs',
      "that's Scribe's job",
      'Log session & merge decisions',
      'Scribe — logging session',
      'and Scribe log',
      'orchestration log via Scribe',
      'cross-agent context sharing',
      'Scribe / Logger',
      'Session Logger',
      'Scribe or designated',
      // The charter forbids Scribe from committing state; commits belong to whoever commits the work.
      'Scribe commits',
      'Scribe auto-commits',
      'committed by Scribe',
      'Scribe Pre-Commit',
      'Scribe is about to commit',
      'Scribe merge-and-commit',
      'Implementation note for Scribe',
    ];
    const files = (readdirSync(resolve(ROOT, '.squad-templates'), { recursive: true }) as string[])
      .map((f) => `.squad-templates/${f.replace(/\\/g, '/')}`)
      .filter((f) => statSync(resolve(ROOT, f)).isFile());
    expect(files.length).toBeGreaterThan(50);
    // Retired lines that carry variable text, such as the model in a spawn announcement
    // (`📋 Scribe ({model} · task-auto) — logging session`).
    const retiredPatterns = [/\bScribe\b[^\n]*—\s*logging session/i];
    for (const file of files) {
      const text = read(file);
      for (const phrase of retired) expect(containsRetired(text, phrase), `${file}: ${phrase}`).toBe(false);
      for (const pattern of retiredPatterns) expect(text, `${file}: ${pattern}`).not.toMatch(pattern);
    }
  });

  it('no docs page assigns Scribe a retired duty', () => {
    // whatsnew.md records what earlier releases did; blog posts are outside this folder.
    const dir = 'docs/src/content/docs';
    const pages = (readdirSync(resolve(ROOT, dir), { recursive: true }) as string[])
      .map((f) => f.replace(/\\/g, '/')).filter((f) => f.endsWith('.md') && f !== 'whatsnew.md');
    expect(pages.length).toBeGreaterThan(50);
    const found = pages.flatMap((page) => read(`${dir}/${page}`).split('\n').flatMap((line, i) =>
      retiredInDocs.some((pattern) => pattern.test(line)) ? [`${page}:${i + 1}: ${line.trim()}`] : []));
    expect(found).toEqual([]);
  });

  it('the docs guard catches the old lines and accepts the current ones', () => {
    for (const line of [
      '📋  Scribe   — (silent)      Memory, decisions, session logs',
      '📋 Scribe  — logging session',
      '📋 Scribe — archiving old decisions',
      '📋 Scribe (claude-haiku-5.5 · task-auto) — logging session — mechanical task → fast tier',
      '| Scribe / Logger | Fast | Mechanical file ops |',
      '| **Scribe** | Always — silent decision logger |',
      '- Kobayashi (scribe) → logging everything',
      "> Scribe, show me what's in Neo's history.",
      'After calling `read_agent`, the Scribe writes:',
    ]) expect(retiredInDocs.some((pattern) => pattern.test(line)), line).toBe(true);
    for (const line of [
      '📋  Scribe   — (silent)      Durable decision merging',
      '📋 Scribe — merged decision',
      '📋 Scribe (claude-haiku-5.5 · task-auto) — merging decisions — mechanical task → fast tier',
      '> Scribe, merge pending decisions',
      'The Scribe is a silent agent that merges accepted decisions. It does not write session logs or agent histories.',
    ]) expect(retiredInDocs.some((pattern) => pattern.test(line)), line).toBe(false);
  });

  it('the retired-phrase guard ignores case (#2686)', () => {
    expect(containsRetired('| Scribe / logger / git / release / mechanical file ops |', 'Scribe / Logger')).toBe(true);
    expect(containsRetired('| Scribe | session logger |', 'Session Logger')).toBe(true);
  });

  it('the retired-pattern guard catches the old model-selection example', () => {
    expect('📋 Scribe ({model} · task-auto) — logging session — mechanical task → fast tier').toMatch(/\bScribe\b[^\n]*—\s*logging session/);
  });

  it('the spawn prompt deletes an inbox entry only after verifying its merge', () => {
    for (const prompt of [inline, afterAgent]) {
      const steps = prompt.split('\n');
      const merge = steps.find((line) => line.includes('1. DECISION INBOX:')) ?? '';
      const verify = steps.find((line) => line.includes('2. VERIFY')) ?? '';
      expect(merge).not.toContain('squad_state_delete');
      expect(merge).toContain("Don't delete inbox entries in this step");
      expect(verify).toMatch(/Re-read `decisions\.md`\. Delete an inbox entry with `squad_state_delete` only after confirming/);
    }
  });

  it('lets the retrospective facilitator write the retro log the retro gate waits for', () => {
    // retro-enforcement blocks work until the facilitator (never Scribe) writes to .squad/log/,
    // so the source-of-truth writer table must allow that facilitator to write there.
    expect(read('.squad-templates/skills/retro-enforcement/SKILL.md')).toMatch(/facilitator agent\*\* \(the Lead or a designated member, never Scribe\)[\s\S]*Wait for the log file\*\* to be written to `\.squad\/log\/`/);
    const logRow = read('.squad-templates/skills/coordinator-source-of-truth/SKILL.md')
      .split(/\r?\n/).find((line) => line.startsWith('| `.squad/log/` |')) ?? '';
    expect(logRow).toContain('retrospective facilitator');
    expect(logRow).toContain('not Scribe');
  });

  it('the gh-aw builtin charter matches the template charter', () => {
    expect(read('workflows/shared/builtins/scribe-charter.md')).toBe(read('.squad-templates/scribe-charter.md'));
  });

  it('the watch decision-hygiene prompt defers to the charter and does not archive', () => {
    const source = read('packages/squad-cli/src/cli/commands/watch/capabilities/decision-hygiene.ts');
    expect(source).toContain('Read .squad/agents/scribe/charter.md');
    expect(source).not.toContain('If you archive anything');
    // As in the charter: accepted decisions only, and the rest stays in the inbox.
    expect(source).toContain('Merge the accepted, current decisions');
    expect(source).toContain('Leave any other inbox file where it is and report it.');
  });
});
