/**
 * #1211 C-residual: no silent catch in the state backends, and unreadable stored
 * state fails closed instead of reading as empty (which let the next git-notes
 * write replace every entry).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CircuitBreaker,
  GitExecError,
  GitNotesBackend,
  OrphanBranchBackend,
  StateBackendUncertaintyError,
  StateKeyConflictError,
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

/** The catch blocks that break the policy. Only code counts, except for the best-effort marker, a comment. */
function silentCatches(source: string): Array<{ line: number; body: string }> {
  return catchBlocks(source).filter(({ body }) => {
    const code = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
    return !/\bthrow\b/.test(code)
      && !/console\.warn\(/.test(code)
      && !/return \{ ok: false/.test(code)
      && !/best-effort/.test(body);
  });
}

describe('state-backend error-handling policy (#1211)', () => {
  it.each([
    ['an empty catch', 'try { f(); } catch { }'],
    ['a comment that only mentions throwing', 'try { f(); } catch { /* do not throw */ return {}; }'],
    ['a commented-out warning', 'try { f(); } catch (err) {\n  // console.warn(err)\n  return null;\n}'],
  ])('flags %s', (_label, source) => {
    expect(silentCatches(source)).toHaveLength(1);
  });

  it.each([
    ['a rethrow', 'try { f(); } catch (err) { throw new Error("x", { cause: err }); }'],
    ['a warning', 'try { f(); } catch { console.warn("x"); }'],
    ['a marked cleanup', 'try { f(); } catch { /* best-effort cleanup */ }'],
  ])('accepts %s', (_label, source) => {
    expect(silentCatches(source)).toEqual([]);
  });

  it('every catch rethrows, warns, returns an explicit failure, or is a commented best-effort cleanup', () => {
    const source = readFileSync(SOURCE, 'utf8');
    expect(catchBlocks(source).length).toBeGreaterThan(30);
    expect(silentCatches(source).map(({ line, body }) => `state-backend.ts:${line}: ${body.trim().replace(/\s+/g, ' ')}`)).toEqual([]);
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
      new RegExp(`refs/notes/squad .*not valid JSON.*will not read or overwrite it.*git log refs/notes/squad.*repair script from "Inspecting State".*state-backends\\.md#inspecting-state.*readable versions.*push the repaired ref`, 's'),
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

  /** The repair script from "Inspecting State → Git Notes" in the state backends guide. */
  const repairScript = (): string => {
    const marker = 'run this script there';
    const guide = readFileSync(resolve(__dirname, '../docs/src/content/docs/features/state-backends.md'), 'utf8').replace(/\r\n/g, '\n');
    const start = guide.indexOf('```bash\n', guide.indexOf(marker)) + '```bash\n'.length;
    expect(guide.indexOf(marker), marker).toBeGreaterThan(-1);
    return guide.slice(start, guide.indexOf('\n```', start));
  };
  /** Run a guide block as written, with bash in the repo. */
  const runGuide = (block: string, cwd = repo) => {
    const res = spawnSync('bash', ['-c', block], { cwd, encoding: 'utf-8' });
    return { status: res.status, out: `${res.stdout}${res.stderr}` };
  };
  const backups = () => git('for-each-ref', '--format=%(refname)', 'refs/squad-backup/').split('\n').filter(Boolean);
  const backupOf = (sha: string) => `refs/squad-backup/notes-squad-${sha.slice(0, 12)}`;
  /** A notes version written as the old code did: the whole note, on top of the current one. */
  const setNote = (note: Record<string, string>) => corrupt(JSON.stringify(note));
  const notesRefs = () => git('for-each-ref', '--format=%(refname)', 'refs/notes/').split('\n').filter(Boolean);

  it('the documented repair without a squad-state branch rebuilds the note from its history, as a new version', () => {
    const backend = new GitNotesBackend(repo);
    backend.write('decisions/a.md', 'A');
    backend.write('decisions/b.md', 'B');
    corrupt('{"decisions/a.md": "A"');
    const corruptRef = noteRef();
    expect(() => backend.read('decisions/a.md')).toThrow(StateBackendCorruptionError);

    const res = runGuide(repairScript());
    expect(res.status, res.out).toBe(0);

    expect(backend.read('decisions/a.md')).toBe('A');
    expect(backend.read('decisions/b.md')).toBe('B');
    // The backup is outside refs/notes/, which squad sync fetches and pushes, and names its commit.
    expect(backups()).toEqual([backupOf(corruptRef)]);
    expect(git('rev-parse', backupOf(corruptRef))).toBe(corruptRef);
    expect(notesRefs()).toEqual(['refs/notes/squad']);
    // A fast-forward: the corrupt version is still in the history, nothing was rewritten.
    git('merge-base', '--is-ancestor', corruptRef, 'refs/notes/squad');
  }, 60_000);

  it('the repair recovers entries that the old code dropped after damage, and keeps real deletions deleted', () => {
    // #1211 as it happened: a full note, damage, then a write that kept only its own key.
    setNote({ 'deleted.md': 'D', 'legacy/a.md': 'A', 'legacy/b.md': 'B' });
    setNote({ 'legacy/a.md': 'A', 'legacy/b.md': 'B' });
    corrupt('damaged');
    setNote({ 'new.md': 'N' });
    corrupt('damaged again');

    const res = runGuide(repairScript());
    expect(res.status, res.out).toBe(0);
    const backend = new GitNotesBackend(repo);
    expect(Object.fromEntries(['legacy/a.md', 'legacy/b.md', 'new.md', 'deleted.md'].map((k) => [k, backend.read(k)])))
      .toEqual({ 'legacy/a.md': 'A', 'legacy/b.md': 'B', 'new.md': 'N', 'deleted.md': undefined });
  }, 60_000);

  it('the repair fails, and changes nothing, when no version of the note is readable', () => {
    corrupt('not json');
    const before = noteRef();
    const res = runGuide(repairScript());
    expect(res.status).toBe(1);
    expect(res.out).toContain('Not repaired, nothing changed: no readable version of the note');
    expect(noteRef()).toBe(before);
    expect(backups()).toEqual([]);
  }, 60_000);

  it('the repair runs from a subdirectory, and leaves files in the checkout alone', () => {
    const backend = new TwoLayerBackend(repo);
    backend.write('decisions/a.md', 'A');
    backend.write('decisions/b.md', 'B');
    corrupt('not json');
    mkdirSync(join(repo, 'sub'));
    // The names an earlier version of the guide wrote to.
    for (const file of ['state.json', 'good.json', 'sub/state.json']) writeFileSync(join(repo, file), 'mine');
    git('add', '-A');
    git('commit', '-q', '-m', 'files');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    backend.delete('decisions/a.md');

    const res = runGuide(repairScript(), join(repo, 'sub'));
    expect(res.status, res.out).toBe(0);
    expect(res.out).not.toContain('kept');
    expect(backend.notes.list('decisions')).toEqual(['b.md']);
    expect(git('status', '--porcelain')).toBe('');
  }, 60_000);

  it('the repair keeps a note or state written while it runs, and fails instead', () => {
    const backend = new TwoLayerBackend(repo);
    backend.write('decisions/a.md', 'A');
    corrupt('not json');
    const inject = (ref: string) => {
      const before = '  run(top, ["update-ref", "--stdin"]';
      const script = repairScript();
      expect(script.split(before)).toHaveLength(2);
      // Another process moves the ref just before the repair's transaction.
      return script.replace(before, () => `  git("update-ref", "${ref}", git("commit-tree", "${ref}^{tree}", "-p", "${ref}", "-m", "concurrent").trim());\n${before}`);
    };
    for (const ref of ['refs/notes/squad', 'refs/heads/squad-state']) {
      const res = runGuide(inject(ref));
      expect(res.status, ref).toBe(1);
      expect(res.out).toContain('Not repaired, nothing changed');
      expect(git('log', '-1', '--format=%s', ref)).toBe('concurrent');
      expect(git('notes', '--ref=squad', 'show', root())).toBe('not json');
      expect(backups()).toEqual([]);
    }
  }, 60_000);

  it('the repair does not bring back a key deleted on a side branch that was merged into squad-state', () => {
    const backend = new TwoLayerBackend(repo);
    backend.write('decisions/a.md', 'A');
    const base = git('rev-parse', 'squad-state');
    backend.write('decisions/side.md', 'S');
    setNote({ 'decisions/a.md': 'A', 'decisions/side.md': 'S' });
    const added = git('rev-parse', 'squad-state');
    const removed = git('commit-tree', `${base}^{tree}`, '-p', added, '-m', 'delete side.md');
    const merge = git('commit-tree', `${base}^{tree}`, '-p', base, '-p', removed, '-m', 'merge');
    git('update-ref', 'refs/heads/squad-state', merge);
    corrupt('not json');

    const res = runGuide(repairScript());
    expect(res.status, res.out).toBe(0);
    expect(res.out).not.toContain('kept');
    expect(backend.notes.read('decisions/side.md')).toBeUndefined();
  }, 60_000);

  it('the repair reads the squad-state branch, not a tag of the same name', () => {
    const backend = new TwoLayerBackend(repo);
    backend.write('decisions/a.md', 'A');
    git('tag', 'squad-state', 'HEAD');
    corrupt('not json');
    const res = runGuide(repairScript());
    expect(res.status, res.out).toBe(0);
    expect(backend.notes.read('decisions/a.md')).toBe('A');
    expect(backend.notes.exists('README.md')).toBe(false);
  }, 60_000);

  it('the repair prints keys escaped, and leaves out keys Squad would not accept', () => {
    setNote({ 'evil\u001b]0;title\u0007.md': 'E', '../../outside.md': 'O', 'forged\nkept "x"': 'F' });
    new OrphanBranchBackend(repo).write('decisions/a.md', 'A');
    corrupt('not json');
    const res = runGuide(repairScript());
    expect(res.status, res.out).toBe(0);
    expect(res.out.replace(/\r?\n/g, '')).toMatch(/^[\x20-\x7e]*$/);
    expect(res.out).toContain('kept "evil\\u001b]0;title\\u0007.md"');
    expect(res.out).toContain('left out "../../outside.md"');
    expect(res.out).toContain('left out "forged\\nkept');
    expect(new GitNotesBackend(repo).list('')).not.toContain('..');
  }, 60_000);

  it('two-layer points at rebuilding the mirror from squad-state, not at an older version', () => {
    const backend = new TwoLayerBackend(repo);
    backend.write('a.md', 'A');
    corrupt('not json');
    let message = '';
    try { backend.notes.read('a.md'); } catch (err) { message = String((err as Error).message); }
    expect(message).toMatch(/only mirrors the 'squad-state' branch.*repair script.*rebuilds the note from 'squad-state'.*Don't put back an older version/s);
    // A repository that still has only the notes isn't told that a branch holds its state.
    git('update-ref', '-d', 'refs/heads/squad-state');
    try { backend.notes.read('a.md'); } catch (err) { message = String((err as Error).message); }
    expect(message).toMatch(/notes history.*rebuilds the note from its readable versions/s);
    expect(message).not.toContain('only mirrors');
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

    const res = runGuide(repairScript());
    expect(res.status, res.out).toBe(0);

    // The mirror now matches squad-state: a.md doesn't come back, though the last readable note had it.
    expect(backend.notes.read('decisions/a.md')).toBeUndefined();
    expect(backend.notes.read('decisions/b.md')).toBe('B');
    expect(backend.notes.read('decisions/c.md')).toBe('C');
    // A root key named __proto__ is an ordinary entry.
    expect(backend.notes.read('__proto__')).toBe('P');
    // The key only the notes ever had is kept, and listed so it can be imported into squad-state.
    expect(backend.notes.read('legacy/notes-only.md')).toBe('L');
    expect(res.out).toContain('kept "legacy/notes-only.md": in the notes, never on squad-state');
    expect(res.out).not.toContain('decisions/a.md');
    // So re-creating a.md succeeds in both layers, instead of failing on a stale mirror entry.
    expect(() => backend.createIfAbsent('decisions/a.md', 'A2')).not.toThrow();
    expect(backend.notes.read('decisions/a.md')).toBe('A2');
    expect(backups()).toEqual([backupOf(corruptRef)]);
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

    const res = runGuide(repairScript());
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

    const res = runGuide(repairScript());
    expect(res.status, res.out).toBe(0);
    expect(backend.notes.read('legacy/only.md')).toBe('L');
    expect(backend.notes.read('decisions/a.md')).toBe('A');
  }, 120_000);

  it('the two-layer rebuild leaves out and lists a file that is not UTF-8 text, and keeps a BOM', () => {
    const backend = new TwoLayerBackend(repo);
    backend.write('decisions/a.md', '\uFEFFA é');
    const env = { ...process.env, GIT_INDEX_FILE: join(repo, '.git', 'repair-test-index') };
    const g = (args: string[], input?: Buffer) => execFileSync('git', args, { cwd: repo, env, input, encoding: 'utf8' }).trim();
    const blob = g(['hash-object', '-w', '--stdin'], Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]));
    g(['read-tree', 'refs/heads/squad-state']);
    g(['update-index', '--add', '--cacheinfo', `100644,${blob},assets/logo.png`]);
    g(['update-ref', 'refs/heads/squad-state', g(['commit-tree', g(['write-tree']), '-p', 'refs/heads/squad-state', '-m', 'binary'])]);
    corrupt('not json');

    const res = runGuide(repairScript());
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain('left out "assets/logo.png": not UTF-8 text (still on squad-state)');
    expect(backend.notes.read('assets/logo.png')).toBeUndefined();
    expect(backend.notes.read('decisions/a.md')).toBe('\uFEFFA é');
    expect(git('rev-parse', 'refs/heads/squad-state:assets/logo.png')).toBe(blob);
  }, 120_000);

  it('asks git about the mirrored branch only to build an error', () => {
    const trace = join(repo, '.git', 'trace-hint');
    const backend = new TwoLayerBackend(repo);
    backend.write('a.md', 'A');
    const asked = (run: () => void) => {
      rmSync(trace, { force: true });
      vi.stubEnv('GIT_TRACE', trace);
      try { run(); } finally { vi.unstubAllEnvs(); }
      return readFileSync(trace, 'utf8').split('\n').filter((l) => /rev-parse --verify refs\/heads\/squad-state/.test(l)).length;
    };
    expect(asked(() => backend.notes.read('a.md'))).toBe(0);
    corrupt('not json');
    expect(asked(() => expect(() => backend.notes.read('a.md')).toThrow(/only mirrors the 'squad-state' branch/))).toBe(1);
  });

  it('the two-layer rebuild stops when refs/notes/squad also has notes on other commits', () => {
    const backend = new TwoLayerBackend(repo);
    backend.write('decisions/a.md', 'A');
    writeFileSync(join(repo, 'second.md'), 'x\n');
    git('add', 'second.md');
    git('commit', '-q', '-m', 'second');
    git('notes', '--ref=squad', 'add', '-f', '-m', 'someone else\'s note', 'HEAD');
    corrupt('not json');
    const before = noteRef();

    const res = runGuide(repairScript());
    expect(res.status).toBe(1);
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

    let error: unknown;
    try { backend.read('decisions/a.md'); } catch (err) { error = err; }
    expect(error).toBeInstanceOf(StateBackendCorruptionError);
    // Git's own words, so the operator can tell what is damaged.
    expect((error as Error).message).toMatch(/notes tree can't be read \((fatal|error): [^\n]+\)/);
    expect((error as Error).cause).toBeInstanceOf(GitExecError);
    expect(() => backend.write('decisions/b.md', 'B')).toThrow();
    expect(noteRef()).toBe(commit);
  });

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

  it('a backend opened on a subdirectory of the repository sees the same state, and keeps it on write', () => {
    mkdirSync(join(repo, 'pkg'));
    writeFileSync(join(repo, 'pkg', 'file.txt'), 'x\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'pkg');
    const top = new OrphanBranchBackend(repo);
    top.write('decisions/a.md', 'A');
    top.write('b.md', 'B');
    const sub = new OrphanBranchBackend(join(repo, 'pkg'));
    expect(sub.list('decisions')).toEqual(['a.md']);
    sub.write('decisions/new.md', 'N');
    expect(sub.delete('b.md')).toBe(true);
    expect(git('ls-tree', '-r', '--name-only', 'squad-state').split('\n')).toEqual(['decisions/a.md', 'decisions/new.md']);

    // Notes: a note on another commit must not read as an empty tree from there either.
    git('notes', '--ref=squad', 'add', '-f', '-m', '{"decisions/a.md": "A"}', 'HEAD');
    const before = noteRef();
    expect(() => new GitNotesBackend(join(repo, 'pkg')).write('x.md', 'X')).toThrow(/the ref has notes, but none Squad can read/);
    expect(noteRef()).toBe(before);
  }, 60_000);

  it('treats __proto__ and constructor as ordinary keys', () => {
    const backend = new GitNotesBackend(repo);
    expect(backend.read('constructor')).toBeUndefined();
    backend.write('__proto__', 'P');
    expect(backend.read('__proto__')).toBe('P');
    expect(backend.read('constructor')).toBeUndefined();
  });

  it('two-layer createIfAbsent reports uncertainty when the mirror is unreadable, and a retry reports the conflict', () => {
    const backend = new TwoLayerBackend(repo);
    backend.write('a.md', 'A');
    corrupt('not json');
    const before = noteRef();
    expect(() => backend.createIfAbsent('b.md', 'B')).toThrow(StateBackendUncertaintyError);
    // squad-state has the value, so retrying must not look like a fresh create.
    expect(backend.read('b.md')).toBe('B');
    expect(() => backend.createIfAbsent('b.md', 'other')).toThrow(StateKeyConflictError);
    expect(backend.read('b.md')).toBe('B');
    expect(noteRef()).toBe(before);
  });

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
