import { describe, it, expect } from 'vitest';
import {
  validateConfigDetailed,
  DEFAULT_CONFIG as RUNTIME_DEFAULT_CONFIG,
} from '@bradygaster/squad-sdk/runtime';
import {
  SquadConfig,
  AgentConfig,
  defineConfig,
  validateConfig,
  DEFAULT_CONFIG,
  AgentSource,
  AgentManifest,
  AgentDefinition,
  LocalAgentSource,
  GitHubAgentSource,
  MarketplaceAgentSource,
  AgentRegistry,
} from '@bradygaster/squad-sdk/config';

describe('Configuration Schema', () => {
  describe('DEFAULT_CONFIG', () => {
    it('should have required fields', () => {
      expect(DEFAULT_CONFIG.version).toBe('0.6.0');
      expect(DEFAULT_CONFIG.team.name).toBe('Default Squad');
      expect(DEFAULT_CONFIG.routing.fallbackBehavior).toBe('coordinator');
      expect(DEFAULT_CONFIG.models.default).toBe('gpt-5.6-terra');
      expect(DEFAULT_CONFIG.agents).toEqual([]);
    });

    it('should have tier definitions', () => {
      expect(DEFAULT_CONFIG.models.tiers.premium).toContain('claude-opus-5');
      expect(DEFAULT_CONFIG.models.tiers.premium).toContain('claude-opus-4.8');
      expect(DEFAULT_CONFIG.models.tiers.standard).toContain('claude-sonnet-5.5');
      expect(DEFAULT_CONFIG.models.tiers.fast).toContain('gpt-5.6-luna');
    });
  });

  describe('defineConfig', () => {
    it('should merge with defaults', () => {
      const config = defineConfig({
        team: { name: 'Test Squad' },
      });

      expect(config.version).toBe('0.6.0');
      expect(config.team.name).toBe('Test Squad');
      expect(config.routing.fallbackBehavior).toBe('coordinator');
    });

    it('should merge nested objects', () => {
      const config = defineConfig({
        team: {
          name: 'My Squad',
          description: 'A test squad',
        },
        models: {
          default: 'gpt-5.1-codex',
          defaultTier: 'fast',
          tiers: DEFAULT_CONFIG.models.tiers,
        },
      });

      expect(config.team.name).toBe('My Squad');
      expect(config.team.description).toBe('A test squad');
      expect(config.models.default).toBe('gpt-5.1-codex');
    });

    it('should preserve custom agents', () => {
      const agents: AgentConfig[] = [
        { name: 'test-agent', role: 'tester', status: 'active' },
      ];

      const config = defineConfig({ agents });

      expect(config.agents).toEqual(agents);
      expect(config.agents.length).toBe(1);
    });

    it('should preserve routing rules', () => {
      const config = defineConfig({
        routing: {
          rules: [
            { pattern: 'test.*', agents: ['test-agent'], tier: 'direct' },
          ],
          defaultAgent: 'coordinator',
          fallbackBehavior: 'default-agent',
        },
      });

      expect(config.routing.rules.length).toBe(1);
      expect(config.routing.rules[0].pattern).toBe('test.*');
      expect(config.routing.fallbackBehavior).toBe('default-agent');
    });
  });

  describe('validateConfig', () => {
    it('should validate valid config', () => {
      const valid = validateConfig(DEFAULT_CONFIG);
      expect(valid).toBe(true);
    });

    it('should reject null or non-object', () => {
      expect(validateConfig(null)).toBe(false);
      expect(validateConfig(undefined)).toBe(false);
      expect(validateConfig('string')).toBe(false);
      expect(validateConfig(123)).toBe(false);
    });

    it('should reject missing version', () => {
      const invalid = { ...DEFAULT_CONFIG, version: undefined };
      expect(validateConfig(invalid)).toBe(false);
    });

    it('should reject missing team name', () => {
      const invalid = { ...DEFAULT_CONFIG, team: {} };
      expect(validateConfig(invalid)).toBe(false);
    });

    it('should reject invalid routing', () => {
      const invalid = { ...DEFAULT_CONFIG, routing: { rules: 'not-array' } };
      expect(validateConfig(invalid)).toBe(false);
    });

    it('should reject missing models default', () => {
      const invalid = { ...DEFAULT_CONFIG, models: { tiers: {} } };
      expect(validateConfig(invalid)).toBe(false);
    });

    it('should reject non-array agents', () => {
      const invalid = { ...DEFAULT_CONFIG, agents: 'not-array' };
      expect(validateConfig(invalid)).toBe(false);
    });
  });

  describe('validateConfig nested fields (#2611)', () => {
    const full = {
      version: '1',
      team: { name: 't', description: 'd', projectContext: 'p', issueSource: { repo: 'o/r', filters: ['bug'] } },
      routing: {
        rules: [{ pattern: 'x', agents: ['a'], tier: 'full', priority: 1 }],
        defaultAgent: 'a',
        fallbackBehavior: 'ask',
      },
      models: {
        default: 'm',
        defaultTier: 'fast',
        defaultReasoningEffort: 'high',
        defaultContextTier: 'default',
        tiers: { fast: ['m'] },
        agentOverrides: { a: 'm' },
        agentReasoningEffortOverrides: { a: 'high' },
        agentContextTierOverrides: { a: 'default' },
        taskTypeMapping: { docs: 'fast' },
        costPolicy: { maxCategory: 'versatile' },
      },
      agents: [
        { name: 'a', role: 'r', displayName: 'A', charter: 'c', model: 'm', reasoningEffort: 'high', contextTier: 'default', tools: ['t'], status: 'active' },
      ],
      hooks: { allowedWritePaths: ['src/**'], blockedCommands: ['rm'], maxAskUserPerSession: 3, scrubPii: true, reviewerLockout: true },
      ceremonies: [{ name: 'retro', schedule: 'weekly', participants: ['a'], agenda: 'x', enabled: true }],
      plugins: { enabled: ['p'], config: { p: 1 } },
    };

    /** Copy of `full` with the value at a dotted path replaced (undefined reads as missing). */
    const withValue = (dotted: string, value: unknown): unknown => {
      const copy = structuredClone(full);
      const keys = dotted.split('.');
      const last = keys.pop()!;
      let node = copy as unknown as Record<string, unknown>;
      for (const key of keys) node = node[key] as Record<string, unknown>;
      node[last] = value;
      return copy;
    };

    it('accepts every supported field, and optional fields left undefined', () => {
      expect(validateConfig(full)).toBe(true);
      expect(validateConfig({ ...full, hooks: undefined, ceremonies: undefined, plugins: undefined })).toBe(true);
      expect(validateConfig(withValue('agents.0.status', undefined))).toBe(true);
      expect(validateConfig(withValue('models.costPolicy', {}))).toBe(true);
    });

    it('rejects the example from the issue', () => {
      expect(
        validateConfig({ version: '1', team: { name: 't' }, routing: { rules: [null] }, agents: [null], models: { default: 'model' } }),
      ).toBe(false);
    });

    it.each<[string, unknown]>([
      // Missing required fields
      ['routing.rules.0.pattern', undefined],
      ['routing.rules.0.agents', undefined],
      ['models.defaultTier', undefined],
      ['models.tiers', undefined],
      ['agents.0.name', undefined],
      ['agents.0.role', undefined],
      ['team.issueSource.repo', undefined],
      ['ceremonies.0.name', undefined],
      ['plugins.enabled', undefined],
      // Invalid nested entries
      ['routing.rules.0', null],
      ['routing.rules.0.agents', [1]],
      ['agents.0', null],
      ['agents', new Array(1)], // an empty slot, which `every` alone skips
      ['agents.0.tools', [null]],
      ['models.tiers', []],
      ['models.tiers.fast', 'm'],
      ['models.tiers.fast', [1]],
      ['models.agentOverrides.a', 1],
      ['ceremonies.0', null],
      ['ceremonies.0.participants', [1]],
      ['plugins.enabled', [1]],
      ['team.issueSource.filters', [1]],
      // Invalid enum values
      ['routing.rules.0.tier', 'huge'],
      ['routing.fallbackBehavior', 'panic'],
      ['models.defaultTier', 'huge'],
      ['models.costPolicy.maxCategory', 'huge'],
      ['agents.0.status', 'asleep'],
      // Wrong optional-field types
      ['team.description', 1],
      ['team.projectContext', 1],
      ['team.issueSource', 'o/r'],
      ['routing.defaultAgent', 1],
      ['routing.rules.0.priority', '1'],
      ['models.defaultReasoningEffort', 1],
      ['models.defaultContextTier', 1],
      ['models.agentReasoningEffortOverrides', 'x'],
      ['models.agentContextTierOverrides', null],
      ['models.taskTypeMapping', []],
      ['models.costPolicy', 'x'],
      ['agents.0.displayName', 1],
      ['agents.0.charter', 1],
      ['agents.0.model', 1],
      ['agents.0.reasoningEffort', 1],
      ['agents.0.contextTier', 1],
      ['hooks', null],
      ['hooks.allowedWritePaths', 'src'],
      ['hooks.blockedCommands', [1]],
      ['hooks.maxAskUserPerSession', '3'],
      ['hooks.scrubPii', 'yes'],
      ['hooks.reviewerLockout', 1],
      ['ceremonies', {}],
      ['ceremonies.0.schedule', 1],
      ['ceremonies.0.agenda', 1],
      ['ceremonies.0.enabled', 'yes'],
      ['plugins.config', 'x'],
    ])('rejects %s = %j', (dotted, value) => {
      expect(validateConfig(withValue(dotted, value))).toBe(false);
    });
  });

  describe('Type constraints', () => {
    it('should enforce agent status enum', () => {
      const agent: AgentConfig = {
        name: 'test',
        role: 'tester',
        status: 'active',
      };

      expect(['active', 'inactive', 'retired']).toContain(agent.status);
    });

    it('should enforce routing tier enum', () => {
      const config = defineConfig({
        routing: {
          rules: [
            { pattern: '.*', agents: ['any'], tier: 'lightweight' },
          ],
        },
      });

      const tier = config.routing.rules[0].tier;
      expect(['direct', 'lightweight', 'standard', 'full']).toContain(tier);
    });

    it('should enforce fallback behavior enum', () => {
      const behavior = DEFAULT_CONFIG.routing.fallbackBehavior;
      expect(['ask', 'default-agent', 'coordinator']).toContain(behavior);
    });
  });

  describe('cost policy validation (AC12)', () => {
    it('rejects an invalid models.costPolicy.maxCategory', () => {
      const cfg = {
        ...RUNTIME_DEFAULT_CONFIG,
        models: {
          ...RUNTIME_DEFAULT_CONFIG.models,
          costPolicy: { maxCategory: 'ultra-mega' as unknown as 'lightweight' },
        },
      };
      const result = validateConfigDetailed(cfg);
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => /maxCategory/i.test(e))).toBe(true);
    });

    it('accepts a valid models.costPolicy.maxCategory', () => {
      const cfg = {
        ...RUNTIME_DEFAULT_CONFIG,
        models: {
          ...RUNTIME_DEFAULT_CONFIG.models,
          costPolicy: { maxCategory: 'versatile' as const },
        },
      };
      const result = validateConfigDetailed(cfg);
      expect(result.errors.some((e) => /maxCategory/i.test(e))).toBe(false);
    });

    it('treats an absent costPolicy as valid (no-op)', () => {
      const result = validateConfigDetailed(RUNTIME_DEFAULT_CONFIG);
      expect(result.errors.some((e) => /maxCategory/i.test(e))).toBe(false);
    });
  });
});

describe('Agent Source Registry', () => {
  describe('AgentSource interface', () => {
    it('should have required properties and methods', () => {
      const source: AgentSource = new LocalAgentSource('/test');

      expect(source.name).toBeDefined();
      expect(source.type).toBeDefined();
      expect(typeof source.listAgents).toBe('function');
      expect(typeof source.getAgent).toBe('function');
      expect(typeof source.getCharter).toBe('function');
    });
  });

  describe('LocalAgentSource', () => {
    it('should initialize with correct type', () => {
      const source = new LocalAgentSource('/test/path');

      expect(source.name).toBe('local');
      expect(source.type).toBe('local');
    });

    it('should return empty array for listAgents', async () => {
      const source = new LocalAgentSource('/test');
      const agents = await source.listAgents();

      expect(Array.isArray(agents)).toBe(true);
      expect(agents.length).toBe(0);
    });

    it('should return null for getAgent', async () => {
      const source = new LocalAgentSource('/test');
      const agent = await source.getAgent('test');

      expect(agent).toBeNull();
    });

    it('should return null for getCharter', async () => {
      const source = new LocalAgentSource('/test');
      const charter = await source.getCharter('test');

      expect(charter).toBeNull();
    });
  });

  describe('GitHubAgentSource', () => {
    it('should initialize with correct type', () => {
      const source = new GitHubAgentSource('owner/repo');

      expect(source.name).toBe('github');
      expect(source.type).toBe('github');
    });

    it('should accept optional ref parameter', () => {
      const source = new GitHubAgentSource('owner/repo', 'main');
      expect(source).toBeDefined();
    });
  });

  describe('MarketplaceAgentSource', () => {
    it('should initialize with correct type', () => {
      const source = new MarketplaceAgentSource('https://api.example.com');

      expect(source.name).toBe('marketplace');
      expect(source.type).toBe('marketplace');
    });
  });

  describe('AgentRegistry', () => {
    it('should register and retrieve sources', () => {
      const registry = new AgentRegistry();
      const source = new LocalAgentSource('/test');

      registry.register(source);

      expect(registry.getSource('local')).toBe(source);
    });

    it('should unregister sources', () => {
      const registry = new AgentRegistry();
      const source = new LocalAgentSource('/test');

      registry.register(source);
      const removed = registry.unregister('local');

      expect(removed).toBe(true);
      expect(registry.getSource('local')).toBeUndefined();
    });

    it('should return false when unregistering non-existent source', () => {
      const registry = new AgentRegistry();
      const removed = registry.unregister('non-existent');

      expect(removed).toBe(false);
    });

    it('should list agents from all sources', async () => {
      const registry = new AgentRegistry();
      const source1 = new LocalAgentSource('/test1');
      const source2 = new GitHubAgentSource('owner/repo');

      registry.register(source1);
      registry.register(source2);

      const agents = await registry.listAllAgents();

      expect(Array.isArray(agents)).toBe(true);
    });

    it('should find agent from first matching source', async () => {
      const registry = new AgentRegistry();
      const source = new LocalAgentSource('/test');

      registry.register(source);

      const agent = await registry.findAgent('test-agent');

      expect(agent).toBeNull();
    });

    it('should get charter from first matching source', async () => {
      const registry = new AgentRegistry();
      const source = new LocalAgentSource('/test');

      registry.register(source);

      const charter = await registry.getCharter('test-agent');

      expect(charter).toBeNull();
    });

    it('should handle multiple sources in registry', () => {
      const registry = new AgentRegistry();

      registry.register(new LocalAgentSource('/test'));
      registry.register(new GitHubAgentSource('owner/repo'));
      registry.register(new MarketplaceAgentSource('https://api.example.com'));

      expect(registry.getSource('local')).toBeDefined();
      expect(registry.getSource('github')).toBeDefined();
      expect(registry.getSource('marketplace')).toBeDefined();
    });
  });

  describe('AgentManifest and AgentDefinition types', () => {
    it('should define minimal manifest', () => {
      const manifest: AgentManifest = {
        name: 'test-agent',
        role: 'tester',
        source: 'local',
      };

      expect(manifest.name).toBe('test-agent');
      expect(manifest.role).toBe('tester');
      expect(manifest.source).toBe('local');
    });

    it('should define full manifest with optional fields', () => {
      const manifest: AgentManifest = {
        name: 'test-agent',
        role: 'tester',
        version: '1.0.0',
        source: 'github',
      };

      expect(manifest.version).toBe('1.0.0');
    });

    it('should define agent definition with charter', () => {
      const definition: AgentDefinition = {
        name: 'test-agent',
        role: 'tester',
        source: 'local',
        charter: 'Test agent charter',
        model: 'claude-sonnet-4',
        tools: ['bash', 'grep'],
        skills: ['testing', 'debugging'],
      };

      expect(definition.charter).toBe('Test agent charter');
      expect(definition.tools).toEqual(['bash', 'grep']);
      expect(definition.skills).toEqual(['testing', 'debugging']);
    });
  });
});
