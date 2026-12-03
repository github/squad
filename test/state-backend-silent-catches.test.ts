/**
 * #1211 C-residual: no silent catch in the state backends, and unreadable stored
 * state fails closed instead of reading as empty (which let the next git-notes
 * write replace every entry).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  GitNotesBackend,
  StateBackendCorruptionError,
  TwoLayerBackend,
} from '../packages/squad-sdk/src/state-backend.js';

const SOURCE = resolve(__dirname, '../packages/squad-sdk/src/state-backend.ts');

/** Every `catch` block in `source` (skipping the word inside comments), with its line and body. */
function catchBlocks(source: string): Array<{ line: number; body: string }> {
  const blocks: Array<{ line: number; body: string }> = [];
  const re = /\bcatch\s*(\([^)]*\))?\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    const lineStart = source.lastIndexOf('\n', m.index) + 1;
    if (/^\s*(\*|\/\/)/.test(source.slice(lineStart, m.index))) continue;
    let i = m.index + m[0].length;
    let depth = 1;
    while (depth > 0 && i < source.length) {
      const c = source[i++];
      if (c === '{') depth++;
      else if (c === '}') depth--;
    }
    blocks.push({ line: source.slice(0, m.index).split('\n').length, body: source.slice(m.index + m[0].length, i - 1) });
  }
  return blocks;
}

describe('state-backend error-handling policy (#1211)', () => {
  it('every catch rethrows, warns, returns an explicit failure, or is a commented best-effort cleanup', () => {
    const blocks = catchBlocks(readFileSync(SOURCE, 'utf8'));
    expect(blocks.length).toBeGreaterThan(30);
    const silent = blocks.filter(({ body }) =>
      !/\bthrow\b/.test(body)
      && !/console\.warn\(/.test(body)
      && !/return \{ ok: false/.test(body)
      && !/best-effort/.test(body));
    expect(silent.map(({ line, body }) => `state-backend.ts:${line}: ${body.trim().replace(/\s+/g, ' ')}`)).toEqual([]);
  });
});

describe('unreadable git-notes state fails closed (#1211)', () => {
  let repo: string;
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  const root = () => git('rev-list', '--max-parents=0', 'HEAD');
  /** Replace the backend's note on the root commit with `body`, as a foreign tool or hand edit would. */
  const corrupt = (body: string) => git('notes', '--ref=squad', 'add', '-f', '-m', body, root());
  const noteRef = () => git('rev-parse', 'refs/notes/squad');

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'squad-silent-catch-'));
    git('init', '-q');
    // The backends run git themselves, so the identity must live in the repo's config.
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    writeFileSync(join(repo, 'README.md'), '# repo\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(repo, { recursive: true, force: true });
  });

  it.each([
    ['invalid JSON', 'not json'],
    ['a JSON array', '["a.md", "b.md"]'],
    ['a JSON string', '"text"'],
    ['an entry that is not a string', '{"a.md": {"x": 1}}'],
  ])('refuses to read or overwrite a note that is %s', (_label, body) => {
    const backend = new GitNotesBackend(repo);
    backend.write('decisions/a.md', 'A');
    backend.write('decisions/b.md', 'B');
    corrupt(body);
    const before = noteRef();

    const ops: Array<[string, () => unknown]> = [
      ['write', () => backend.write('decisions/c.md', 'C')],
      ['append', () => backend.append('decisions/a.md', '+')],
      ['delete', () => backend.delete('decisions/a.md')],
      ['createIfAbsent', () => backend.createIfAbsent('decisions/d.md', 'D')],
      ['read', () => backend.read('decisions/a.md')],
      ['exists', () => backend.exists('decisions/a.md')],
      ['list', () => backend.list('decisions')],
    ];
    for (const [name, op] of ops) {
      expect(op, name).toThrow(StateBackendCorruptionError);
    }
    // Nothing was written over the unreadable note.
    expect(noteRef()).toBe(before);
    expect(git('notes', '--ref=squad', 'show', root())).toBe(body);
  });

  it('names the ref and how to inspect it', () => {
    const backend = new GitNotesBackend(repo);
    backend.write('a.md', 'A');
    corrupt('not json');
    expect(() => backend.write('b.md', 'B')).toThrow(
      new RegExp(`refs/notes/squad .*not valid JSON.*will not read or overwrite it.*git notes --ref=squad show ${root()}`, 's'),
    );
  });

  it('keeps reporting the corruption instead of opening the circuit breaker', () => {
    const backend = new GitNotesBackend(repo);
    backend.write('a.md', 'A');
    corrupt('not json');
    // The breaker opens after 5 consecutive failures; corruption must not count as one.
    for (let i = 0; i < 8; i++) {
      expect(() => backend.read('a.md')).toThrow(StateBackendCorruptionError);
    }
  });

  it('still treats a repo without notes as empty state', () => {
    const backend = new GitNotesBackend(repo);
    expect(backend.read('a.md')).toBeUndefined();
    expect(backend.list('')).toEqual([]);
    backend.write('a.md', 'A');
    expect(backend.read('a.md')).toBe('A');
  });

  it('two-layer keeps writing the orphan branch and warns, without touching the unreadable notes', () => {
    const backend = new TwoLayerBackend(repo);
    backend.write('decisions/a.md', 'A');
    corrupt('not json');
    const before = noteRef();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    backend.write('decisions/b.md', 'B');

    expect(backend.read('decisions/b.md')).toBe('B');
    expect(noteRef()).toBe(before);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/\[two-layer\] notes write failed for decisions\/b\.md: Unreadable Squad state/);
  });

  it('two-layer readNote warns when a note is not valid JSON, and still returns null', () => {
    const backend = new TwoLayerBackend(repo);
    const head = git('rev-parse', 'HEAD');
    git('notes', '--ref=squad/test', 'add', '-f', '-m', 'not json', head);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(backend.readNote('squad/test', head)).toBeNull();
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(new RegExp(`\\[two-layer\\] readNote: the note on ${head} in refs/notes/squad/test is not valid JSON`));
  });

  it('two-layer promoteNotes warns about an unparseable note, skips it and leaves it in place', () => {
    const backend = new TwoLayerBackend(repo);
    const head = git('rev-parse', 'HEAD');
    git('notes', '--ref=squad/test', 'add', '-f', '-m', 'not json', head);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = backend.promoteNotes('squad/test');

    expect(result.skipped).toBe(1);
    expect(result.promoted).toEqual([]);
    expect(git('notes', '--ref=squad/test', 'show', head)).toBe('not json');
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(new RegExp(`\\[two-layer\\] promoteNotes: skipping the note on ${head} in refs/notes/squad/test: not valid JSON`));
  });
});
