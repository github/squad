/**
 * Squad Configuration Schema
 * Typed configuration interface for Squad teams
 */

import { CATEGORY_ORDER, type CostPolicyConfig } from './models.js';

export interface SquadConfig {
  version: string;
  team: TeamConfig;
  routing: RoutingConfig;
  models: ModelConfig;
  agents: AgentConfig[];
  hooks?: HooksConfig;
  ceremonies?: CeremonyConfig[];
  plugins?: PluginConfig;
}

export interface TeamConfig {
  name: string;
  description?: string;
  projectContext?: string;
  issueSource?: {
    repo: string;
    filters?: string[];
  };
}

export interface AgentConfig {
  name: string;
  role: string;
  displayName?: string;
  charter?: string;
  model?: string;
  reasoningEffort?: string;
  contextTier?: string;
  tools?: string[];
  status?: 'active' | 'inactive' | 'retired';
}

export interface RoutingConfig {
  rules: RoutingRule[];
  defaultAgent?: string;
  fallbackBehavior?: 'ask' | 'default-agent' | 'coordinator';
}

export interface RoutingRule {
  pattern: string;
  agents: string[];
  tier?: 'direct' | 'lightweight' | 'standard' | 'full';
  priority?: number;
}

export interface ModelConfig {
  default: string;
  defaultTier: 'premium' | 'standard' | 'fast';
  defaultReasoningEffort?: string;
  defaultContextTier?: string;
  tiers: Record<string, string[]>;
  agentOverrides?: Record<string, string>;
  agentReasoningEffortOverrides?: Record<string, string>;
  agentContextTierOverrides?: Record<string, string>;
  taskTypeMapping?: Record<string, string>;
  /** Cost-ceiling policy (cost axis, separate from tier). Issue #1080/#1183. */
  costPolicy?: CostPolicyConfig;
}

export interface HooksConfig {
  allowedWritePaths?: string[];
  blockedCommands?: string[];
  maxAskUserPerSession?: number;
  scrubPii?: boolean;
  reviewerLockout?: boolean;
}

export interface CeremonyConfig {
  name: string;
  schedule?: string;
  participants?: string[];
  agenda?: string;
  enabled?: boolean;
}

export interface PluginConfig {
  enabled: string[];
  config?: Record<string, unknown>;
}

export const DEFAULT_CONFIG: SquadConfig = {
  version: '0.6.0',
  team: {
    name: 'Default Squad',
    description: 'A Squad team',
  },
  routing: {
    rules: [],
    fallbackBehavior: 'coordinator',
  },
  models: {
    default: 'gpt-5.6-terra',
    defaultTier: 'standard',
    tiers: {
      premium: ['claude-opus-5.5', 'gpt-6.1-sol', 'claude-opus-5', 'gpt-6-sol', 'claude-opus-4.8', 'gpt-5.6-sol'],
      standard: ['claude-sonnet-5.5', 'gpt-5.6-terra', 'claude-sonnet-5', 'gpt-5.5', 'gpt-5.4', 'gpt-5.3-codex'],
      fast: ['claude-haiku-5.5', 'gpt-6-luna', 'gpt-5.6-luna', 'gemini-3.8-flash', 'claude-haiku-4.5', 'gpt-5.4-mini', 'gpt-5-mini'],
    },
  },
  agents: [],
};

export function defineConfig(config: Partial<SquadConfig>): SquadConfig {
  return {
    ...DEFAULT_CONFIG,
    ...config,
    team: {
      ...DEFAULT_CONFIG.team,
      ...config.team,
    },
    routing: {
      ...DEFAULT_CONFIG.routing,
      ...config.routing,
      rules: config.routing?.rules ?? DEFAULT_CONFIG.routing.rules,
    },
    models: {
      ...DEFAULT_CONFIG.models,
      ...config.models,
      tiers: config.models?.tiers ?? DEFAULT_CONFIG.models.tiers,
    },
    agents: config.agents ?? DEFAULT_CONFIG.agents,
  };
}

type Check = (value: unknown) => boolean;

const isString: Check = (v) => typeof v === 'string';
const isNumber: Check = (v) => typeof v === 'number';
const isBoolean: Check = (v) => typeof v === 'boolean';
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const oneOf = (...values: string[]): Check => (v) => typeof v === 'string' && values.includes(v);
/** `Array.from` turns empty slots into undefined, which `every` would otherwise skip. */
const arrayOf = (item: Check): Check => (v) => Array.isArray(v) && Array.from(v).every(item);
const recordOf = (item: Check): Check => (v) => isObject(v) && Object.values(v).every(item);
const optional = (check: Check): Check => (v) => v === undefined || check(v);

/** Object check with one entry per field of T, so a field added to T without a check fails to compile. */
const shape = <T>(fields: { [K in keyof Required<T>]: Check }): Check => {
  const checks = Object.entries<Check>(fields);
  return (v) => isObject(v) && checks.every(([key, check]) => check(v[key]));
};

const isSquadConfig = shape<SquadConfig>({
  version: isString,
  team: shape<TeamConfig>({
    name: isString,
    description: optional(isString),
    projectContext: optional(isString),
    issueSource: optional(
      shape<NonNullable<TeamConfig['issueSource']>>({ repo: isString, filters: optional(arrayOf(isString)) }),
    ),
  }),
  routing: shape<RoutingConfig>({
    rules: arrayOf(
      shape<RoutingRule>({
        pattern: isString,
        agents: arrayOf(isString),
        tier: optional(oneOf('direct', 'lightweight', 'standard', 'full')),
        priority: optional(isNumber),
      }),
    ),
    defaultAgent: optional(isString),
    fallbackBehavior: optional(oneOf('ask', 'default-agent', 'coordinator')),
  }),
  models: shape<ModelConfig>({
    default: isString,
    defaultTier: oneOf('premium', 'standard', 'fast'),
    defaultReasoningEffort: optional(isString),
    defaultContextTier: optional(isString),
    tiers: recordOf(arrayOf(isString)),
    agentOverrides: optional(recordOf(isString)),
    agentReasoningEffortOverrides: optional(recordOf(isString)),
    agentContextTierOverrides: optional(recordOf(isString)),
    taskTypeMapping: optional(recordOf(isString)),
    costPolicy: optional(shape<CostPolicyConfig>({ maxCategory: optional(oneOf(...Object.keys(CATEGORY_ORDER))) })),
  }),
  agents: arrayOf(
    shape<AgentConfig>({
      name: isString,
      role: isString,
      displayName: optional(isString),
      charter: optional(isString),
      model: optional(isString),
      reasoningEffort: optional(isString),
      contextTier: optional(isString),
      tools: optional(arrayOf(isString)),
      status: optional(oneOf('active', 'inactive', 'retired')),
    }),
  ),
  hooks: optional(
    shape<HooksConfig>({
      allowedWritePaths: optional(arrayOf(isString)),
      blockedCommands: optional(arrayOf(isString)),
      maxAskUserPerSession: optional(isNumber),
      scrubPii: optional(isBoolean),
      reviewerLockout: optional(isBoolean),
    }),
  ),
  ceremonies: optional(
    arrayOf(
      shape<CeremonyConfig>({
        name: isString,
        schedule: optional(isString),
        participants: optional(arrayOf(isString)),
        agenda: optional(isString),
        enabled: optional(isBoolean),
      }),
    ),
  ),
  plugins: optional(shape<PluginConfig>({ enabled: arrayOf(isString), config: optional(isObject) })),
});

/**
 * Type guard for {@link SquadConfig}. Checks every declared field, including nested entries and
 * enum values. Unknown extra fields are allowed, and the input is never changed.
 */
export function validateConfig(config: unknown): config is SquadConfig {
  return isSquadConfig(config);
}
