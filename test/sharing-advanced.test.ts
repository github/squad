/**
 * Advanced sharing tests: versioning, agent-repo, cache, conflicts
 * (M5-6 #129, M5-7 #131, M5-8 #132, M5-9 #133)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  pinAgentVersion,
  resolveVersion,
  compareAgentVersions,
  getVersionHistory,
  clearVersionStore,
  type VersionPin,
  type AgentVersionResolver,
} from '@bradygaster/squad-sdk/sharing';
import {
  configureAgentRepo,
  listRepoAgents,
  pullAgent,
  pushAgent,
  type AgentRepoConfig,
  type AgentRepoOperations,
} from '@bradygaster/squad-sdk/sharing';
import {
  AgentCache,
  DEFAULT_AGENT_TTL,
  DEFAULT_SKILL_TTL,
  type CacheEntry,
  type CacheStats,
} from '@bradygaster/squad-sdk/sharing';
import {
  detectConflicts,
  resolveConflicts,
  generateConflictReport,
  type IncomingBundle,
  type Conflict,
  type ConflictStrategy,
} from '@bradygaster/squad-sdk/sharing';
import type { AgentDefinition } from '@bradygaster/squad-sdk/config';
import type { SquadConfig } from '@bradygaster/squad-sdk/config';

// ===== Helpers =====

function makeAgent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    name: overrides.name ?? 'test-agent',
    role: overrides.role ?? 'tester',
    source: overrides.source ?? 'local',
    charter: overrides.charter ?? '# Test Agent\nA test agent.',
    model: overrides.model,
    tools: overrides.tools,
    skills: overrides.skills,
    history: overrides.history,
  };
}

function makeConfig(overrides: Partial<SquadConfig> = {}): SquadConfig {
  return {
    version: overrides.version ?? '0.6.0',
    team: overrides.team ?? { name: 'Test Squad', description: 'A test squad' },
    routing: overrides.routing ?? { rules: [], fallbackBehavior: 'coordinator' },
    models: overrides.models ?? {
      default: 'claude-sonnet-4',
      defaultTier: 'standard',
      tiers: { standard: ['claude-sonnet-4'], fast: ['claude-haiku-4.5'] },
    },
    agents: overrides.agents ?? [{ name: 'verbal', role: 'prompt-engineer' }],
  };
}

function makeOps(
  dirs: Array<{ name: string; type: 'file' | 'dir' }> = [],
  files: Record<string, string> = {},
): AgentRepoOperations {
  return {
    listDirectory: vi.fn(async () => dirs),
    getFileContent: vi.fn(async (_o, _r, p) => files[p] ?? null),
    pushFile: vi.fn(async () => ({ sha: 'abc123' })),
  };
}

const CHARTER = `## Identity
**Name:** TestBot
**Role:** Test Runner

## Tools
- vitest
`;

// ======================
// M5-6: Versioning Tests
// ======================

describe('Versioning (M5-6)', () => {
  beforeEach(() => {
    clearVersionStore();
  });

  describe('pinAgentVersion', () => {
    it('should create a version pin with correct fields', () => {
      const pin = pinAgentVersion('verbal', 'abc123');
      expect(pin.agentId).toBe('verbal');
      expect(pin.sha).toBe('abc123');
      expect(pin.source).toBe('local');
      expect(typeof pin.timestamp).toBe('number');
    });

    it('should store pin in version history', () => {
      pinAgentVersion('verbal', 'sha1');
      pinAgentVersion('verbal', 'sha2');
      const history = getVersionHistory('verbal');
      expect(history).toHaveLength(2);
    });

    it('should support github source', () => {
      const pin = pinAgentVersion('verbal', 'abc', 'github');
      expect(pin.source).toBe('github');
    });

    it('should support "latest" as special SHA', () => {
      const pin = pinAgentVersion('verbal', 'latest');
      expect(pin.sha).toBe('latest');
    });
  });

  describe('getVersionHistory', () => {
    it('should return empty array for unknown agent', () => {
      expect(getVersionHistory('unknown')).toEqual([]);
    });

    it('should return pins in chronological order', () => {
      pinAgentVersion('a', 'sha1');
      pinAgentVersion('a', 'sha2');
      const history = getVersionHistory('a');
      expect(history[0].sha).toBe('sha1');
      expect(history[1].sha).toBe('sha2');
    });

    it('should return a copy (not mutable reference)', () => {
      pinAgentVersion('a', 'sha1');
      const h1 = getVersionHistory('a');
      h1.push({ agentId: 'a', sha: 'fake', timestamp: 0, source: 'local' });
      expect(getVersionHistory('a')).toHaveLength(1);
    });
  });

  describe('resolveVersion', () => {
    it('should resolve a pinned version via resolver', async () => {
      const agent = makeAgent({ name: 'verbal' });
      const resolver: AgentVersionResolver = vi.fn(async () => agent);
      const pin = pinAgentVersion('verbal', 'abc123');

      const result = await resolveVersion(pin, resolver);
      expect(result).toBe(agent);
      expect(resolver).toHaveBeenCalledWith('verbal', 'abc123');
    });

    it('should resolve "latest" via headResolver', async () => {
      const agent = makeAgent({ name: 'verbal' });
      const resolver: AgentVersionResolver = vi.fn(async () => agent);
      const headResolver = vi.fn(async () => 'head-sha');
      const pin = pinAgentVersion('verbal', 'latest');

      const result = await resolveVersion(pin, resolver, headResolver);
      expect(result).toBe(agent);
      expect(headResolver).toHaveBeenCalledWith('verbal');
      expect(resolver).toHaveBeenCalledWith('verbal', 'head-sha');
    });

    it('should return null for "latest" without headResolver', async () => {
      const resolver: AgentVersionResolver = vi.fn(async () => null);
      const pin = pinAgentVersion('verbal', 'latest');

      const result = await resolveVersion(pin, resolver);
      expect(result).toBeNull();
    });
  });

  describe('compareAgentVersions', () => {
    it('should detect changed fields between versions', async () => {
      const agentA = makeAgent({ name: 'verbal', role: 'prompter', charter: 'v1' });
      const agentB = makeAgent({ name: 'verbal', role: 'engineer', charter: 'v2' });
      const resolver: AgentVersionResolver = vi.fn(async (_id, sha) =>
        sha === 'sha1' ? agentA : agentB,
      );
      const pinA: VersionPin = { agentId: 'verbal', sha: 'sha1', timestamp: 1, source: 'local' };
      const pinB: VersionPin = { agentId: 'verbal', sha: 'sha2', timestamp: 2, source: 'local' };

      const diff = await compareAgentVersions(pinA, pinB, resolver);
      expect(diff.fields).toContain('role');
      expect(diff.fields).toContain('charter');
      expect(diff.agentId).toBe('verbal');
    });

    it('should return __unresolvable__ when agents cannot be resolved', async () => {
      const resolver: AgentVersionResolver = vi.fn(async () => null);
      const pinA: VersionPin = { agentId: 'x', sha: 'sha1', timestamp: 1, source: 'local' };
      const pinB: VersionPin = { agentId: 'x', sha: 'sha2', timestamp: 2, source: 'local' };

      const diff = await compareAgentVersions(pinA, pinB, resolver);
      expect(diff.fields).toContain('__unresolvable__');
    });

    it('should detect tool changes', async () => {
      const agentA = makeAgent({ tools: ['edit'] });
      const agentB = makeAgent({ tools: ['edit', 'grep'] });
      const resolver: AgentVersionResolver = vi.fn(async (_id, sha) =>
        sha === 'a' ? agentA : agentB,
      );
      const pinA: VersionPin = { agentId: 't', sha: 'a', timestamp: 1, source: 'local' };
      const pinB: VersionPin = { agentId: 't', sha: 'b', timestamp: 2, source: 'local' };

      const diff = await compareAgentVersions(pinA, pinB, resolver);
      expect(diff.fields).toContain('tools');
    });
  });

  describe('clearVersionStore', () => {
    it('should remove all stored versions', () => {
      pinAgentVersion('a', 'sha1');
      pinAgentVersion('b', 'sha2');
      clearVersionStore();
      expect(getVersionHistory('a')).toHaveLength(0);
      expect(getVersionHistory('b')).toHaveLength(0);
    });
  });
});

// ========================
// M5-7: Agent Repo Tests
// ========================

describe('Agent Repo (M5-7)', () => {
  describe('configureAgentRepo', () => {
    it('should validate and return config with defaults', () => {
      const config = configureAgentRepo({ owner: 'acme', repo: 'squad-team' });
      expect(config.owner).toBe('acme');
      expect(config.repo).toBe('squad-team');
      expect(config.branch).toBe('main');
      expect(config.path).toBe('.squad/agents');
    });

    it('should preserve custom branch and path', () => {
      const config = configureAgentRepo({
        owner: 'acme',
        repo: 'squad',
        branch: 'develop',
        path: 'custom/agents',
      });
      expect(config.branch).toBe('develop');
      expect(config.path).toBe('custom/agents');
    });

    it('should throw on missing owner', () => {
      expect(() => configureAgentRepo({ owner: '', repo: 'x' })).toThrow('owner is required');
    });

    it('should throw on missing repo', () => {
      expect(() => configureAgentRepo({ owner: 'x', repo: '' })).toThrow('repo is required');
    });

    it('should preserve authentication config', () => {
      const config = configureAgentRepo({
        owner: 'acme',
        repo: 'squad',
        authentication: { type: 'token', token: 'ghp_xxx' },
      });
      expect(config.authentication?.type).toBe('token');
    });
  });

  describe('listRepoAgents', () => {
    it('should list agents from repo', async () => {
      const ops = makeOps(
        [{ name: 'verbal', type: 'dir' }, { name: 'fenster', type: 'dir' }],
        {
          '.squad/agents/verbal/charter.md': CHARTER,
          '.squad/agents/fenster/charter.md': '## Identity\n**Name:** Fenster\n**Role:** Architect',
        },
      );
      const config = configureAgentRepo({ owner: 'acme', repo: 'squad' });

      const agents = await listRepoAgents(config, ops);
      expect(agents).toHaveLength(2);
      expect(agents[0].source).toContain('github:acme/squad');
    });

    it('should return empty for no agents', async () => {
      const ops = makeOps([], {});
      const config = configureAgentRepo({ owner: 'acme', repo: 'squad' });

      const agents = await listRepoAgents(config, ops);
      expect(agents).toHaveLength(0);
    });
  });

  describe('pullAgent', () => {
    it('should pull agent definition from repo', async () => {
      const ops = makeOps([], {
        '.squad/agents/testbot/charter.md': CHARTER,
      });
      const config = configureAgentRepo({ owner: 'acme', repo: 'squad' });

      const agent = await pullAgent(config, 'testbot', ops);
      expect(agent).not.toBeNull();
      expect(agent!.name).toBe('TestBot');
      expect(agent!.role).toBe('Test Runner');
      expect(agent!.charter).toBe(CHARTER);
    });

    it('should include history when available', async () => {
      const ops = makeOps([], {
        '.squad/agents/testbot/charter.md': CHARTER,
        '.squad/agents/testbot/history.md': '# History',
      });
      const config = configureAgentRepo({ owner: 'acme', repo: 'squad' });

      const agent = await pullAgent(config, 'testbot', ops);
      expect(agent!.history).toBe('# History');
    });

    it('should return null for missing agent', async () => {
      const ops = makeOps([], {});
      const config = configureAgentRepo({ owner: 'acme', repo: 'squad' });

      const agent = await pullAgent(config, 'missing', ops);
      expect(agent).toBeNull();
    });
  });

  describe('pushAgent', () => {
    it('should push agent charter to repo', async () => {
      const ops = makeOps();
      const config = configureAgentRepo({ owner: 'acme', repo: 'squad' });
      const agent = makeAgent({ name: 'verbal', charter: '# Verbal charter' });

      const result = await pushAgent(config, agent, ops);
      expect(result.success).toBe(true);
      expect(result.sha).toBe('abc123');
      expect(result.errors).toHaveLength(0);
    });

    it('should return errors on push failure', async () => {
      const ops = makeOps();
      ops.pushFile = vi.fn(async () => { throw new Error('Permission denied'); });
      const config = configureAgentRepo({ owner: 'acme', repo: 'squad' });
      const agent = makeAgent();

      const result = await pushAgent(config, agent, ops);
      expect(result.success).toBe(false);
      expect(result.errors).toContain('Permission denied');
    });
  });
});

// ====================
// M5-8: Cache Tests
// ====================

describe('AgentCache (M5-8)', () => {
  it('should return null for missing keys', () => {
    const cache = new AgentCache();
    expect(cache.get('nonexistent')).toBeNull();
  });

  it('should store and retrieve values', () => {
    const cache = new AgentCache();
    const agent = makeAgent({ name: 'cached-agent' });
    cache.set('agent-1', agent);

    const retrieved = cache.get('agent-1');
    expect(retrieved).toEqual(agent);
  });

  it('should track hit and miss stats', () => {
    const cache = new AgentCache();
    cache.get('miss1');
    cache.get('miss2');
    cache.set('hit', makeAgent());
    cache.get('hit');

    const stats = cache.getStats();
    expect(stats.misses).toBe(2);
    expect(stats.hits).toBe(1);
    expect(stats.size).toBe(1);
  });

  it('should invalidate entries', () => {
    const cache = new AgentCache();
    cache.set('a', makeAgent());
    expect(cache.invalidate('a')).toBe(true);
    expect(cache.get('a')).toBeNull();
    expect(cache.getStats().evictions).toBe(1);
  });

  it('should return false when invalidating non-existent key', () => {
    const cache = new AgentCache();
    expect(cache.invalidate('x')).toBe(false);
  });

  it('should clear all entries', () => {
    const cache = new AgentCache();
    cache.set('a', makeAgent());
    cache.set('b', makeAgent());
    cache.clear();

    expect(cache.get('a')).toBeNull();
    expect(cache.get('b')).toBeNull();
    expect(cache.getStats().size).toBe(0);
  });

  it('should evict expired entries on get', () => {
    const cache = new AgentCache(1); // 1ms TTL
    cache.set('expire', makeAgent());

    // Force expiration
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(cache.get('expire')).toBeNull();
        expect(cache.getStats().evictions).toBe(1);
        resolve();
      }, 10);
    });
  });

  it('should respect custom TTL per entry', () => {
    const cache = new AgentCache(60_000);
    cache.set('long', makeAgent(), 120_000);
    cache.set('short', makeAgent(), 1);

    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(cache.get('long')).not.toBeNull();
        expect(cache.get('short')).toBeNull();
        resolve();
      }, 10);
    });
  });

  it('should check has() correctly', () => {
    const cache = new AgentCache();
    cache.set('a', makeAgent());
    expect(cache.has('a')).toBe(true);
    expect(cache.has('b')).toBe(false);
  });

  it('should list non-expired entries', () => {
    const cache = new AgentCache();
    cache.set('a', makeAgent());
    cache.set('b', makeAgent());
    const entries = cache.entries();
    expect(entries).toHaveLength(2);
  });

  it('should have correct default TTL constants', () => {
    expect(DEFAULT_AGENT_TTL).toBe(60 * 60 * 1000);
    expect(DEFAULT_SKILL_TTL).toBe(5 * 60 * 1000);
  });

  it('should work with generic types', () => {
    const cache = new AgentCache<string>(60_000);
    cache.set('key', 'string-value');
    expect(cache.get('key')).toBe('string-value');
  });

  it('should track evictions on clear correctly', () => {
    const cache = new AgentCache();
    cache.set('a', makeAgent());
    cache.set('b', makeAgent());
    cache.clear();

    const stats = cache.getStats();
    expect(stats.evictions).toBe(2);
  });

  it('should record source in cache entries', () => {
    const cache = new AgentCache();
    cache.set('a', makeAgent(), undefined, 'github');
    const entries = cache.entries();
    expect(entries[0][1].source).toBe('github');
  });
});

// =========================
// M5-9: Conflict Tests
// =========================

describe('Conflict Resolution (M5-9)', () => {
  const baseConfig = makeConfig();

  describe('detectConflicts', () => {
    it('should detect no conflicts for identical config', () => {
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: { ...baseConfig },
      };
      const conflicts = detectConflicts(baseConfig, incoming);
      expect(conflicts).toHaveLength(0);
    });

    it('should detect added fields', () => {
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: { ...baseConfig, hooks: { scrubPii: true } } as Partial<SquadConfig>,
      };
      const conflicts = detectConflicts(
        makeConfig({ hooks: undefined }),
        incoming,
      );
      const added = conflicts.filter(c => c.type === 'added');
      expect(added.length).toBeGreaterThan(0);
    });

    it('should detect modified fields', () => {
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: { ...baseConfig, version: '1.0.0' },
      };
      const conflicts = detectConflicts(baseConfig, incoming);
      const modified = conflicts.filter(c => c.type === 'modified');
      expect(modified.length).toBeGreaterThan(0);
      expect(modified.some(c => c.path === 'version')).toBe(true);
    });

    it('should detect removed fields', () => {
      const existing = makeConfig({ hooks: { scrubPii: true } });
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: { version: '0.6.0' },
      };
      const conflicts = detectConflicts(existing, incoming);
      const removed = conflicts.filter(c => c.type === 'removed');
      expect(removed.length).toBeGreaterThan(0);
    });

    it('should use dotted paths for nested fields', () => {
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: { ...baseConfig, team: { name: 'New Name' } },
      };
      const conflicts = detectConflicts(baseConfig, incoming);
      const teamConflict = conflicts.find(c => c.path === 'team.name');
      expect(teamConflict).toBeDefined();
    });
  });

  describe('resolveConflicts', () => {
    it('keep-existing should return existing config unchanged', () => {
      const conflicts: Conflict[] = [
        { path: 'version', existingValue: '0.6.0', incomingValue: '1.0.0', type: 'modified' },
      ];
      const result = resolveConflicts(baseConfig, conflicts, 'keep-existing');
      expect(result.version).toBe('0.6.0');
    });

    it('use-incoming should apply all incoming values', () => {
      const conflicts: Conflict[] = [
        { path: 'version', existingValue: '0.6.0', incomingValue: '1.0.0', type: 'modified' },
      ];
      const result = resolveConflicts(baseConfig, conflicts, 'use-incoming');
      expect(result.version).toBe('1.0.0');
    });

    it('use-incoming should delete removed fields', () => {
      const existing = makeConfig();
      const conflicts: Conflict[] = [
        { path: 'team.description', existingValue: 'A test squad', incomingValue: undefined, type: 'removed' },
      ];
      const result = resolveConflicts(existing, conflicts, 'use-incoming');
      expect(result.team.description).toBeUndefined();
    });

    it('merge should add new fields but keep existing on conflicts', () => {
      const conflicts: Conflict[] = [
        { path: 'version', existingValue: '0.6.0', incomingValue: '1.0.0', type: 'modified' },
        { path: 'team.projectContext', existingValue: undefined, incomingValue: 'New context', type: 'added' },
      ];
      const result = resolveConflicts(baseConfig, conflicts, 'merge');
      expect(result.version).toBe('0.6.0'); // kept existing
      expect(result.team.projectContext).toBe('New context'); // added new
    });

    it('manual should return existing config unchanged', () => {
      const conflicts: Conflict[] = [
        { path: 'version', existingValue: '0.6.0', incomingValue: '1.0.0', type: 'modified' },
      ];
      const result = resolveConflicts(baseConfig, conflicts, 'manual');
      expect(result.version).toBe('0.6.0');
    });

    it('use-incoming should preserve nested object when replacing a primitive', () => {
      const existing = { ...makeConfig(), extra: 42 } as unknown as SquadConfig;
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: { ...makeConfig(), extra: { nested: 1 } } as unknown as Partial<SquadConfig>,
      };
      const conflicts = detectConflicts(existing, incoming);
      const result = resolveConflicts(existing, conflicts, 'use-incoming') as unknown as Record<string, unknown>;
      expect(result.extra).toEqual({ nested: 1 });
    });

    it('use-incoming should replace nested object with a primitive', () => {
      const existing = { ...makeConfig(), extra: { nested: 1 } } as unknown as SquadConfig;
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: { ...makeConfig(), extra: 42 } as unknown as Partial<SquadConfig>,
      };
      const conflicts = detectConflicts(existing, incoming);
      const result = resolveConflicts(existing, conflicts, 'use-incoming') as unknown as Record<string, unknown>;
      expect(result.extra).toBe(42);
    });

    it('use-incoming should replace null with a nested object without throwing', () => {
      const existing = { ...makeConfig(), extra: null } as unknown as SquadConfig;
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: { ...makeConfig(), extra: { nested: 1 } } as unknown as Partial<SquadConfig>,
      };
      const conflicts = detectConflicts(existing, incoming);
      const result = resolveConflicts(existing, conflicts, 'use-incoming') as unknown as Record<string, unknown>;
      expect(result.extra).toEqual({ nested: 1 });
    });

    it('use-incoming should replace a null ancestor when applying a caller-supplied added descendant conflict', () => {
      const existing = { ...makeConfig(), extra: null } as unknown as SquadConfig;
      const conflicts: Conflict[] = [
        { path: 'extra.nested', existingValue: undefined, incomingValue: 1, type: 'added' },
      ];
      const result = resolveConflicts(existing, conflicts, 'use-incoming') as unknown as Record<string, unknown>;
      expect(result.extra).toEqual({ nested: 1 });
    });

    it('use-incoming should leave a null ancestor unchanged when applying a caller-supplied removed descendant conflict', () => {
      const existing = { ...makeConfig(), extra: null } as unknown as SquadConfig;
      const conflicts: Conflict[] = [
        { path: 'extra.nested', existingValue: 1, incomingValue: undefined, type: 'removed' },
      ];
      const result = resolveConflicts(existing, conflicts, 'use-incoming') as unknown as Record<string, unknown>;
      expect(result.extra).toBeNull();
    });

    it('use-incoming should match incoming shape for nested object merge', () => {
      const existing = { ...makeConfig(), a: { x: 1, y: 2 } } as unknown as SquadConfig;
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: { ...makeConfig(), a: { x: 1, z: 3 } } as unknown as Partial<SquadConfig>,
      };
      const conflicts = detectConflicts(existing, incoming);
      const result = resolveConflicts(existing, conflicts, 'use-incoming') as unknown as Record<string, unknown>;
      expect(result.a).toEqual({ x: 1, z: 3 });
    });

    it('use-incoming should not pollute Object.prototype via __proto__ path segments', () => {
      const existing = JSON.parse(
        JSON.stringify({ ...makeConfig(), plugins: { config: { __proto__: 42 } } }),
      ) as SquadConfig;
      // Ensure __proto__ is an own enumerable property on existing.plugins.config
      const existingPlugins = (existing as unknown as Record<string, Record<string, Record<string, unknown>>>).plugins!;
      existingPlugins.config = JSON.parse('{"__proto__":42}') as Record<string, unknown>;
      const incoming = {
        version: '0.6.0',
        config: JSON.parse('{"plugins":{"config":{"__proto__":{"polluted":true}}}}') as Partial<SquadConfig>,
      };
      try {
        const conflicts = detectConflicts(existing, incoming);
        resolveConflicts(existing, conflicts, 'use-incoming');
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      } finally {
        delete (Object.prototype as Record<string, unknown>).polluted;
      }
    });

    it.each(['use-incoming', 'merge'] as const)(
      '%s should ignore __proto__ segments and not pollute Object.prototype in crafted conflicts',
      (strategy) => {
        const conflicts: Conflict[] = [
          '__proto__',
          '__proto__.polluted',
          'team.__proto__.polluted',
          'constructor.prototype.polluted',
        ].map((path) => ({ path, existingValue: undefined, incomingValue: { polluted: true }, type: 'added' }));
        try {
          const result = resolveConflicts(makeConfig(), conflicts, strategy) as unknown as Record<string, unknown>;
          expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
          expect(Object.getPrototypeOf(result.team)).toBe(Object.prototype);
          expect(result.polluted).toBeUndefined();
          expect(({} as Record<string, unknown>).polluted).toBeUndefined();
        } finally {
          delete (Object.prototype as Record<string, unknown>).polluted;
        }
      },
    );

    it.each(['use-incoming', 'merge'] as const)(
      '%s should preserve and update ordinary constructor and prototype config keys safely',
      (strategy) => {
        const existing = {
          ...makeConfig(),
          plugins: { config: { widget: { prototype: 'old' } } },
        } as unknown as SquadConfig;
        const incoming: IncomingBundle = {
          version: '0.6.0',
          config: {
            ...makeConfig(),
            plugins: { config: { widget: { constructor: 'new' } } },
          } as unknown as Partial<SquadConfig>,
        };
        const conflicts = detectConflicts(existing, incoming);
        const result = resolveConflicts(existing, conflicts, strategy) as unknown as {
          plugins: { config: { widget: Record<string, unknown> } };
        };
        if (strategy === 'use-incoming') {
          expect(result.plugins.config.widget).toEqual({ constructor: 'new' });
        } else {
          expect(result.plugins.config.widget).toEqual({ prototype: 'old', constructor: 'new' });
        }
        expect(({} as Record<string, unknown>).constructor).toBe(Object);
        expect(Object.getPrototypeOf(result.plugins.config.widget)).toBe(Object.prototype);
      },
    );

    it('merge should preserve existing null and primitive ancestors when adding descendants', () => {
      const existing = { ...makeConfig(), feature: null, count: 42 } as unknown as SquadConfig;
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: {
          ...makeConfig(),
          feature: { enabled: true },
          count: { max: 10 },
        } as unknown as Partial<SquadConfig>,
      };
      const conflicts = detectConflicts(existing, incoming);
      const result = resolveConflicts(existing, conflicts, 'merge') as unknown as Record<string, unknown>;
      expect(result.feature).toBeNull();
      expect(result.count).toBe(42);
    });

    it('merge should preserve existing objects when incoming replaces them with arrays or primitives', () => {
      const existing = { ...makeConfig(), hooks: { scrubPii: true } } as unknown as SquadConfig;
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: { ...makeConfig(), hooks: [] } as unknown as Partial<SquadConfig>,
      };
      const conflicts = detectConflicts(existing, incoming);
      const result = resolveConflicts(existing, conflicts, 'merge') as unknown as { hooks: unknown };
      expect(result.hooks).toEqual({ scrubPii: true });
    });

    it('use-incoming should preserve empty objects when replacing primitives', () => {
      const existing = { ...makeConfig(), feature: 42 } as unknown as SquadConfig;
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: { ...makeConfig(), feature: { nested: {} } } as unknown as Partial<SquadConfig>,
      };
      const conflicts = detectConflicts(existing, incoming);
      const result = resolveConflicts(existing, conflicts, 'use-incoming') as unknown as { feature: unknown };
      expect(result.feature).toEqual({ nested: {} });
    });

    it('use-incoming should preserve array when updating indexed conflict path', () => {
      const existing = makeConfig();
      const conflicts: Conflict[] = [
        { path: 'agents.0.role', existingValue: 'developer', incomingValue: 'lead', type: 'modified' },
      ];
      const result = resolveConflicts(existing, conflicts, 'use-incoming');
      expect(Array.isArray(result.agents)).toBe(true);
      expect(result.agents[0]?.role).toBe('lead');
      expect(result.agents[0]?.name).toBe('verbal');
    });

    it('detectConflicts should not report empty object as removed when incoming adds descendants', () => {
      const existing = { ...makeConfig(), models: { default: 'claude-sonnet-4', tiers: {} } } as unknown as SquadConfig;
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: {
          ...makeConfig(),
          models: { default: 'claude-sonnet-4', tiers: { fast: ['h'] } },
        } as unknown as Partial<SquadConfig>,
      };
      const conflicts = detectConflicts(existing, incoming);
      expect(conflicts.find((c) => c.path === 'models.tiers' && c.type === 'removed')).toBeUndefined();
      expect(conflicts.find((c) => c.path === 'models.tiers.fast' && c.type === 'added')).toBeDefined();
    });

    it('use-incoming should truncate array when conflict sets agents.length to 0', () => {
      const existing = makeConfig();
      const conflicts: Conflict[] = [
        { path: 'agents.length', existingValue: 1, incomingValue: 0, type: 'modified' },
      ];
      const result = resolveConflicts(existing, conflicts, 'use-incoming');
      expect(Array.isArray(result.agents)).toBe(true);
      expect(result.agents).toHaveLength(0);
    });

    it('detectConflicts should report object-to-empty-object replacement as modified', () => {
      const existing = { ...makeConfig(), models: { default: 'claude-sonnet-4', tiers: { fast: ['h'] } } } as unknown as SquadConfig;
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: {
          ...makeConfig(),
          models: { default: 'claude-sonnet-4', tiers: {} },
        } as unknown as Partial<SquadConfig>,
      };
      const conflicts = detectConflicts(existing, incoming);
      const tiersConflict = conflicts.find((c) => c.path === 'models.tiers');
      expect(tiersConflict).toEqual({
        path: 'models.tiers',
        existingValue: { fast: ['h'] },
        incomingValue: {},
        type: 'modified',
      });
      expect(conflicts.some((c) => c.path === 'models.tiers.fast' && c.type === 'removed')).toBe(false);
      const resolved = resolveConflicts(existing, conflicts, 'use-incoming');
      expect(resolved.models.tiers).toEqual({});
    });

    it('use-incoming should prune empty object ancestors after deletion', () => {
      const existing = { ...makeConfig(), extra: { nested: { leaf: 1, other: 2 } } } as unknown as SquadConfig;
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: makeConfig(),
      };
      const conflicts = detectConflicts(existing, incoming);
      expect(conflicts).toEqual([
        { path: 'extra', existingValue: { nested: { leaf: 1, other: 2 } }, incomingValue: undefined, type: 'removed' },
      ]);
      const result = resolveConflicts(existing, conflicts, 'use-incoming') as unknown as Record<string, unknown>;
      expect('extra' in result).toBe(false);
      expect(detectConflicts(result as unknown as SquadConfig, incoming)).toEqual([]);

      const existingWithSibling = {
        ...makeConfig(),
        extra: { keep: 1, drop: { a: 1, b: 2 } },
      } as unknown as SquadConfig;
      const incomingWithSibling: IncomingBundle = {
        version: '0.6.0',
        config: { ...makeConfig(), extra: { keep: 1 } } as unknown as Partial<SquadConfig>,
      };
      const siblingConflicts = detectConflicts(existingWithSibling, incomingWithSibling);
      expect(siblingConflicts).toEqual([
        { path: 'extra.drop', existingValue: { a: 1, b: 2 }, incomingValue: undefined, type: 'removed' },
      ]);
      const resolvedSibling = resolveConflicts(existingWithSibling, siblingConflicts, 'use-incoming') as unknown as {
        extra: Record<string, unknown>;
      };
      expect(resolvedSibling.extra).toEqual({ keep: 1 });
    });

    it('use-incoming should not prune empty containers when removed leaf does not exist', () => {
      const existing = { ...makeConfig(), models: { default: 'claude-sonnet-4', tiers: {} } } as unknown as SquadConfig;
      const conflicts: Conflict[] = [
        { path: 'models.tiers.fast', existingValue: ['h'], incomingValue: undefined, type: 'removed' },
      ];
      const result = resolveConflicts(existing, conflicts, 'use-incoming');
      expect(result.models.tiers).toEqual({});
    });

    it('use-incoming should not prune empty objects through array elements', () => {
      const existing = {
        ...makeConfig(),
        plugins: { config: { items: [{ enabled: true }] } },
      } as unknown as SquadConfig;
      const conflicts: Conflict[] = [
        { path: 'plugins.config.items.0.enabled', existingValue: true, incomingValue: undefined, type: 'removed' },
      ];
      const result = resolveConflicts(existing, conflicts, 'use-incoming') as unknown as {
        plugins: { config: { items: unknown[] } };
      };
      expect(result.plugins.config.items).toEqual([{}]);
      expect(JSON.stringify(result.plugins.config.items)).toBe('[{}]');
    });

    it('use-incoming should preserve unrequested parent when removing only a leaf conflict', () => {
      const existing = { ...makeConfig(), models: { default: 'claude-sonnet-4', tiers: { fast: ['h'] } } } as unknown as SquadConfig;
      const conflicts: Conflict[] = [
        { path: 'models.tiers.fast', existingValue: ['h'], incomingValue: undefined, type: 'removed' },
      ];
      const result = resolveConflicts(existing, conflicts, 'use-incoming');
      expect(result.models.tiers).toEqual({});
    });

    it('use-incoming should preserve required containers when partial incoming bundle omits models', () => {
      const existing = makeConfig();
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: { version: '1.0.0' },
      };
      const conflicts = detectConflicts(existing, incoming);
      expect(conflicts.some((c) => c.path === 'models' && c.type === 'removed')).toBe(false);
      expect(conflicts.some((c) => c.path === 'agents' && c.type === 'removed')).toBe(false);
      expect(conflicts.some((c) => c.path === 'routing.rules' && c.type === 'removed')).toBe(false);
      const result = resolveConflicts(existing, conflicts, 'use-incoming');
      expect(result.models).toBeDefined();
      expect(result.models.tiers).toEqual({});
      expect(Array.isArray(result.agents)).toBe(true);
      expect(Array.isArray(result.routing.rules)).toBe(true);

      const existingWithEmptyTiers = {
        ...makeConfig(),
        models: { default: 'claude-sonnet-4', tiers: {} },
      } as unknown as SquadConfig;
      const emptyTierConflicts = detectConflicts(existingWithEmptyTiers, incoming);
      expect(emptyTierConflicts.some((c) => c.path === 'models.tiers' && c.type === 'removed')).toBe(false);
      const resolvedEmptyTiers = resolveConflicts(existingWithEmptyTiers, emptyTierConflicts, 'use-incoming');
      expect(resolvedEmptyTiers.models.tiers).toEqual({});
    });

    it('merge should add new empty object even when a literal dotted sibling exists', () => {
      const existing = {
        ...makeConfig(),
        plugins: { config: { 'theme.dark': true } },
      } as unknown as SquadConfig;
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: {
          ...makeConfig(),
          plugins: { config: { 'theme.dark': true, theme: {} } },
        } as unknown as Partial<SquadConfig>,
      };
      const conflicts = detectConflicts(existing, incoming);
      expect(conflicts).toEqual([
        { path: 'plugins.config.theme', existingValue: undefined, incomingValue: {}, type: 'added' },
      ]);
      const result = resolveConflicts(existing, conflicts, 'merge') as unknown as {
        plugins: { config: Record<string, unknown> };
      };
      expect(result.plugins.config).toEqual({ 'theme.dark': true, theme: {} });
    });

    it('use-incoming should preserve required child containers when incoming has empty models or routing', () => {
      const existing = makeConfig();
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: { version: '1.0.0', models: {}, routing: {} } as unknown as Partial<SquadConfig>,
      };
      const conflicts = detectConflicts(existing, incoming);
      const result = resolveConflicts(existing, conflicts, 'use-incoming');
      expect(result.models.tiers).toEqual({});
      expect(Array.isArray(result.routing.rules)).toBe(true);
    });

    it('use-incoming should remove empty container even when a literal dotted sibling exists', () => {
      const existing = {
        ...makeConfig(),
        plugins: { config: { theme: {}, 'theme.dark': true } },
      } as unknown as SquadConfig;
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: {
          ...makeConfig(),
          plugins: { config: { 'theme.dark': true } },
        } as unknown as Partial<SquadConfig>,
      };
      const conflicts = detectConflicts(existing, incoming);
      expect(conflicts).toEqual([
        { path: 'plugins.config.theme', existingValue: {}, incomingValue: undefined, type: 'removed' },
      ]);
      const result = resolveConflicts(existing, conflicts, 'use-incoming') as unknown as {
        plugins: { config: Record<string, unknown> };
      };
      expect(result.plugins.config).toEqual({ 'theme.dark': true });
    });

    it('merge should preserve existing arrays when incoming adds indexed descendants', () => {
      const existing = {
        ...makeConfig(),
        plugins: { config: { items: ['old'] } },
      } as unknown as SquadConfig;
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: {
          ...makeConfig(),
          plugins: { config: { items: { '1': 'new' } } },
        } as unknown as Partial<SquadConfig>,
      };
      const conflicts = detectConflicts(existing, incoming);
      const result = resolveConflicts(existing, conflicts, 'merge') as unknown as {
        plugins: { config: { items: unknown[] } };
      };
      expect(result.plugins.config.items).toEqual(['old']);
    });

    it('detectConflicts should snapshot container values so generateConflictReport does not re-invoke getters', () => {
      let reads = 0;
      const container: Record<string, unknown> = {};
      Object.defineProperty(container, 'once', {
        enumerable: true,
        get() {
          reads += 1;
          if (reads > 1) throw new Error('getter read more than once');
          return 'captured';
        },
      });
      const existing = {
        ...makeConfig(),
        extra: container,
      } as unknown as SquadConfig;
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: makeConfig(),
      };
      const conflicts = detectConflicts(existing, incoming);
      expect(conflicts).toEqual([
        { path: 'extra', existingValue: { once: 'captured' }, incomingValue: undefined, type: 'removed' },
      ]);
      const report = generateConflictReport(conflicts);
      expect(report).toContain('captured');
      expect(reads).toBe(1);
    });

    it('use-incoming should refuse ambiguous literal dotted key and leave existing value unchanged', () => {
      const existing = {
        ...makeConfig(),
        plugins: { config: { a: 'old' } },
      } as unknown as SquadConfig;
      const incoming: IncomingBundle = {
        version: '0.6.0',
        config: {
          ...makeConfig(),
          plugins: { config: { a: 'old', 'a.b': 'new' } },
        } as unknown as Partial<SquadConfig>,
      };
      const conflicts = detectConflicts(existing, incoming);
      expect(conflicts).toEqual([]);
      const result = resolveConflicts(existing, conflicts, 'use-incoming') as unknown as {
        plugins: { config: Record<string, unknown> };
      };
      expect(result.plugins.config).toEqual({ a: 'old' });
    });

    it('use-incoming should refuse caller-supplied ambiguous dotted conflict when literal dotted key exists', () => {
      const existing = {
        ...makeConfig(),
        plugins: { config: { a: 'old', 'a.b': 'old2' } },
      } as unknown as SquadConfig;
      const conflicts: Conflict[] = [
        { path: 'plugins.config.a.b', existingValue: 'old2', incomingValue: 'new2', type: 'modified' },
      ];
      const result = resolveConflicts(existing, conflicts, 'use-incoming') as unknown as {
        plugins: { config: Record<string, unknown> };
      };
      expect(result.plugins.config).toEqual({ a: 'old', 'a.b': 'old2' });
    });
  });

  describe('generateConflictReport', () => {
    it('should report no conflicts', () => {
      const report = generateConflictReport([]);
      expect(report).toContain('No conflicts detected');
    });

    it('should generate markdown table for conflicts', () => {
      const conflicts: Conflict[] = [
        { path: 'version', existingValue: '0.6.0', incomingValue: '1.0.0', type: 'modified' },
        { path: 'team.description', existingValue: undefined, incomingValue: 'New desc', type: 'added' },
      ];
      const report = generateConflictReport(conflicts);
      expect(report).toContain('# Conflict Report');
      expect(report).toContain('**2** conflict(s)');
      expect(report).toContain('`version`');
      expect(report).toContain('modified');
      expect(report).toContain('added');
    });

    it('should show _(none)_ for undefined values', () => {
      const conflicts: Conflict[] = [
        { path: 'hooks.scrubPii', existingValue: undefined, incomingValue: true, type: 'added' },
      ];
      const report = generateConflictReport(conflicts);
      expect(report).toContain('_(none)_');
    });

    it('should include table headers', () => {
      const conflicts: Conflict[] = [
        { path: 'version', existingValue: '0.6.0', incomingValue: '1.0.0', type: 'modified' },
      ];
      const report = generateConflictReport(conflicts);
      expect(report).toContain('Path');
      expect(report).toContain('Type');
      expect(report).toContain('Existing');
      expect(report).toContain('Incoming');
    });
  });
});
