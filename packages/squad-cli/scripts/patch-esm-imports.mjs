#!/usr/bin/env node

/**
 * ESM Import Patcher — dual-layer fix for Node 22/24+ compatibility
 *
 * Layer 1: Patch vscode-jsonrpc/package.json with `exports` field
 *   vscode-jsonrpc@8.2.1 has no `exports` field. Node 22+ strict ESM
 *   rejects subpath imports like 'vscode-jsonrpc/node' without it.
 *   Injecting the exports map from v9.x fixes ALL subpath imports at once.
 *   Copies that already ship an `exports` map (9.x, 10.x) are left alone.
 *
 * Layer 2: Patch @github/copilot-sdk session.js (defense-in-depth)
 *   copilot-sdk@0.1.32 imports 'vscode-jsonrpc/node' without .js extension.
 *   This layer ensures the import works even if Layer 1 somehow fails.
 *   The rewrite to 'vscode-jsonrpc/node.js' is only applied when the copy
 *   session.js resolves to can serve it. copilot-sdk >=1.0.29 depends on
 *   vscode-jsonrpc 10, which exports './node' but not './node.js', so there
 *   the extensionless import is kept (and an earlier rewrite is undone).
 *
 * Issues: bradygaster/squad#449, #2415
 * Upstream: https://github.com/github/copilot-sdk/issues/707
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Locations where npm workspaces / global install may place dependencies
const _cwdNodeModules = join(process.cwd(), 'node_modules');
const SEARCH_ROOTS = [
  join(__dirname, '..', 'node_modules'),              // squad-cli local
  join(__dirname, '..', '..', '..', 'node_modules'),  // workspace root
  join(__dirname, '..', '..'),                         // global install (sibling)
  _cwdNodeModules,                                     // consumer project (cwd)
].filter((p, i, arr) => arr.indexOf(p) === i);         // deduplicate

const JSONRPC_PATH_SEGMENTS = ['@github', 'copilot-sdk', 'node_modules', 'vscode-jsonrpc'];

/**
 * Layer 1 — Inject `exports` field into vscode-jsonrpc/package.json.
 * This is the canonical fix: once the package has proper exports, Node's
 * ESM resolver handles every subpath ('vscode-jsonrpc/node', '/browser', etc.)
 * without needing per-file patches.
 *
 * Patches EVERY root that contains a copy, not just the first one found:
 * stopping at the first (already-patched) copy left repo-local node_modules
 * unpatched on global installs (#1190).
 */
export function patchVscodeJsonrpcExports(searchRoots = SEARCH_ROOTS) {
  const exportsField = {
    '.': { types: './lib/common/api.d.ts', default: './lib/node/main.js' },
    './node': { node: './lib/node/main.js', types: './lib/node/main.d.ts' },
    './node.js': { node: './lib/node/main.js', types: './lib/node/main.d.ts' },
    './browser': { types: './lib/browser/main.d.ts', browser: './lib/browser/main.js' },
  };

  let patchedAny = false;
  const pkgPaths = searchRoots.flatMap((root) => [
    join(root, 'vscode-jsonrpc', 'package.json'),
    join(root, ...JSONRPC_PATH_SEGMENTS, 'package.json'),
  ]);
  for (const pkgPath of pkgPaths) {
    if (!existsSync(pkgPath)) continue;

    try {
      const raw = readFileSync(pkgPath, 'utf8');
      const pkg = JSON.parse(raw);

      // Only 8.x lacks an exports map. A shipped map (9.x/10.x) is
      // authoritative; replacing it would point subpaths at the wrong files.
      if (pkg.exports) {
        console.log(`⏭️  vscode-jsonrpc already has an exports field — skipping (${pkgPath})`);
        continue;
      }

      pkg.exports = exportsField;
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
      console.log(`✅ Patched vscode-jsonrpc/package.json with exports field (${pkgPath})`);
      patchedAny = true;
    } catch (err) {
      console.warn('⚠️  Failed to patch vscode-jsonrpc exports:', err.message);
    }
  }

  return patchedAny;
}

/**
 * Find the vscode-jsonrpc package.json that Node would resolve from `fromDir`,
 * using the node_modules walk-up (nested copy first, then hoisted copies).
 */
function findResolvedJsonrpcPkg(fromDir) {
  let dir = fromDir;
  for (;;) {
    const candidate = join(dir, 'node_modules', 'vscode-jsonrpc', 'package.json');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * True when the vscode-jsonrpc copy that copilot-sdk resolves ships an
 * exports map without './node.js' (9.x/10.x), so the '.js' rewrite would
 * fail with ERR_PACKAGE_PATH_NOT_EXPORTED.
 */
export function jsonrpcRejectsNodeJsSubpath(sdkDir) {
  const pkgPath = findResolvedJsonrpcPkg(sdkDir);
  if (!pkgPath) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    return Boolean(pkg.exports) && typeof pkg.exports === 'object' && !pkg.exports['./node.js'];
  } catch {
    return false;
  }
}

/**
 * Layer 2 — Patch copilot-sdk session.js import (defense-in-depth).
 * Rewrites extensionless 'vscode-jsonrpc/node' to 'vscode-jsonrpc/node.js',
 * unless the resolved vscode-jsonrpc exports map rejects './node.js'; then it
 * restores the extensionless import instead (#2415).
 * Same all-roots semantics as Layer 1 (#1190).
 */
export function patchCopilotSdkSessionJs(searchRoots = SEARCH_ROOTS) {
  let patchedAny = false;
  for (const root of searchRoots) {
    const sdkDir = join(root, '@github', 'copilot-sdk');
    const sessionJsPath = join(sdkDir, 'dist', 'session.js');
    if (!existsSync(sessionJsPath)) continue;

    try {
      const content = readFileSync(sessionJsPath, 'utf8');

      const patched = jsonrpcRejectsNodeJsSubpath(sdkDir)
        ? content.replace(/from\s+["']vscode-jsonrpc\/node\.js["']/g, 'from "vscode-jsonrpc/node"')
        : content.replace(/from\s+["']vscode-jsonrpc\/node["']/g, 'from "vscode-jsonrpc/node.js"');

      if (patched !== content) {
        writeFileSync(sessionJsPath, patched, 'utf8');
        console.log(`✅ Patched @github/copilot-sdk session.js ESM imports (${sessionJsPath})`);
        patchedAny = true;
      }
    } catch (err) {
      console.warn('⚠️  Failed to patch copilot-sdk session.js:', err.message);
    }
  }

  return patchedAny;
}

// Run both layers when executed directly (postinstall). `squad upgrade` imports
// the functions above and points them at the consumer repo's node_modules (#1190).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  patchVscodeJsonrpcExports();
  patchCopilotSdkSessionJs();
}