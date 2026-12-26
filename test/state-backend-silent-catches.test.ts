/**
 * #1211 C-residual: no silent catch in the state backends, and unreadable stored
 * state fails closed instead of reading as empty (which let the next git-notes
 * write replace every entry).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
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

  /** A bash block from "Inspecting State → Git Notes" in the state backends guide: the first after `marker`. */
  const guideBlock = (marker: string): string => {
    const guide = readFileSync(resolve(__dirname, '../docs/src/content/docs/features/state-backends.md'), 'utf8').replace(/\r\n/g, '\n');
    const start = guide.indexOf('```bash\n', guide.indexOf(marker)) + '```bash\n'.length;
    expect(guide.indexOf(marker), marker).toBeGreaterThan(-1);
    return guide.slice(start, guide.indexOf('\n```', start));
  };
  /** Run a guide block as written, with bash in the repo. */
  const runGuide = (block: string, env: NodeJS.ProcessEnv = process.env) => {
    const res = spawnSync('bash', ['-c', block], { cwd: repo, encoding: 'utf-8', env });
    return { status: res.status, out: `${res.stdout}${res.stderr}` };
  };
  const backups = () => git('for-each-ref', '--format=%(refname)', 'refs/squad-backup/').split('\n').filter(Boolean);
  const notesRefs = () => git('for-each-ref', '--format=%(refname)', 'refs/notes/').split('\n').filter(Boolean);

  it('the documented git-notes recovery restores the last good version as a new note, with the backup outside refs/notes/', () => {
    const backend = new GitNotesBackend(repo);
    backend.write('decisions/a.md', 'A');
    backend.write('decisions/b.md', 'B');
    const good = noteRef();
    corrupt('{"decisions/a.md": "A"');
    const corruptRef = noteRef();
    expect(() => backend.read('decisions/a.md')).toThrow(StateBackendCorruptionError);

    const res = runGuide(guideBlock('With `git-notes`, the note is the only copy').replace('<commit>', good));
    expect(res.status, res.out).toBe(0);

    expect(backend.read('decisions/a.md')).toBe('A');
    expect(backend.read('decisions/b.md')).toBe('B');
    // The backup is outside refs/notes/, which squad sync fetches and pushes, and names its commit.
    expect(backups()).toEqual([`refs/squad-backup/notes-squad-${git('rev-parse', '--short', corruptRef)}`]);
    expect(notesRefs()).toEqual(['refs/notes/squad']);
    // A fast-forward: the corrupt version is still in the history, nothing was rewritten.
    git('merge-base', '--is-ancestor', corruptRef, 'refs/notes/squad');
  }, 60_000);

  it('a failed git-notes recovery leaves the note as it is', () => {
    const backend = new GitNotesBackend(repo);
    backend.write('decisions/a.md', 'A');
    corrupt('not json');
    const before = noteRef();
    // The extraction fails (no such commit), so the note must not be replaced by an empty file.
    const res = runGuide(guideBlock('With `git-notes`, the note is the only copy').replace('<commit>', '0000000'));
    expect(res.status).not.toBe(0);
    expect(noteRef()).toBe(before);
    expect(git('notes', '--ref=squad', 'show', root())).toBe('not json');
  }, 60_000);

  it('two-layer points at rebuilding the mirror from squad-state, not at an older version', () => {
    const backend = new TwoLayerBackend(repo);
    backend.write('a.md', 'A');
    corrupt('not json');
    let message = '';
    try { backend.notes.read('a.md'); } catch (err) { message = String((err as Error).message); }
    expect(message).toMatch(/only mirrors the 'squad-state' branch.*refs\/squad-backup\/notes-squad-.*rebuild the note from one commit of 'squad-state'.*Don't restore an older version/s);
    expect(message).not.toMatch(/find the last good version/);
  });

  it('the documented two-layer recovery rebuilds the mirror from squad-state: deleted keys stay deleted, legacy and __proto__ keys survive', () => {
    // An entry from the old git-notes backend, which never reached squad-state.
    new GitNotesBackend(repo).write('legacy/notes-only.md', 'L');
    const backend = new TwoLayerBackend(repo);
    backend.write('decisions/a.md', 'A');
    backend.write('decisions/b.md', 'B');
    backend.write('__proto__', 'P');
    corrupt('not json');
    const corruptRef = noteRef();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // While the mirror is unreadable, squad-state keeps changing: a.md is deleted and c.md added.
    expect(backend.delete('decisions/a.md')).toBe(true);
    backend.write('decisions/c.md', 'C');

    const res = runGuide(guideBlock('Rebuild the note from one commit of `squad-state`'));
    expect(res.status, res.out).toBe(0);
    expect(res.out).not.toContain('Not repaired');

    // The mirror now matches squad-state: a.md doesn't come back, though the last readable note had it.
    expect(backend.notes.read('decisions/a.md')).toBeUndefined();
    expect(backend.notes.read('decisions/b.md')).toBe('B');
    expect(backend.notes.read('decisions/c.md')).toBe('C');
    // A root key named __proto__ is an ordinary entry.
    expect(backend.notes.read('__proto__')).toBe('P');
    // The key only the notes ever had is kept, and listed so it can be imported into squad-state.
    expect(backend.notes.read('legacy/notes-only.md')).toBe('L');
    expect(res.out).toContain('kept legacy/notes-only.md: it is in the notes but was never on squad-state');
    expect(res.out).not.toContain('kept decisions/a.md');
    // So re-creating a.md succeeds in both layers, instead of failing on a stale mirror entry.
    expect(() => backend.createIfAbsent('decisions/a.md', 'A2')).not.toThrow();
    expect(backend.notes.read('decisions/a.md')).toBe('A2');
    expect(backups()).toEqual([`refs/squad-backup/notes-squad-${git('rev-parse', '--short', corruptRef)}`]);
    git('merge-base', '--is-ancestor', corruptRef, 'refs/notes/squad');
  }, 120_000);

  it('the two-layer rebuild keeps notes-only keys that look like paths on squad-state: a glob, or a directory prefix', () => {
    const legacy = new GitNotesBackend(repo);
    legacy.write('legacy/*.md', 'G');
    legacy.write('archive', 'R');
    const backend = new TwoLayerBackend(repo);
    backend.write('legacy/a.md', 'A');
    backend.write('archive/old.md', 'O');
    expect(backend.delete('legacy/a.md')).toBe(true);
    corrupt('not json');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = runGuide(guideBlock('Rebuild the note from one commit of `squad-state`'));
    expect(res.status, res.out).toBe(0);
    // Neither key was ever a file on squad-state, though `legacy/a.md` and `archive/old.md` were.
    expect(backend.notes.read('legacy/*.md')).toBe('G');
    expect(backend.notes.read('archive')).toBe('R');
    expect(backend.notes.read('archive/old.md')).toBe('O');
    expect(backend.notes.read('legacy/a.md')).toBeUndefined();
  }, 120_000);

  it('the two-layer rebuild skips a note version that is not an object of strings, and recovers legacy keys from an older one', () => {
    new GitNotesBackend(repo).write('legacy/only.md', 'L');
    const backend = new TwoLayerBackend(repo);
    backend.write('decisions/a.md', 'A');
    corrupt(JSON.stringify({ 'decisions/a.md': { not: 'a string' } }));

    const res = runGuide(guideBlock('Rebuild the note from one commit of `squad-state`'));
    expect(res.status, res.out).toBe(0);
    expect(backend.notes.read('legacy/only.md')).toBe('L');
    expect(backend.notes.read('decisions/a.md')).toBe('A');
  }, 120_000);

  it('the two-layer rebuild stops when refs/notes/squad also has notes on other commits', () => {
    const backend = new TwoLayerBackend(repo);
    backend.write('decisions/a.md', 'A');
    writeFileSync(join(repo, 'second.md'), 'x\n');
    git('add', 'second.md');
    git('commit', '-q', '-m', 'second');
    git('notes', '--ref=squad', 'add', '-f', '-m', 'someone else\'s note', 'HEAD');
    corrupt('not json');
    const before = noteRef();

    const res = runGuide(guideBlock('Rebuild the note from one commit of `squad-state`'));
    expect(res.out).toContain('also has notes on 1 other commit(s)');
    expect(res.out).toContain('Not repaired');
    expect(noteRef()).toBe(before);
  }, 60_000);

  it('fails closed when the notes tree itself cannot be read', () => {
    const backend = new GitNotesBackend(repo);
    backend.write('decisions/a.md', 'A');
    // A notes commit whose tree object is gone, as in a damaged or partial clone.
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: 'x', encoding: 'utf-8' }).trim();
    const tree = execFileSync('git', ['mktree'], { cwd: repo, input: `100644 blob ${blob}\tnot-the-root\n`, encoding: 'utf-8' }).trim();
    const commit = git('commit-tree', tree, '-p', noteRef(), '-m', 'damaged');
    git('update-ref', 'refs/notes/squad', commit);
    rmSync(join(repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));

    expect(() => backend.read('decisions/a.md')).toThrow(StateBackendCorruptionError);
    expect(() => backend.write('decisions/b.md', 'B')).toThrow();
    expect(noteRef()).toBe(commit);
  });

  it('a failed two-layer rebuild leaves the note as it is', () => {
    const backend = new TwoLayerBackend(repo);
    backend.write('decisions/a.md', 'A');
    corrupt('not json');
    const before = noteRef();
    // A `node` that fails: the rebuild produces nothing, so the note must not be replaced.
    const bin = join(repo, 'fake-bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const res = runGuide(guideBlock('Rebuild the note from one commit of `squad-state`'), { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` });
    expect(res.out).toContain('Not repaired');
    expect(noteRef()).toBe(before);
    expect(git('notes', '--ref=squad', 'show', root())).toBe('not json');
  }, 60_000);

  it('fails closed when the root commit has no note but the ref holds others', () => {
    const backend = new GitNotesBackend(repo);
    backend.write('decisions/a.md', 'A');
    writeFileSync(join(repo, 'second.md'), 'x\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'second');
    // The state note now sits on another commit, as after a wrong anchor or a hand edit.
    git('notes', '--ref=squad', 'add', '-f', '-m', '{"decisions/a.md": "A"}', 'HEAD');
    git('notes', '--ref=squad', 'remove', root());
    const before = noteRef();
    expect(() => backend.read('decisions/a.md')).toThrow(/the ref has notes, but none Squad can read on the root commit/);
    expect(() => backend.write('decisions/b.md', 'B')).toThrow(StateBackendCorruptionError);
    expect(noteRef()).toBe(before);
  });

  it('fails closed in a shallow clone, whose root commit is not the one the note is on', () => {
    new GitNotesBackend(repo).write('decisions/a.md', 'A');
    writeFileSync(join(repo, 'second.md'), 'x\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'second');
    const shallow = join(repo, '..', `${basename(repo)}-shallow`);
    execFileSync('git', ['clone', '-q', '--depth', '1', pathToFileURL(repo).href, shallow], { stdio: 'pipe' });
    try {
      const inShallow = (...args: string[]) => execFileSync('git', args, { cwd: shallow, encoding: 'utf-8', stdio: 'pipe' }).trim();
      inShallow('config', 'user.name', 'Test');
      inShallow('config', 'user.email', 'test@example.com');
      inShallow('fetch', '-q', 'origin', 'refs/notes/squad:refs/notes/squad');
      const before = inShallow('rev-parse', 'refs/notes/squad');
      const backend = new GitNotesBackend(shallow);
      expect(() => backend.read('decisions/a.md')).toThrow(/shallow clone.*git fetch --unshallow/s);
      expect(() => backend.write('decisions/b.md', 'B')).toThrow(StateBackendCorruptionError);
      expect(inShallow('rev-parse', 'refs/notes/squad')).toBe(before);

      // After unshallowing, the same backend finds the real root instead of the cached boundary.
      inShallow('fetch', '-q', '--unshallow');
      expect(backend.read('decisions/a.md')).toBe('A');
    } finally {
      rmSync(shallow, { recursive: true, force: true });
    }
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
