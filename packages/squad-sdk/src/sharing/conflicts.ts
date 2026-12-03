/**
 * Conflict Resolution on Import (M5-9, Issue #133)
 */

import type { SquadConfig } from '../config/schema.js';

// --- Types ---

/** Incoming config bundle for conflict detection. */
export interface IncomingBundle {
  version: string;
  config: Partial<SquadConfig>;
  agents?: Array<{ name: string; charter: string }>;
  skills?: Array<{ id: string; content: string }>;
}

export type ConflictType = 'added' | 'modified' | 'removed';

export interface Conflict {
  path: string;
  existingValue: unknown;
  incomingValue: unknown;
  type: ConflictType;
}

export type ConflictStrategy = 'keep-existing' | 'use-incoming' | 'merge' | 'manual';

// --- Detection ---

/** Flatten an object into dotted key paths, optionally recording snapshots of non-empty container objects and literal dotted paths. */
function flattenObject(
  obj: Record<string, unknown>,
  prefix = '',
  containers?: Map<string, Record<string, unknown>>,
  dottedPaths?: Set<string>,
  hasDottedAncestor = false,
): { flat: Map<string, unknown>; snapshot: Record<string, unknown> } {
  const flat = new Map<string, unknown>();
  const snapshot: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    const isDotted = hasDottedAncestor || key.includes('.');
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      if (!hasOwnKeys(value as Record<string, unknown>)) {
        const emptySnapshot = {};
        if (isDotted) dottedPaths?.add(fullKey);
        flat.set(fullKey, emptySnapshot);
        Object.defineProperty(snapshot, key, {
          value: emptySnapshot,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } else {
        const child = flattenObject(value as Record<string, unknown>, fullKey, containers, dottedPaths, isDotted);
        if (!isDotted) containers?.set(fullKey, child.snapshot);
        Object.defineProperty(snapshot, key, {
          value: child.snapshot,
          writable: true,
          enumerable: true,
          configurable: true,
        });
        for (const [k, v] of child.flat) {
          flat.set(k, v);
        }
      }
    } else {
      if (isDotted) dottedPaths?.add(fullKey);
      flat.set(fullKey, value);
      Object.defineProperty(snapshot, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return { flat, snapshot };
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function hasOwnKeys(obj: Record<string, unknown>): boolean {
  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) return true;
  }
  return false;
}

function isPlainEmptyObject(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !hasOwnKeys(value as Record<string, unknown>)
  );
}

/** Detect conflicts between an existing config and an incoming bundle. */
export function detectConflicts(
  existing: SquadConfig,
  incoming: IncomingBundle,
): Conflict[] {
  const conflicts: Conflict[] = [];
  const existingContainers = new Map<string, Record<string, unknown>>();
  const incomingContainers = new Map<string, Record<string, unknown>>();
  const existingDottedPaths = new Set<string>();
  const incomingDottedPaths = new Set<string>();
  const { flat: existingFlat } = flattenObject(
    existing as unknown as Record<string, unknown>,
    '',
    existingContainers,
    existingDottedPaths,
  );
  const { flat: incomingFlat } = flattenObject(
    incoming.config as Record<string, unknown>,
    '',
    incomingContainers,
    incomingDottedPaths,
  );

  // Check incoming keys against existing
  const emptyObjectReplacements = new Set<string>();
  for (const [path, incomingValue] of incomingFlat) {
    if (existingDottedPaths.has(path) || incomingDottedPaths.has(path)) continue;
    const existingValue = existingFlat.get(path);
    if (existingValue === undefined) {
      if (isPlainEmptyObject(incomingValue) && existingContainers.has(path)) {
        // Preserve required child containers through the removal pass below.
        if (path === 'models' || path === 'routing') continue;
        emptyObjectReplacements.add(path);
        conflicts.push({
          path,
          existingValue: existingContainers.get(path),
          incomingValue,
          type: 'modified',
        });
      } else {
        conflicts.push({ path, existingValue: undefined, incomingValue, type: 'added' });
      }
    } else if (!valuesEqual(existingValue, incomingValue)) {
      conflicts.push({ path, existingValue, incomingValue, type: 'modified' });
    }
  }

  // Check for keys in existing that are missing from incoming (removed)
  const REQUIRED_CONTAINERS = new Set(['team', 'routing', 'routing.rules', 'models', 'models.tiers', 'agents']);
  const emittedRemoved = new Set<string>();
  type AncestorDecision =
    | { kind: 'none' }
    | { kind: 'empty-replacement' }
    | { kind: 'coalesced'; path: string; value: unknown };
  const ancestorDecisions = new Map<string, AncestorDecision>();
  for (const [path, existingValue] of existingFlat) {
    if (existingDottedPaths.has(path) || incomingDottedPaths.has(path)) continue;
    if (!incomingFlat.has(path)) {
      const hasIncomingDescendant = isPlainEmptyObject(existingValue) && incomingContainers.has(path);
      if (hasIncomingDescendant || (REQUIRED_CONTAINERS.has(path) && (isPlainEmptyObject(existingValue) || Array.isArray(existingValue)))) continue;

      // Find the shallowest existing container along `path` that has no presence in incoming,
      // caching per parent path so siblings under the same ancestors don't rescan.
      const lastDot = path.lastIndexOf('.');
      let decision: AncestorDecision = { kind: 'none' };
      if (lastDot !== -1) {
        const parentPath = path.slice(0, lastDot);
        const cached = ancestorDecisions.get(parentPath);
        if (cached !== undefined) {
          decision = cached;
        } else {
          let idx = path.indexOf('.');
          while (idx !== -1) {
            const prefix = path.slice(0, idx);
            const container = existingContainers.get(prefix);
            if (container === undefined) break;
            if (emptyObjectReplacements.has(prefix)) {
              decision = { kind: 'empty-replacement' };
              break;
            }
            if (
              !REQUIRED_CONTAINERS.has(prefix) &&
              !incomingFlat.has(prefix) &&
              !incomingContainers.has(prefix)
            ) {
              decision = { kind: 'coalesced', path: prefix, value: container };
              break;
            }
            idx = path.indexOf('.', idx + 1);
          }
          ancestorDecisions.set(parentPath, decision);
        }
      }

      if (decision.kind === 'empty-replacement') continue;
      const removedPath = decision.kind === 'coalesced' ? decision.path : path;
      const removedValue = decision.kind === 'coalesced' ? decision.value : existingValue;
      if (!emittedRemoved.has(removedPath)) {
        emittedRemoved.add(removedPath);
        conflicts.push({
          path: removedPath,
          existingValue: removedValue,
          incomingValue: undefined,
          type: 'removed',
        });
      }
    }
  }

  return conflicts;
}

// --- Resolution ---

/** Resolve conflicts using the given strategy. Returns a merged SquadConfig. */
export function resolveConflicts(
  existing: SquadConfig,
  conflicts: Conflict[],
  strategy: ConflictStrategy,
): SquadConfig {
  if (strategy === 'keep-existing') {
    return { ...existing };
  }

  if (strategy === 'manual') {
    return { ...existing };
  }

  // Clone via JSON round-trip
  const result = JSON.parse(JSON.stringify(existing)) as Record<string, unknown>;

  if (strategy === 'use-incoming') {
    // Delete removed paths before applying added/modified paths so replacing a
    // primitive with a nested object does not delete the newly created object.
    for (const conflict of conflicts) {
      if (conflict.type === 'removed') {
        deletePath(result, conflict.path);
      }
    }
    for (const conflict of conflicts) {
      if (conflict.type !== 'removed') {
        setPath(result, conflict.path, conflict.incomingValue);
      }
    }
  } else if (strategy === 'merge') {
    for (const conflict of conflicts) {
      if (conflict.type === 'added') {
        setPath(result, conflict.path, conflict.incomingValue, false);
      }
      // 'modified' keeps existing, 'removed' keeps existing
    }
  }

  return result as unknown as SquadConfig;
}

// --- Report ---

/** Generate a human-readable markdown conflict report. */
export function generateConflictReport(conflicts: Conflict[]): string {
  if (conflicts.length === 0) return '# Conflict Report\n\nNo conflicts detected.\n';

  const lines: string[] = [
    '# Conflict Report',
    '',
    `**${conflicts.length}** conflict(s) detected.`,
    '',
    '| # | Path | Type | Existing | Incoming |',
    '|---|------|------|----------|----------|',
  ];

  let i = 1;
  for (const c of conflicts) {
    const existing = c.existingValue === undefined ? '_(none)_' : `\`${JSON.stringify(c.existingValue)}\``;
    const incoming = c.incomingValue === undefined ? '_(none)_' : `\`${JSON.stringify(c.incomingValue)}\``;
    lines.push(`| ${i++} | \`${c.path}\` | ${c.type} | ${existing} | ${incoming} |`);
  }

  lines.push('');
  return lines.join('\n');
}

// --- Helpers ---

const UNSAFE_PATH_SEGMENTS = new Set(['__proto__']);

function hasUnsafePathSegment(parts: readonly string[]): boolean {
  return parts.some((part) => UNSAFE_PATH_SEGMENTS.has(part));
}

function hasAmbiguousDottedKey(current: Record<string, unknown>, parts: readonly string[], startIndex: number): boolean {
  for (let j = startIndex + 2; j <= parts.length; j++) {
    if (Object.prototype.hasOwnProperty.call(current, parts.slice(startIndex, j).join('.'))) {
      return true;
    }
  }
  return false;
}

function setPath(
  obj: Record<string, unknown>,
  dotPath: string,
  value: unknown,
  overwriteNonObject = true,
): void {
  const parts = dotPath.split('.');
  if (hasUnsafePathSegment(parts)) return;
  let current: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (hasAmbiguousDottedKey(current, parts, i)) return;
    const part = parts[i]!;
    if (!Object.prototype.hasOwnProperty.call(current, part)) {
      current[part] = {};
    } else if (current[part] === null || typeof current[part] !== 'object') {
      if (!overwriteNonObject) return;
      current[part] = {};
    } else if (!overwriteNonObject && Array.isArray(current[part])) {
      return;
    }
    current = current[part] as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1]!;
  if (!overwriteNonObject && Object.prototype.hasOwnProperty.call(current, leaf)) return;
  if (Array.isArray(current) && leaf === 'length') {
    current.length = value as number;
    return;
  }
  Object.defineProperty(current, leaf, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function deletePath(obj: Record<string, unknown>, dotPath: string): void {
  const parts = dotPath.split('.');
  if (hasUnsafePathSegment(parts)) return;
  let current: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (hasAmbiguousDottedKey(current, parts, i)) return;
    const part = parts[i]!;
    if (!Object.prototype.hasOwnProperty.call(current, part) || current[part] === null || typeof current[part] !== 'object') {
      return;
    }
    current = current[part] as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1]!;
  if (!Object.prototype.hasOwnProperty.call(current, leaf)) return;
  delete current[leaf];
}
