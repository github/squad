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
  CircuitBreaker,
  GitNotesBackend,
  StateBackendCorruptionError,
  TwoLayerBackend,
} from '../packages/squad-sdk/src/state-backend.js';
import * as sdk from '../packages/squad-sdk/src/index.js';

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

  it('names the ref and how to recover it from the notes history', () => {
    const backend = new GitNotesBackend(repo);
    backend.write('a.md', 'A');
    corrupt('not json');
    expect(() => backend.write('b.md', 'B')).toThrow(
      new RegExp(`refs/notes/squad .*not valid JSON.*will not read or overwrite it.*git log refs/notes/squad.*git notes --ref=squad add -f -F <file> ${root()}.*push the repaired ref`, 's'),
    );
  });

  it('never echoes the note content in the error or the warnings', () => {
    // Not JSON, and starting with the secret: V8's parse error quotes the start of the input
    // ('Unexpected token 'h', "hunter2-do"... is not valid JSON').
    const secret = 'hunter2-do-not-leak SECRET_TOKEN';
    const head = git('rev-parse', 'HEAD');

    // Two-layer warnings first: refs/notes/squad/* can't be created once refs/notes/squad exists.
    const twoLayer = new TwoLayerBackend(repo);
    git('notes', '--ref=squad/test', 'add', '-f', '-m', secret, head);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    twoLayer.readNote('squad/test', head);
    twoLayer.promoteNotes('squad/test');
    const warned = warn.mock.calls.map((c) => String(c[0])).join(' | ');
    expect(warned).toMatch(/not valid JSON/);
    expect(warned).not.toContain('hunter2-do');
    git('update-ref', '-d', 'refs/notes/squad/test');

    const backend = new GitNotesBackend(repo);
    backend.write('a.md', 'A');
    corrupt(secret);
    let message = '';
    try { backend.read('a.md'); } catch (err) { message = String((err as Error).message); }
    expect(message).toMatch(/not valid JSON/);
    expect(message).not.toContain('hunter2-do');

    // Valid JSON, but an object whose key is the stored text: the error counts entries, never names them.
    corrupt(JSON.stringify({ [secret]: 1, 'a.md': 'A' }));
    try { backend.read('a.md'); } catch (err) { message = String((err as Error).message); }
    expect(message).toMatch(/1 of 2 entries are not strings/);
    expect(message).not.toContain('hunter2-do');
    warn.mockClear();
    twoLayer.write('b.md', 'B');
    const mirrorWarning = warn.mock.calls.map((c) => String(c[0])).join(' | ');
    expect(mirrorWarning).toMatch(/notes write failed for b\.md: Unreadable Squad state/);
    expect(mirrorWarning).not.toContain('hunter2-do');
  });

  it('the documented recovery restores the last good version as a new note', () => {
    const backend = new GitNotesBackend(repo);
    backend.write('decisions/a.md', 'A');
    backend.write('decisions/b.md', 'B');
    const good = noteRef();
    corrupt('{"decisions/a.md": "A"');
    expect(() => backend.read('decisions/a.md')).toThrow(StateBackendCorruptionError);

    // The steps from "Inspecting State → Git Notes" in the state backends guide.
    git('update-ref', 'refs/notes/squad-backup', 'refs/notes/squad');
    expect(git('log', '--format=%H', 'refs/notes/squad').split('\n')).toContain(good);
    writeFileSync(join(repo, 'good.json'), git('show', `${good}:${root()}`));
    git('notes', '--ref=squad', 'add', '-f', '-F', join(repo, 'good.json'), root());

    expect(backend.read('decisions/a.md')).toBe('A');
    expect(backend.read('decisions/b.md')).toBe('B');
    // A fast-forward: the corrupt version is still in the history, nothing was rewritten.
    git('merge-base', '--is-ancestor', 'refs/notes/squad-backup', 'refs/notes/squad');
  });

  it('two-layer points at rebuilding the mirror from squad-state, not at an older version', () => {
    const backend = new TwoLayerBackend(repo);
    backend.write('a.md', 'A');
    corrupt('not json');
    let message = '';
    try { backend.notes.read('a.md'); } catch (err) { message = String((err as Error).message); }
    expect(message).toMatch(/only mirrors the 'squad-state' branch.*rebuild the note from 'squad-state'.*Don't restore an older version/s);
    expect(message).not.toMatch(/find the last good version/);
  });

  it('the documented two-layer recovery rebuilds the mirror from squad-state, so a key deleted meanwhile stays deleted', () => {
    const backend = new TwoLayerBackend(repo);
    backend.write('decisions/a.md', 'A');
    backend.write('decisions/b.md', 'B');
    corrupt('not json');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // While the mirror is unreadable, squad-state keeps changing: a.md is deleted and c.md added.
    expect(backend.delete('decisions/a.md')).toBe(true);
    backend.write('decisions/c.md', 'C');

    // The steps from "Inspecting State → Git Notes" in the state backends guide, run as written.
    const guide = readFileSync(resolve(__dirname, '../docs/src/content/docs/features/state-backends.md'), 'utf8').replace(/\r\n/g, '\n');
    const script = guide.match(/node -e '\n([\s\S]*?)\n' > state\.json/)?.[1];
    expect(script, 'rebuild script in the guide').toBeTruthy();
    git('update-ref', 'refs/notes/squad-backup', 'refs/notes/squad');
    const rebuilt = execFileSync(process.execPath, ['-e', script!], { cwd: repo, encoding: 'utf-8' });
    writeFileSync(join(repo, 'state.json'), rebuilt);
    git('notes', '--ref=squad', 'add', '-f', '-F', join(repo, 'state.json'), root());

    // The mirror now matches squad-state: a.md doesn't come back, b.md and c.md are there.
    expect(backend.notes.read('decisions/a.md')).toBeUndefined();
    expect(backend.notes.read('decisions/b.md')).toBe('B');
    expect(backend.notes.read('decisions/c.md')).toBe('C');
    // So re-creating a.md succeeds in both layers, instead of failing on a stale mirror entry.
    expect(() => backend.createIfAbsent('decisions/a.md', 'A2')).not.toThrow();
    expect(backend.notes.read('decisions/a.md')).toBe('A2');
    git('merge-base', '--is-ancestor', 'refs/notes/squad-backup', 'refs/notes/squad');
  }, 60_000);

  it('counts corruption as a successful git probe in the circuit breaker', () => {
    // Four git failures, then a read that detects corruption, then one more failure: the
    // failures are not consecutive, so the circuit must stay closed.
    const breaker = new CircuitBreaker(5, 60_000);
    const gitFailure = () => { throw new Error('git failed'); };
    const corruption = () => { throw new StateBackendCorruptionError('refs/notes/squad', 'the note is not valid JSON', ''); };
    for (let i = 0; i < 4; i++) expect(() => breaker.execute(gitFailure, 'op')).toThrow('git failed');
    expect(() => breaker.execute(corruption, 'op')).toThrow(StateBackendCorruptionError);
    expect(() => breaker.execute(gitFailure, 'op')).toThrow('git failed');
    expect(breaker.execute(() => 'ok', 'op')).toBe('ok');
  });

  it('is exported from the package index', () => {
    expect(sdk.StateBackendCorruptionError).toBe(StateBackendCorruptionError);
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
