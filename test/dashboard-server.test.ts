/**
 * Dashboard server and `squad dashboard` (#2460): local-only binding, Host check, CSP, SSE replay
 * and session switching, page escaping, argument parsing and the roster.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  startDashboardServer,
  allowedHost,
  DASHBOARD_CSP,
  type DashboardServer,
} from '../packages/squad-cli/src/cli/dashboard/server.js';
import type { DashboardEvent, DashboardSource } from '../packages/squad-cli/src/cli/dashboard/sources.js';
import { parseDashboardArgs, readRoster, dashboardStatePath, claimDashboardStart } from '../packages/squad-cli/src/cli/commands/dashboard.js';
import { spawn, spawnSync } from 'node:child_process';

const UI = path.resolve(__dirname, '..', 'packages', 'squad-cli', 'src', 'dashboard-ui');
const CLI = path.resolve(__dirname, '..', 'packages', 'squad-cli', 'dist', 'cli-entry.js');

class FakeSource implements DashboardSource {
  readonly label = 'fake';
  queue: DashboardEvent[] = [];
  resetNext = false;
  takeReset() {
    const r = this.resetNext;
    this.resetNext = false;
    return r;
  }
  poll() {
    const q = this.queue;
    this.queue = [];
    return q;
  }
}

function get(port: number, p: string, host = `127.0.0.1:${port}`): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, headers: { host } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        body += c;
        if (p === '/events' && body.includes('\n\n') && body.split('\n\n').length > 3) req.destroy();
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      res.on('close', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', (e) => ((e as NodeJS.ErrnoException).code === 'ECONNRESET' ? undefined : reject(e)));
  });
}

/** Reads SSE frames until `count` data events (or a reset) arrive. */
function events(port: number, count: number): Promise<{ data: any[]; reset: boolean }> {
  return new Promise((resolve, reject) => {
    const data: any[] = [];
    let reset = false;
    let buf = '';
    const req = http.get({ host: '127.0.0.1', port, path: '/events' }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (c: string) => {
        buf += c;
        let i: number;
        while ((i = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (frame.startsWith('event: reset')) reset = true;
          const line = frame.split('\n').find((l) => l.startsWith('data: '));
          if (line && !frame.startsWith('event:')) data.push(JSON.parse(line.slice(6)));
          if (data.length >= count || reset) {
            req.destroy();
            resolve({ data, reset });
          }
        }
      });
    });
    req.on('error', (e) => ((e as NodeJS.ErrnoException).code === 'ECONNRESET' ? undefined : reject(e)));
  });
}

describe('dashboard server', () => {
  let server: DashboardServer;
  let src: DashboardSource | undefined;
  const fake = new FakeSource();

  beforeEach(async () => {
    src = fake;
    fake.queue = [{ t: 1, lane: 'coordinator', kind: 'say', text: '<img src=x onerror=alert(1)>' }];
    server = await startDashboardServer({
      uiDir: UI,
      port: 0,
      pollMs: 60_000,
      meta: () => ({ owner: 'o', repo: 'r', roles: { dallas: 'Backend' }, source: 'fake' }),
      source: () => src,
      health: () => ({ pid: 42 }),
    });
  });
  afterEach(() => server.close());

  it('listens on 127.0.0.1 only', () => {
    expect(server.url).toBe(`http://127.0.0.1:${server.port}/`);
  });

  it('rejects other Host headers (DNS rebinding)', async () => {
    expect((await get(server.port, '/', `evil.example:${server.port}`)).status).toBe(403);
    expect((await get(server.port, '/events', 'evil.example')).status).toBe(403);
    expect((await get(server.port, '/', `localhost:${server.port}`)).status).toBe(200);
    expect(allowedHost(`127.0.0.1:${server.port + 1}`, server.port)).toBe(false);
    expect(allowedHost(undefined, server.port)).toBe(false);
  });

  it('serves the page with a CSP that allows no inline script, and nothing outside the page', async () => {
    const page = await get(server.port, '/');
    expect(page.headers['content-security-policy']).toBe(DASHBOARD_CSP);
    expect(DASHBOARD_CSP).toContain("script-src 'self'");
    expect(DASHBOARD_CSP).not.toContain('unsafe-inline');
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    expect(page.body).toContain('<script src="/app.js" defer></script>');
    expect(page.body).not.toMatch(/<script\b[^>]*>(?!<\/script>)|<style\b|style="/i);
    expect((await get(server.port, '/app.js')).headers['content-type']).toContain('javascript');
    expect((await get(server.port, '/../package.json')).status).toBe(404);
    expect((await get(server.port, '/server.ts')).status).toBe(404);
  });

  it('serves meta and health', async () => {
    expect(JSON.parse((await get(server.port, '/meta')).body)).toMatchObject({ repo: 'r', roles: { dallas: 'Backend' } });
    expect(JSON.parse((await get(server.port, '/health')).body)).toEqual({ ok: true, service: 'squad-dashboard', pid: 42 });
  });

  it('replays history to new clients and streams new events, passing text through as data', async () => {
    fake.queue.push({ t: 2, lane: 'tu1', kind: 'start', text: 'go', extra: { member: 'dallas' } });
    server.tick();
    const first = await events(server.port, 2);
    expect(first.data.map((e) => e.seq)).toEqual([1, 2]);
    expect(first.data[0].text).toBe('<img src=x onerror=alert(1)>');
  });

  it('tells clients to start over when the source changes', async () => {
    const pending = events(server.port, 99);
    await new Promise((r) => setTimeout(r, 50));
    src = new FakeSource();
    server.tick();
    expect((await pending).reset).toBe(true);
  });

  it('starts over when the source replays its transcript, keeping only the replay', async () => {
    const pending = events(server.port, 99);
    await new Promise((r) => setTimeout(r, 50));
    fake.queue.push({ t: 1, lane: 'coordinator', kind: 'say', text: 'replayed' });
    fake.resetNext = true;
    server.tick();
    expect((await pending).reset).toBe(true);
    const after = await events(server.port, 1);
    expect(after.data.map((e) => e.text)).toEqual(['replayed']);
  });
});

describe('dashboard page', () => {
  const app = fs.readFileSync(path.join(UI, 'app.js'), 'utf8');

  it('builds markup only from constants or escaped values', () => {
    for (const line of app.split('\n').filter((l) => l.includes('innerHTML'))) {
      const interpolated = [...line.slice(line.indexOf('innerHTML')).matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]!);
      for (const expr of interpolated) {
        expect(/^(esc\(|clock\(|inner$|T\.number|toolItem\.n|ICON)/.test(expr.trim()) || expr.includes("=== 1 ? ''"), `${expr} in: ${line.trim()}`).toBe(true);
      }
    }
    expect(app).not.toMatch(/squad-e2e-arcade|bradygaster|blinky/);
  });

  it('escapes all five HTML-significant characters', () => {
    const esc = new Function(`${/const esc = .*;/.exec(app)![0]} return esc;`)() as (s: string) => string;
    expect(esc(`<a href="x" title='y'>&</a>`)).toBe('&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  });
});

describe('squad dashboard command', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-dash-cmd-'));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('parses actions and options', () => {
    expect(parseDashboardArgs([])).toMatchObject({ action: 'start', detach: false, streams: [] });
    expect(parseDashboardArgs(['stop'])).toMatchObject({ action: 'stop' });
    expect(parseDashboardArgs(['--port', '0', '--session', 'abc', '--detach', '--open'])).toMatchObject({ port: 0, session: 'abc', detach: true, open: true });
    expect(parseDashboardArgs(['--stream', 'a.jsonl', '--stream', 'b.jsonl']).streams).toEqual([path.resolve('a.jsonl'), path.resolve('b.jsonl')]);
    expect(() => parseDashboardArgs(['--port', 'x'])).toThrow();
    expect(() => parseDashboardArgs(['--port'])).toThrow();
    expect(() => parseDashboardArgs(['--bogus'])).toThrow();
  });

  it('keys one state file per directory', () => {
    expect(dashboardStatePath('/a/b')).toBe(dashboardStatePath('/a/b/'));
    expect(dashboardStatePath('/a/b')).not.toBe(dashboardStatePath('/a/c'));
    // Not in the temp directory: Claude Code's Bash tool has its own TMPDIR.
    expect(path.dirname(dashboardStatePath('/a/b', { SQUAD_HOME: '/h' }))).toBe(path.resolve('/h/dashboards'));
    expect(dashboardStatePath('/a/b', {})).toContain(path.join(os.homedir(), '.squad', 'dashboards'));
  });

  it('reads member roles from the charters', () => {
    const write = (rel: string, c: string) => {
      fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
      fs.writeFileSync(path.join(tmp, rel), c);
    };
    write('.squad/agents/dallas/charter.md', '# Dallas — Backend Dev\n');
    write('.squad/agents/scribe/charter.md', '# Scribe\n');
    write('.squad/agents/rai/charter.md', 'intro\n# Rai - Responsible AI\n');
    expect(readRoster(tmp)).toEqual({ dallas: 'Backend Dev', rai: 'Responsible AI' });
    expect(readRoster(path.join(tmp, 'none'))).toEqual({});
  });
});

describe('dashboard start lock', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-dash-lock-'));
    process.env['SQUAD_HOME'] = home;
  });
  afterEach(() => {
    delete process.env['SQUAD_HOME'];
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('lets one start through at a time, and takes over a lock whose holder died', async () => {
    const lock = dashboardStatePath('/w').replace(/\.json$/, '.lock');
    const release = await claimDashboardStart('/w');
    let second = false;
    const waiting = claimDashboardStart('/w').then((r) => ((second = true), r));
    await new Promise((r) => setTimeout(r, 200));
    expect(second).toBe(false);
    release();
    (await waiting)();
    expect(fs.existsSync(lock)).toBe(false);

    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
    fs.writeFileSync(lock, `${dead}\n`);
    const took = await claimDashboardStart('/w', 1000);
    expect(fs.readFileSync(lock, 'utf8').trim()).toBe(String(process.pid));
    took();
  });

  describe('when startup is blocked', () => {
    let lock: string;
    beforeEach(() => {
      vi.useFakeTimers();
      lock = dashboardStatePath('/w').replace(/\.json$/, '.lock');
      fs.mkdirSync(path.dirname(lock), { recursive: true });
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    it('backs off and times out when a directory makes the lock unreadable', async () => {
      fs.mkdirSync(lock);
      const write = fs.writeFileSync;
      let attempts = 0;
      vi.spyOn(fs, 'writeFileSync').mockImplementation((...args) => {
        // Make a synchronous retry loop fail the test instead of pinning the worker.
        if (args[0] === lock && ++attempts > 10) throw new Error('Dashboard start is spinning');
        return write(...args);
      });
      let failed = false;
      const result = claimDashboardStart('/w', 125).catch((err: unknown) => {
        failed = true;
        return err;
      });

      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(124);
      expect(failed).toBe(false);
      expect(attempts).toBeGreaterThan(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toMatchObject({
        message: expect.stringContaining(`at ${lock}. Could not read the lock. Check that the lock path is a readable file`),
      });
      expect(fs.statSync(lock).isDirectory()).toBe(true);
    });

    it('times out without replacing a lock held by a live PID', async () => {
      const content = `${process.pid}\n`;
      fs.writeFileSync(lock, content);
      const remove = vi.spyOn(fs, 'rmSync');
      const result = claimDashboardStart('/w', 125).catch((err: unknown) => err);

      await vi.advanceTimersByTimeAsync(150);
      expect(await result).toMatchObject({
        message: expect.stringContaining(`at ${lock}. PID ${process.pid} still holds the lock. Wait for that process to finish starting`),
      });
      expect(remove).not.toHaveBeenCalled();
      expect(fs.readFileSync(lock, 'utf8')).toBe(content);
    });
  });

  describe('several starts and a lock whose holder died (#2692)', () => {
    let lock: string;
    beforeEach(() => {
      vi.useFakeTimers();
      lock = dashboardStatePath('/w').replace(/\.json$/, '.lock');
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
      fs.writeFileSync(lock, `${dead}\n`);
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    it('lets only one of them through when the others act just before it removes the lock', async () => {
      const releases: Array<() => void> = [];
      const starts: Array<Promise<unknown>> = [];
      const start = () => starts.push(claimDashboardStart('/w', 60_000).then((r) => releases.push(r)));
      const rm = fs.rmSync;
      let raced = false;
      vi.spyOn(fs, 'rmSync').mockImplementation((...args) => {
        if (args[0] === lock && !raced) {
          raced = true;
          start(); // also finds the dead lock
          start(); // finds whatever that one left
        }
        return rm(...args);
      });

      start();
      expect(raced).toBe(true);
      await vi.advanceTimersByTimeAsync(3000);
      expect(releases).toHaveLength(1);
      for (let i = 0; i < 3; i++) {
        releases[i]!();
        await vi.advanceTimersByTimeAsync(200);
      }
      await Promise.all(starts);
      expect(fs.readdirSync(path.dirname(lock))).toEqual([]);
    });

    it('leaves the lock alone while another start is replacing it, and says which file to delete if that start died', async () => {
      const takeover = `${lock}.takeover`;
      fs.writeFileSync(takeover, '');
      const content = fs.readFileSync(lock, 'utf8');
      const result = claimDashboardStart('/w', 125).catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(150);
      expect(await result).toMatchObject({ message: expect.stringContaining(`delete ${takeover}`) });
      expect(fs.readFileSync(lock, 'utf8')).toBe(content);
    });
  });

  // Windows answers EPERM or EACCES, not EEXIST, while another process's removal of the lock is pending.
  describe('when creating the lock is denied (#2692)', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const on = (value: string) => Object.defineProperty(process, 'platform', { ...platform, value });
    /** Denies the first `times` attempts to create the lock (or the file beside it). Returns the number of attempts so far. */
    const deny = (code: string, times: number, suffix = '') => {
      const lock = dashboardStatePath('/w').replace(/\.json$/, '.lock') + suffix;
      const write = fs.writeFileSync;
      let attempts = 0;
      vi.spyOn(fs, 'writeFileSync').mockImplementation((...args) => {
        if (args[0] === lock && ++attempts <= times) throw Object.assign(new Error(`${code}: operation not permitted`), { code });
        return write(...args);
      });
      return () => attempts;
    };
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      Object.defineProperty(process, 'platform', platform);
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    it.each(['EPERM', 'EACCES'])('waits and tries again on Windows after %s', async (code) => {
      on('win32');
      const attempts = deny(code, 2);
      const claim = claimDashboardStart('/w');
      await vi.advanceTimersByTimeAsync(200);
      (await claim)();
      expect(attempts()).toBe(3);
    });

    it('reports a permission problem that lasts, once the deadline passes', async () => {
      on('win32');
      deny('EPERM', Infinity);
      const result = claimDashboardStart('/w', 125).catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(150);
      expect(await result).toMatchObject({ message: expect.stringMatching(/Could not create the lock \(EPERM\)/) });
    });

    it('reports it for the takeover file too, not as another start', async () => {
      on('win32');
      const lock = dashboardStatePath('/w').replace(/\.json$/, '.lock');
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      fs.writeFileSync(lock, `${spawnSync(process.execPath, ['-e', '']).pid}\n`);
      deny('EPERM', Infinity, '.takeover');
      const result = claimDashboardStart('/w', 125).catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(150);
      expect(await result).toMatchObject({ message: expect.stringContaining(`Could not create ${lock}.takeover (EPERM)`) });
      fs.rmSync(lock);
    });

    it('fails at once elsewhere, where it is never a pending removal', async () => {
      on('linux');
      const attempts = deny('EACCES', Infinity);
      await expect(claimDashboardStart('/w')).rejects.toMatchObject({ code: 'EACCES' });
      expect(attempts()).toBe(1);
    });
  });

  describe('a lock without a pid yet', () => {
    let lock: string;
    let claimed: boolean;
    const claim = () => {
      claimed = false;
      return claimDashboardStart('/w').then((r) => ((claimed = true), r));
    };
    beforeEach(() => {
      vi.useFakeTimers();
      lock = dashboardStatePath('/w').replace(/\.json$/, '.lock');
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      fs.writeFileSync(lock, '');
      // The file's age must not matter, only how long the waiting start has seen it empty.
      fs.utimesSync(lock, new Date(0), new Date(0));
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    it('names the takeover file to delete when a crash left both behind', async () => {
      const takeover = `${lock}.takeover`;
      fs.writeFileSync(takeover, '');
      const result = claimDashboardStart('/w').catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(15_100);
      expect(await result).toMatchObject({ message: expect.stringContaining(`delete ${takeover}`) });
      fs.rmSync(takeover);
    });

    it('is not mistaken for a new empty lock that replaced it just before the removal', async () => {
      const write = fs.writeFileSync;
      let replaced = false;
      vi.spyOn(fs, 'writeFileSync').mockImplementation((...args) => {
        if (args[0] === `${lock}.takeover` && !replaced) {
          replaced = true;
          // Another start took over in between: its lock is empty too, for now.
          fs.renameSync(lock, `${lock}.old`);
          write(lock, '');
          fs.rmSync(`${lock}.old`);
        }
        return write(...args);
      });
      const next = claim();
      await vi.advanceTimersByTimeAsync(2200);
      expect(replaced).toBe(true);
      expect(fs.existsSync(lock)).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(claimed).toBe(false); // the new lock gets its own grace period
      await vi.advanceTimersByTimeAsync(2000);
      (await next)();
    });

    it('belongs to a start that is just claiming it', async () => {
      const next = claim();
      await vi.advanceTimersByTimeAsync(1500);
      expect(claimed).toBe(false);
      fs.writeFileSync(lock, `${process.pid}\n`); // the owner got to writing it
      await vi.advanceTimersByTimeAsync(5000);
      expect(claimed).toBe(false);
      fs.rmSync(lock);
      await vi.advanceTimersByTimeAsync(100);
      (await next)();
    });

    it('is taken over when it stays that way', async () => {
      const next = claim();
      await vi.advanceTimersByTimeAsync(2200);
      expect(claimed).toBe(true);
      (await next)();
    });

    it('is not taken over when its contents change before the grace period ends', async () => {
      const result = claimDashboardStart('/w', 3000).catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(1950);
      fs.writeFileSync(lock, ' ');
      await vi.advanceTimersByTimeAsync(1050);
      expect(await result).toMatchObject({ message: expect.stringContaining('The lock has no PID yet') });
      expect(fs.readFileSync(lock, 'utf8')).toBe(' ');
    });

    it('is not removed when the pid arrives after the last read', async () => {
      const next = claim();
      await vi.advanceTimersByTimeAsync(1900);
      const read = fs.readFileSync.bind(fs) as (...a: unknown[]) => string;
      const removed = vi.spyOn(fs, 'rmSync');
      const reads = vi.spyOn(fs, 'readFileSync').mockImplementation(((...a: unknown[]) => {
        const content = read(...a);
        // The first read past the limit still sees it empty; the owner writes right after it.
        if ((a[0] === lock || typeof a[0] === 'number') && content === '' && performance.now() - start > 2000) fs.writeFileSync(lock, `${process.pid}\n`);
        return content;
      }) as typeof fs.readFileSync);
      const start = performance.now() - 1900;
      await vi.advanceTimersByTimeAsync(1000);
      expect(claimed).toBe(false);
      expect(removed).not.toHaveBeenCalledWith(lock, expect.anything());
      reads.mockRestore();
      expect(fs.readFileSync(lock, 'utf8').trim()).toBe(String(process.pid));
      fs.rmSync(lock);
      await vi.advanceTimersByTimeAsync(100);
      (await next)();
    });
  });
});

describe.skipIf(!fs.existsSync(CLI) || process.platform === 'win32')('squad dashboard, started twice at once', () => {
  let cwd: string;
  let home: string;
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-dash-race-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-dash-home-'));
  });
  afterEach(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const env = () => ({ ...process.env, SQUAD_HOME: home, SQUAD_DASHBOARD_NO_OPEN: '1' });
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** Starts `squad dashboard --port 0 --json` and resolves with the first JSON line it prints. */
  const start = () =>
    new Promise<{ pid: number; port: number; child: ReturnType<typeof spawn> }>((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, 'dashboard', '--port', '0', '--json'], { cwd, env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout!.on('data', (c) => {
        out += c;
        const line = out.split('\n').find((l) => l.startsWith('{'));
        if (line) resolve({ ...(JSON.parse(line) as { pid: number; port: number }), child });
      });
      child.on('exit', (code) => (out.includes('{') ? undefined : reject(new Error(`exited ${code}: ${out}`))));
    });

  it('serves one dashboard, and one stop leaves none running', async () => {
    const [a, b] = await Promise.all([start(), start()]);
    try {
      expect(a.pid).toBe(b.pid);
      expect(a.port).toBe(b.port);
      const server = a.child.pid === a.pid ? a.child : b.child;
      const other = server === a.child ? b.child : a.child;
      await new Promise((r) => (other.exitCode !== null ? r(undefined) : other.on('exit', r)));
      expect(other.exitCode).toBe(0);

      const stop = spawnSync(process.execPath, [CLI, 'dashboard', 'stop', '--json'], { cwd, env: env(), encoding: 'utf8' });
      expect(JSON.parse(stop.stdout)).toMatchObject({ running: false });
      for (let i = 0; i < 30 && alive(a.pid); i++) await new Promise((r) => setTimeout(r, 100));
      expect(alive(a.pid)).toBe(false);
    } finally {
      a.child.kill();
      b.child.kill();
    }
  }, 30_000);
});
