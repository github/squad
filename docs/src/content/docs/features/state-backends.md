# State Backends
Squad supports multiple **state backends** for storing `.squad/` state (decisions, agent memories, session logs, skills). Each backend determines _where_ and _how_ this data is persisted — without changing how agents interact with it. Once configured, everything is automatic.

---
## The Problem
By default, Squad stores `.squad/` state as regular files in your working tree. This works for solo workflows but has real trade-offs for teams:
- **Branch pollution:** `.squad/` files appear in diffs and PRs
- **Branch-switch loss:** State can be lost when switching branches (if not committed)
- **Merge conflicts:** Multiple team members modifying `.squad/` files creates frequent conflicts
State backends solve this by moving `.squad/` data into Git-native structures that live outside the working tree — keeping your PRs clean and your state safe across branches.

---
## Getting Started
### New project — choose a backend during init
```bash
# Default (local — files in .squad/, same as always)
squad init
# Orphan branch (state on a dedicated squad-state branch)
squad init --state-backend orphan
# Two-layer (recommended for teams — orphan branch + git notes)
squad init --state-backend two-layer
```
> **Default backend:** if you don't pass `--state-backend`, Squad uses the
> `local` backend (regular `.squad/` files in your working tree). The
> `orphan` and `two-layer` backends are opt-in — you must pass the explicit
> flag during `squad init` or `squad upgrade` to activate them.
The backend is stored in `.squad/config.json` — you never need to pass it again. All subsequent commands (`squad watch`, interactive sessions, etc.) read from config automatically.
### Existing project — migrate with upgrade
```bash
# Migrate from local to orphan or two-layer
squad upgrade --state-backend two-layer
# Or: squad upgrade --state-backend orphan
```
This migrates existing state, creates the orphan branch, and installs git hooks for automatic multi-user sync.
### What gets installed automatically
When you choose `orphan` or `two-layer`:
- **Git hooks** (pre-push, post-merge, post-checkout, post-rewrite, pre-commit, post-commit) are installed in `.git/hooks/`
- The sync hooks (pre-push, post-merge, post-checkout, post-rewrite) keep the `squad-state` branch in sync automatically when you push/pull
- The **pre-commit** hook guards against accidentally staging two-layer mutable state (`decisions.md`, agent histories, `memory/`, `identity/`) into a working-tree commit — it refuses with an explanation if detected. Casting and routing are static configuration and stay committable on your normal branch
- The **post-commit** hook flushes any pending two-layer state onto the orphan branch after each commit (best-effort, never blocks)
- Hooks chain with existing hooks (husky, etc.) — nothing is overwritten

---
## Available Backends
### Local (default)
State lives as regular files in `.squad/` inside the working tree. This is the standard behavior — what you get out of the box.
**Pros:**
- Simple and familiar — files on disk
- Easy to inspect, edit, and commit
- Works with all Git tools and IDEs
**Cons:**
- Files appear in `git status` and diffs
- Branch switches can lose uncommitted state
**Best for:** Most projects, especially when you want squad state committed alongside code.

---
### Git Notes (Deprecated → Two-Layer)
> ⚠️ **Deprecated:** The standalone `git-notes` backend has been removed as a user-facing option. If your config still references `git-notes`, it will be **automatically migrated to `two-layer`** at runtime.
>
> **Why:** Standalone git-notes stores all state as a single JSON blob on the root commit. This fundamentally cannot handle concurrent writes from multiple team members — `git notes merge` cannot merge opaque JSON, causing silent data loss.
>
> **Replacement:** The `two-layer` backend uses git notes as best-effort commit annotations (the "why" layer) while storing durable state on an orphan branch with per-file granularity (the "state" layer). This gives you the clean working tree of git-notes with the team-safe mergeability of the orphan approach.

---
### Orphan Branch
State lives on a dedicated orphan branch (`squad-state` by default). The branch has no common history with your main branches — it's a completely separate tree used only for squad data.
**How it works:**
- An orphan branch `squad-state` is created automatically on first write
- Each state file is stored as a blob in the branch's tree
- Reads use `git show squad-state:<path>`, writes create new commits on the branch
- The branch is never checked out — all operations use Git plumbing commands
**Pros:**
- Working tree stays clean
- State is versioned with full Git history
- Easy to inspect: `git log squad-state`, `git show squad-state:decisions.md`
- Pushes/fetches with normal branch operations
**Cons:**
- An extra branch in your repository
- Slightly more complex than `local` for debugging
- Concurrent writes to the branch can conflict (single-writer recommended)
**Best for:** Teams who want Git-versioned state without polluting the main branch history.

---
## Configuration
The state backend is set once (during `squad init` or `squad upgrade`) and stored in `.squad/config.json`:
```json
{
  "version": 1,
  "teamRoot": ".",
  "stateBackend": "two-layer"
}
```
All squad commands read from this file automatically. You don't need to pass `--state-backend` on every invocation.
> **Note:** If no `stateBackend` field exists, the default is `local` (current behavior, no change).
### Fallback Behavior
If a non-default backend fails to initialize (e.g., Git is not available, permissions issue), Squad automatically falls back to the **local** backend with a warning:
```
Warning: State backend 'two-layer' failed: <reason>. Falling back to 'local'.
```
### Linked Projects
A project linked to a team repo (`teamRoot` in its `.squad/config.json`, which `squad link` writes) keeps its state with the team. With `orphan` or `two-layer`, that is the team repo's `squad-state` branch, not the project's. The backend type is still read from the project's `.squad/config.json`. The team repo must be a Git repository of its own: its Git root has to be the team repo itself (a worktree counts), after symlinks and junctions are resolved. If the team root isn't in a Git repository, only sits inside another repository, or its `.squad/` is a link out of the team repo, Squad stops with an error naming the team root instead of falling back to `local` or writing state into another repository. It also stops when `teamRoot` names a repository with no team `.squad/` directory, such as a stale path.

`squad sync` pushes and pulls the team repo's `squad-state` branch (and notes for `two-layer`), using the same remote that Squad adopts published state from (below), or the one you name with `--remote`. The project itself doesn't have to be a Git repository. It finds the squad the same way other commands do, so a linked squad in a monorepo subfolder syncs too. The Git hooks Squad installs run in the project repo and don't sync the team repo yet, so run `squad sync` there after pulling or before pushing team state.

Before first use, Squad adopts the team's published state when the team repo doesn't have it: the `squad-state` branch when there's no local one, as in a fresh clone, and, for `two-layer`, the notes ref `refs/notes/squad` when there's no local one, even if the branch is already there. These come from the team repo's remote: the current branch's remote, else `origin`, else the only remote. If there are several and none of them qualifies, Squad stops and asks you to run `squad sync --pull --remote <name>`. Even a `--single-branch` clone works.

- Squad then creates the local branch from the fetched refs before reading or writing. If the remote has no `squad-state` branch yet, the first write starts one.
- Notes are fetched into a holding ref and become `refs/notes/squad` only if the clone still has none, so local notes are never replaced. Squad doesn't fetch the per-agent `refs/notes/squad/*`, which can't sit next to the backend's own ref in one repository. If the clone already has per-agent notes, Squad warns and works from the `squad-state` branch alone.
- `two-layer` stops in a shallow clone of the team repo: its notes are on the real root commit, which the clone lacks. Run `git fetch --unshallow` first.
- If the remote can't be reached, Squad stops with a message instead of starting a separate history: run `squad sync --pull` once it's reachable. An `orphan` clone that already has `origin/squad-state` uses it while offline.
- If the remote answers and has no `squad-state` branch, a leftover `origin/squad-state` in the clone is ignored, so state deleted on the remote doesn't come back.
- If several remotes have a `squad-state` branch at different commits, Squad stops and asks you to create the local branch from the right one.
- Hooks, `squad lockout`, `squad doctor`, `squad health` and `squad notes promote --dry-run` don't adopt or fetch anything. `squad sync` fetches from the remote you chose.
- Fetches never prompt. For SSH, Squad adds the batch option to the `ssh` or `plink` command Git is configured to use; a wrapper it doesn't recognize is left as it is, and the fetch times out after a minute.

`squad sync --pull` never drops local history, for notes as well as branches: it creates or fast-forwards a local ref, keeps one that is ahead, and reports one that has diverged. This applies to every project on a Git backend, linked or not. The installed Git hooks still fetch notes with force ([#2589](https://github.com/github/squad/issues/2589)).

The team repo must also have a `.git` of its own (a directory, or a gitfile for a worktree). A Git directory planted in an ordinary folder isn't accepted, since Squad would otherwise run that directory's configured commands when it fetches.

---
## Comparison

| Feature | Local | Orphan Branch | Two-Layer |
|---------|-------|---------------|-----------|
| Working tree clean | ❌ | ✅ | ✅ |
| Appears in PRs | Yes (if committed) | No | No |
| Human-readable on disk | ✅ Files | ⚠️ Via `git show` | ⚠️ Via `git show` |
| Git history | Via normal commits | Per-branch commits | Per-branch + notes |
| Branch-switch safe | ❌ (if uncommitted) | ✅ | ✅ |
| Easy to inspect | ✅ `cat .squad/...` | ⚠️ `git show squad-state:...` | ⚠️ `git show squad-state:...` |
| Sharing across clones | Normal push/pull | Normal branch push/pull | Normal branch push/pull |
| Concurrent-write safe | ✅ (filesystem) | ⚠️ (single writer) | ✅ (per-file merge) |
| Team-safe (multi-user) | ❌ (merge conflicts) | ⚠️ (needs coordination) | ✅ (designed for teams) |

---
## Inspecting State
### Local
```bash
cat .squad/decisions.md
ls .copilot/skills/
```
### Git Notes
```bash
# Show all state as JSON (anchored to root commit)
git notes --ref=squad show $(git rev-list --max-parents=0 HEAD)
# Pretty-print
git notes --ref=squad show $(git rev-list --max-parents=0 HEAD) | python -m json.tool
```

If Squad reports `Unreadable Squad state at refs/notes/squad …`, that blob isn't a JSON object of strings, for example after a hand edit or a foreign tool, or the root commit has no note while the ref holds others. Squad then leaves it untouched instead of writing over it. If the message says this is a shallow clone, run `git fetch --unshallow` first: the note is on the real root commit, which a shallow clone doesn't have.

Otherwise, stop Squad sessions and anything that runs `squad sync` in that clone, and run this script there. It works for `two-layer` and for a repository that still has only the notes:

```bash
node -e '
const { execFileSync } = require("node:child_process");
const run = (cwd, args, input) => execFileSync("git", args, { cwd, input, encoding: "utf8", maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "pipe"] });
const safe = (text) => JSON.stringify(text).replace(/[^\x20-\x7e]/g, (c) => String.fromCharCode(92) + "u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
const stop = (why) => { throw Object.assign(new Error(why), { ours: true }); };
try {
  const top = run(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
  const git = (...args) => run(top, args);
  if (git("rev-parse", "--is-shallow-repository").trim() === "true") stop("shallow clone: run git fetch --unshallow first");
  const roots = git("rev-list", "--max-parents=0", "HEAD").split("\n").filter(Boolean);
  if (roots.length !== 1) stop("HEAD has several root commits");
  const root = roots[0];
  const notes = git("rev-parse", "--verify", "refs/notes/squad").trim();
  const branch = git("for-each-ref", "--format=%(objectname)", "refs/heads/squad-state").trim();
  const others = git("ls-tree", "-r", "--full-tree", "--name-only", notes).split("\n").filter(Boolean).filter((e) => e.replace(/\//g, "") !== root);
  if (others.length) stop(`refs/notes/squad also has notes on ${others.length} other commit(s); recover those by hand first`);
  const isState = (n) => n !== null && typeof n === "object" && !Array.isArray(n) && Object.values(n).every((v) => typeof v === "string");
  const kept = new Map();
  let last = null, unreadable = 0;
  for (const line of git("rev-list", "--topo-order", "--reverse", "--parents", notes).split("\n").filter(Boolean)) {
    const [commit, ...parents] = line.split(" ");
    let note = null;
    try { note = JSON.parse(git("show", `${commit}:${root}`)); } catch { /* counted below */ }
    if (!isState(note)) { unreadable++; continue; }
    if (last && parents.length === 1 && parents[0] === last.commit)
      for (const key of Object.keys(last.note)) if (!Object.hasOwn(note, key)) kept.delete(key);
    for (const [key, value] of Object.entries(note)) kept.set(key, value);
    last = { commit, note };
  }
  if (!last && !branch) stop("no readable version of the note, and no squad-state branch");
  const state = Object.create(null);
  let ever = new Set();
  if (branch) {
    for (const f of git("ls-tree", "-r", "-z", "--full-tree", "--name-only", branch).split("\0").filter(Boolean)) {
      // The note is JSON text: a file that is not UTF-8 cannot be copied into it unchanged.
      const bytes = execFileSync("git", ["cat-file", "blob", `${branch}:${f}`], { cwd: top, maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "pipe"] });
      try { state[f] = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
      catch { console.error(`left out ${safe(f)}: not UTF-8 text (still on squad-state)`); }
    }
    ever = new Set(git("log", "-m", "--root", "--no-renames", "-z", "--format=", "--name-only", branch).split(/[\0\n]/));
  }
  // Keys that Squad accepts (no empty, . or .. path segment, no control characters).
  const valid = (key) => !/[\x00\t\r\n]/.test(key) && key.split("/").every((part) => !["", ".", ".."].includes(part));
  for (const [key, value] of kept) {
    if (key in state || ever.has(key)) continue;
    if (!valid(key)) { console.error(`left out ${safe(key)}: not a valid state key (still in the backup)`); continue; }
    state[key] = value;
    if (branch) console.error(`kept ${safe(key)}: in the notes, never on squad-state`);
  }
  const blob = run(top, ["hash-object", "-w", "--stdin"], JSON.stringify(state, null, 2)).trim();
  const tree = run(top, ["mktree"], `100644 blob ${blob}\t${root}\n`).trim();
  const next = git("commit-tree", tree, "-p", notes, "-m", "Repair squad state").trim();
  const backup = `refs/squad-backup/notes-squad-${notes.slice(0, 12)}`;
  run(top, ["update-ref", "--stdin"], `start\nverify refs/heads/squad-state ${branch || "0".repeat(notes.length)}\nupdate ${backup} ${notes}\nupdate refs/notes/squad ${next} ${notes}\nprepare\ncommit\n`);
  console.error(`repaired: ${Object.keys(state).length} entries, ${unreadable} unreadable version(s) skipped; backup ${backup}`);
} catch (err) {
  console.error(`Not repaired, nothing changed: ${err.ours ? err.message : safe(String(err.stderr || err.message).slice(0, 500))}`);
  process.exitCode = 1;
}
'
```

<!-- cspell:ignore topo -->

What it does:

- **With a `squad-state` branch**, that branch holds the full state and the note is only its mirror, so the note is rebuilt from the branch, one entry per file. Keys deleted there stay deleted. A key that the notes have and the branch never had, such as an entry left from the old `git-notes` backend, is kept and listed, so you can import it. A file on the branch that isn't UTF-8 text is left out of the note and listed: it stays on the branch, which is where Squad reads it.
- **Without the branch**, the note is rebuilt from its own history. The newest readable version isn't always complete: before Squad refused to write over damaged notes, the next write saved only its own key. So the script goes through every version. A key counts as deleted only if it disappears between two readable versions in a row; across a damaged one, it's kept.
- The old ref is backed up under `refs/squad-backup/`, outside `refs/notes/`, which `squad sync` fetches and pushes. The backup and the repair are one Git transaction that fails if the notes or `squad-state` changed meanwhile. If anything goes wrong, it exits with an error and changes nothing. It writes no files in your checkout.
- It stops if `refs/notes/squad` also holds notes on other commits, since Squad's next write keeps only the note on the root commit: recover those by hand first.

If the ref was pushed, push the repaired ref (`git push <remote> refs/notes/squad`) before the next `squad sync` or sync hook. With `two-layer`, push `squad-state` first if it has commits the remote lacks, so the remote's mirror and branch agree. Don't delete the ref to get going again: code that uses `GitNotesBackend` directly has no other copy.

Once you've checked the result, delete the backup (`git update-ref -d <backup ref>`), above all if the damaged note contained something it shouldn't have: the backup keeps it, and `git push --mirror` would publish it.
### Orphan Branch
```bash
# List all state files
git ls-tree --name-only -r squad-state
# Read a specific file
git show squad-state:decisions.md
# View commit history
git log --oneline squad-state
```

---
## SDK Usage
The state backend is available programmatically via the Squad SDK:
```typescript
import {
  resolveSquadState,
  resolveStateBackend,
  type StateBackend,
} from '@bradygaster/squad-sdk';
// Option 1: Full context resolution (recommended)
// Resolves paths + backend from config + CLI override in one call
const ctx = resolveSquadState(process.cwd(), 'two-layer');
if (ctx) {
  ctx.backend.write('decisions.md', '# Decisions\n...');
  ctx.backend.append('log.md', 'New entry\n');
  ctx.backend.delete('inbox/processed.md');
}
// Option 2: Backend-only resolution
const backend: StateBackend = resolveStateBackend(
  '.squad',           // squadDir
  process.cwd(),      // repoRoot
  'two-layer'         // optional CLI override
);
backend.write('decisions.md', '# Decisions\n...');
```
All backends implement the same `StateBackend` interface:
```typescript
interface StateBackend {
  read(relativePath: string): string | undefined;
  write(relativePath: string, content: string): void;
  exists(relativePath: string): boolean;
  list(relativeDir: string): string[];
  delete(relativePath: string): boolean;
  append(relativePath: string, content: string): void;
  createIfAbsent(relativePath: string, content: string): void;
  readonly name: string;
}
```

---
## Atomic Create-if-Absent

### Overview

`createIfAbsent(key, content)` creates a state key **only when it does not already exist**. Exactly one concurrent caller receives `void` (success); all others receive a typed `StateKeyConflictError`. Existing content is **never overwritten**.

This is the correct primitive for workflows where multiple agents might race to register a session, claim a work item, or initialize shared state — any scenario where exactly one creator must win.

### Repository Scope

The operation is repository-scoped and verified. Before any git-native create,
the backend asserts that its target directory **is the working-tree root of its
own repository**, by comparing the realpath of that directory against
`git rev-parse --show-toplevel`.

This matters because `git rev-parse --git-dir` alone is not enough: Git walks up
the directory tree, so a non-repository directory nested inside a repository
silently resolves to the *enclosing* repository. Without the root check, a
create aimed at a non-repository path would escape its intended scope and write
state into a repository the caller never named.

Any failure, mismatch, bare repository, or unresolvable path fails closed with
`StateBackendUncertaintyError`. There is no silent fallback.

### Typed Error Contracts

| Thrown | Meaning | What to do |
|--------|---------|------------|
| `StateKeyConflictError` | Key **definitely** already exists. Another creator won. | Read the winner's content; do not retry as a create. |
| `StateBackendUncertaintyError` | Outcome **unknown** (write failed after exclusive open, CAS retries exhausted, or two-layer disagreement). | Do NOT assume success. Inspect before retrying. |

Neither error is success-shaped. A conflict or uncertainty always surfaces as a thrown error, never as a return value.

With `two-layer`, the value is stored on `squad-state` first and copied to the notes second. While the notes copy is unreadable, every create therefore throws `StateBackendUncertaintyError` although its value was stored, and trying again reports `StateKeyConflictError` on your own key. Read the key to see whether the value is yours, and [repair the notes](#git-notes) to end it. Ordinary writes only warn in that case.

### SDK Usage

```typescript
import {
  StateKeyConflictError,
  StateBackendUncertaintyError,
} from '@bradygaster/squad-sdk';

try {
  backend.createIfAbsent('sessions/retro-2024-12.md', '# Retro\n');
  // Success: this process is the sole creator
} catch (err) {
  if (err instanceof StateKeyConflictError) {
    // Another process already created this key — read their content
    const content = backend.read(err.key);
  } else if (err instanceof StateBackendUncertaintyError) {
    // Outcome unknown — do NOT assume success; inspect before retrying
    console.error('Uncertain create:', err.message);
  } else {
    throw err;
  }
}
```

### Per-Backend Guarantees

| Backend | Atomicity mechanism | Conflict detection | Uncertainty condition |
|---------|--------------------|--------------------|----------------------|
| **Local** | `open(path, 'wx')` — O_CREAT\|O_EXCL (POSIX + NTFS) | EEXIST on open | Write failure after exclusive open |
| **Orphan branch** | CAS loop: `update-ref` with expected SHA | Key present at snapshot or at new HEAD after CAS loss | CAS retry limit exhausted with key still absent |
| **Git notes** | CAS loop: `update-ref` with expected notes-tree SHA | Key present at snapshot or at new HEAD after CAS loss | CAS retry limit exhausted |
| **Two-layer** | Orphan is authoritative; notes mirrors | Orphan conflict → `StateKeyConflictError` | Orphan success + notes failure/conflict → `StateBackendUncertaintyError` |

**No process-local locks are used.** Atomicity is enforced by OS-level exclusive file creation (local backend) or Git's `update-ref` compare-and-swap (git-native backends).

### Two-Layer Fail-Closed Contract

The two-layer backend uses a **fail-closed** policy for disagreement between layers:

- Orphan layer is authoritative. If it reports conflict → `StateKeyConflictError`.
- If orphan succeeds but the notes layer fails or reports conflict (disagreement) → `StateBackendUncertaintyError`.

The caller must not assume success on uncertainty. Silent partial success would allow multiple creators to each believe they won.

### MCP Tool Registration

The operation is exposed as the `squad_state_create_if_absent` MCP tool and appears in `tools/list` on state-mcp sessions.

**Tool name:** `squad_state_create_if_absent`  
**Parameters:** `key` (string, relative to `.squad/`), `content` (string)

Result shapes:
- `{ resultType: 'success' }` — key created
- `{ resultType: 'failure', error: 'conflict' }` — key already existed
- `{ resultType: 'failure', error: 'uncertainty' }` — outcome unknown
- `{ resultType: 'failure', error: <string> }` — other error (invalid key, etc.)

Only mutable state key prefixes are permitted (`sessions/`, `decisions/inbox/`, `log/`, `orchestration-log/`, `.scratch/`, `identity/`, `agents/*/history.md`, etc.). Static configuration keys (`team.md`, `routing.md`, `config.json`, etc.) are rejected.

### Migration Guidance

If you are currently using `write()` to initialize a key that should only be created once:

```typescript
// Before (unsafe — unconditionally overwrites):
if (!backend.exists('sessions/init.md')) {
  backend.write('sessions/init.md', initialContent);
}

// After (safe — exactly one concurrent caller succeeds):
try {
  backend.createIfAbsent('sessions/init.md', initialContent);
} catch (err) {
  if (!(err instanceof StateKeyConflictError)) throw err;
}
```

The check-then-write pattern above has a TOCTOU race; `createIfAbsent` closes it.

### Version

`createIfAbsent` and the `squad_state_create_if_absent` MCP tool ship in the
first release containing this changeset. Consumers must upgrade both
`@bradygaster/squad-sdk` and `@bradygaster/squad-cli` to that release, add
`squad_state_create_if_absent` to their MCP tool allowlist, and restart the
state MCP server before the tool appears in `tools/list`.

---
## Security
State backends include hardening against common injection attacks:
- **Path traversal:** `..` segments are rejected
- **Null byte injection:** `\0` characters are rejected
- **Newline injection:** `\n` and `\r` characters are rejected (prevents Git plumbing manipulation)
- **Tab injection:** `\t` characters are rejected (prevents mktree format corruption)
- **Empty segments:** Double slashes (`//`) are rejected
All validation is centralized in `validateStateKey()` and applied uniformly across all backends.

---
## Content Fidelity
All backends preserve content exactly as written — including trailing newlines, leading whitespace,
and empty lines. This is critical for append-only files like `history.md` and `decisions.md` where
multiple agents append entries over time.
The orphan and two-layer backends use raw `execFileSync` for content reads (without trimming) to
ensure faithful round-trips. Git plumbing helpers that trim output are only used for non-content
operations like `rev-parse` and `ls-tree`.

---
## Worktree Awareness
When running in a git worktree, `resolveSquadState()` uses `git rev-parse --show-toplevel` to
determine the actual current worktree root — not the parent of `.squad/`. This ensures that
git-native backends (orphan, two-layer) operate in the correct repository context, even when
`.squad/` is resolved from the main checkout via the worktree fallback strategy.

---
## Notes
- State backends are **opt-in** — the default is `local` (no behavior change)
- All backends implement the same interface — agents don't know or care which backend is active
- Empty directories are automatically pruned after the last file is deleted (orphan backend)
- The `external` backend type exists as a stub for future external storage (see [External State](./external-state))
- 63 unit tests + 46 E2E tests cover all backends including security hardening, content fidelity, and directory pruning

---
## Using with Copilot CLI Sessions
The SDK's `StateBackend` interface handles programmatic state for Squad internals, but Copilot agents also need a way to write commit-scoped context — decisions, research, reviews — without creating `.squad/` file changes that pollute PRs.
The solution: agents use **git notes CLI commands** directly for mutable, commit-scoped state. The `notes-protocol.md` template defines the contract.
### How it works
1. Each agent writes to its own namespace: `refs/notes/squad/{agent-name}`
2. Notes are JSON with required fields: `agent`, `timestamp`, `type`, `content`
3. Notes are invisible in PR diffs — they travel as git refs, not files
4. Ralph promotes notes with `"promote_to_permanent": true` to `decisions.md` after merge
5. If a PR is rejected, notes on those commits are NOT promoted (desired behavior)
### Setup
When you enable `stateBackend: "two-layer"` or `stateBackend: "orphan"`, copy the notes protocol and helper scripts into your project:
```bash
# Copy from Squad's templates (after squad init)
cp .squad/templates/notes-protocol.md .squad/notes-protocol.md
cp -r .squad/templates/scripts/notes/ scripts/notes/
# One-time git config for notes fetch
./scripts/notes/fetch.ps1 -Setup
```
### Copilot Instructions Integration
Add the following to your `.github/copilot-instructions.md` (or `.copilot/copilot-instructions.md`) to teach agents the notes protocol:
````markdown
## Git Notes — State Protocol
**Every agent uses git notes for commit-scoped state.** Do not write to
`.squad/decisions.md` or other `.squad/` files directly on feature branches.
### On every work round
1. **Start**: `git fetch origin 'refs/notes/*:refs/notes/*'`
2. **When making a decision**: Write it as a note on the relevant commit
3. **End**: `git push origin 'refs/notes/*:refs/notes/*'`
### Write pattern
```bash
git notes --ref=squad/{your-agent} add \
  -m '{"agent":"{Name}","timestamp":"{ISO8601}","type":"decision","content":"..."}' \
  HEAD
```
Use `git notes append` if a note already exists on the commit.
### Key rules
- Write only to your own namespace (`refs/notes/squad/{your-name}`)
- Notes MUST be valid JSON
- Set `"promote_to_permanent": true` for decisions that should outlast the branch
- Set `"archive_on_close": true` for research worth keeping even if the PR is rejected
- Fetch before write, push after your round
See `.squad/notes-protocol.md` for the full contract.
````
### Example: Agent writes a decision, Ralph promotes it
1. **Data** makes an architecture choice and writes a note:
   ```bash
   git notes --ref=squad/data add -m \
     '{"agent":"Data","timestamp":"2026-03-23T14:00:00Z","type":"decision","decision":"Use JWT RS256","reasoning":"Matches existing auth pattern","promote_to_permanent":true}' \
     HEAD
   git push origin 'refs/notes/*:refs/notes/*'
   ```
2. **PR merges** into the default branch.
3. **Ralph** runs promotion on the next watch cycle:
   - Fetches all notes
   - Finds Data's note with `promote_to_permanent: true` on a merged commit
   - Appends the decision to `decisions.md` via the state backend
   - Notes on rejected PRs are silently ignored
### Template files
When `stateBackend` is set to `two-layer` or `orphan`, the following templates are available:

| Template | Purpose |
|----------|---------|
| `notes-protocol.md` | The full agent contract for git notes |
| `scripts/notes/fetch.ps1` | Fetch + setup refspec + merge after conflict |
| `scripts/notes/write-note.ps1` | Agent helper — handles JSON, conflicts, push |

### Automatic Coordinator Integration
**You don't need to manually add copilot-instructions.md snippets.** When `stateBackend` is set in `.squad/config.json`, the Squad coordinator (`squad.agent.md`) automatically adapts its agent spawn prompts:

| Backend | Agent reads | Agent writes | Scribe commits to |
|---------|-------------|--------------|-------------------|
| `local` | `.squad/` files on disk | `.squad/` files on disk | Working branch |
| `orphan` | `.squad/` files on disk (synced) | `.squad/` files on disk | `squad-state` orphan branch (NOT working branch) |
| `two-layer` | Git notes + orphan branch | Git notes via `write-note.ps1` + orphan | Pushes note refs + orphan branch |

**Config vs State distinction:**

- **Static config** (charters, team.md, routing.md, casting/) — always on disk, all backends
- Casting policy, registry, history and the atomic pair commit marker belong on the normal source branch. The registry/history pair is written through `commitCastingRegistryPair`, not individual runtime state-tool writes. Casting policy is edited on disk, not through state tools.
- **Mutable state** (history.md, decisions/inbox/, logs, orchestration-log/) — backend-dependent
The coordinator passes `STATE_BACKEND` into every agent spawn prompt. Agents receive backend-specific instructions for reading and writing state. Scribe receives backend-specific commit instructions. This is fully automatic — no user configuration beyond setting `stateBackend` in config.json is needed.

---
## Migrating an Existing Squad
Use `squad upgrade` to migrate — it handles everything:
```bash
squad upgrade --state-backend two-layer
# or: squad upgrade --state-backend orphan
```
This will:
1. Update `.squad/config.json` with the new backend
2. Create the `squad-state` orphan branch (if needed)
3. Install git hooks for automatic sync
4. Transfer existing decisions, agent histories, decision inbox records and the complete governed `memory/` store, including its array index, configuration, audit archives and tombstones
**What happens:** These files are imported in one orphan-branch commit before configuration switches authority. Unrelated destination files are preserved. Identical destination files are safe to retry; a differing file at the same path (including an index, audit log or config) stops migration with an error for manual reconciliation, without overwriting either copy or changing the backend. Source files are removed only after the transfer and config write succeed. Static casting files remain on disk. Reconnect MCP sessions after migration so they resolve the new backend. This does not migrate transient sessions, scratch or logs.
### Switching between orphan and two-layer
Change `stateBackend` in `.squad/config.json`. The coordinator adapts on the next session. Both use the `squad-state` orphan branch, so existing state is preserved. Two-layer additionally enables git notes for commit-scoped annotations.

---
## Steady-state safety net
Once you've migrated to `orphan` or `two-layer`, two additional git hooks enforce the invariant that mutable state never lands in your working branch.
### `pre-commit` — blocks state from entering the working tree
Before every commit, this hook scans the staged index for files that belong on the orphan branch:
- `.squad/decisions.md`
- `.squad/agents/*/history.md`
- `.squad/memory/`
- `.squad/identity/`
Only additions and edits are blocked; staged deletions of migrated source files are allowed. Casting and routing configuration remain committable on the normal source branch. Memory and identity are also added to the backend-specific ignore block, including when upgrading an existing block. Other runtime paths still rely on their existing ignore rules and the runtime tool contract; this hook is not a blanket guard for all state.
If any of those paths are staged, the commit is refused with:
```
⚠ squad pre-commit: refusing to commit two-layer state into the working tree.
  Unstage the state files and let the post-commit hook sync them:
    git restore --staged .squad/decisions.md .squad/agents/*/history.md
```
**Why files might reappear:** A tool, editor save, or agent code path that writes directly via `fs.writeFile` (bypassing `StateBackend`) will recreate the file on disk. Staging it and attempting a commit triggers this hook.
For the full recovery flow see [troubleshooting](#squad-pre-commit-refusing-to-commit-two-layer-state-into-the-working-tree).
### `post-commit` — keeps the orphan branch current
After every successful commit, `squad sync --quiet` is called automatically. This pushes any pending state from the in-memory queue onto the `squad-state` branch, so the orphan branch stays up to date without manual intervention.
### `SQUAD_SYNC_ACTIVE=1` bypass
Setting `SQUAD_SYNC_ACTIVE=1` in the environment causes both hooks to exit immediately without running. This is used **internally** by `squad sync` itself to avoid hook recursion.
> ⚠️ **Do not use `SQUAD_SYNC_ACTIVE=1` routinely.** Bypassing the pre-commit hook lets state files land in your working branch commits — exactly the situation `two-layer` is designed to prevent. Any PR created from that branch will carry squad state in the diff, defeating the clean-PR promise of the two-layer backend. Use the recovery flow instead.
## Troubleshooting
### "Pre-commit hook refused my commit"
**Cause:** You staged additions or edits to `.squad/` files that belong on the `squad-state` orphan branch (decisions.md, agent histories, memory/, identity/). The pre-commit hook blocks these to keep mutable state off your working-tree branches.
**Fix:**
```bash
# Unstage the offending paths
git restore --staged .squad/decisions.md .squad/agents/*/history.md .squad/memory/ .squad/identity/
# Then commit normally — only your code changes go through
git commit
```
**If you need to bypass** (e.g., during initial migration or manual repair):
```bash
SQUAD_SYNC_ACTIVE=1 git commit -m "manual state repair"
```
> ⚠️ Only bypass when you understand why — the hook exists to prevent state from leaking into PRs.
### "My state disappeared after switching branches"
**Cause:** You're using the default `local` backend. State files are branch-local.
**Fix:** Switch to `orphan` or `two-layer` backend. Both persist state across branches:
- Orphan: state lives on a dedicated branch (accessible via `git show squad-state:`)
- Two-layer: orphan branch + git notes for commit-scoped annotations
### "State files are showing up in my PR"
**Cause:** Using `local` backend, or an agent accidentally committed state files on orphan/two-layer backend.
**Fix:**
1. If using local backend: switch to `orphan` or `two-layer`
2. If using orphan/two-layer: Scribe's State Leak Guard should catch this automatically. If it missed:
   ```bash
   git reset HEAD -- .squad/decisions.md .squad/agents/*/history.md .squad/log/ .squad/orchestration-log/
   git checkout HEAD -- .squad/decisions.md .squad/agents/*/history.md
   ```
### "Orphan branch doesn't exist"
**Cause:** The `squad-state` branch hasn't been created yet.
**Fix:** Create it manually:
```bash
git checkout --orphan squad-state
git rm -rf .
mkdir .squad && echo "# Squad State" > .squad/README.md
git add .squad/README.md && git commit -m "init: squad-state orphan branch"
git checkout main
```
Scribe will auto-create it on the next session if it doesn't exist (via git plumbing: `mktree`, `commit-tree`, `update-ref`).
### "Git notes not found on root commit"
**Cause:** The agent wrote the note to HEAD instead of the root commit.
**Known issue:** Some agents write notes to the current HEAD instead of `$(git rev-list --max-parents=0 HEAD)`. The note still exists on the ref and is readable, but the root-commit anchor pattern isn't being followed precisely.
**Workaround:** The note is still accessible via `git notes --ref=squad/{agent} show {commit-sha}`. The ref itself (`refs/notes/squad/{agent}`) is visible from all branches regardless of which commit the note is on.
### "Config.json doesn't have stateBackend"
**This is fine.** The default is `local` — the current behavior. No config change needed unless you want a different backend.

---
## Multi-User Synchronization
When multiple team members work on the same repo with Squad, the state backend determines how state stays in sync.
### Local backend
Each user has their own `.squad/` files in the working tree. If committed, they merge like any other files — which means **merge conflicts are common** when two people modify decisions or histories simultaneously. This is the main reason teams choose orphan or two-layer backends.
### Orphan backend
The `squad-state` branch is a normal Git branch. Synchronization works like any other branch:
```bash
# Before a squad session — pull latest state
git fetch origin squad-state:squad-state
# After a squad session — push your state changes
git push origin squad-state
```
**Conflict handling:** If two users push to `squad-state` simultaneously, the second push will be rejected (non-fast-forward). Resolution:
```bash
git fetch origin squad-state:squad-state
git checkout squad-state
git merge origin/squad-state   # resolve conflicts, then:
git push origin squad-state
git checkout main
```
In practice, Squad's watch loop handles this automatically — Scribe's commit logic retries on push failure.
> **Tip:** For teams, consider protecting the `squad-state` branch with GitHub branch protection rules that allow force-push from the CI bot but require linear history from humans.
### Two-layer backend
Two-layer uses **both** the orphan branch (same as above) **and** git notes. Notes are per-commit annotations that travel as refs:
```bash
# Fetch notes from the remote
git fetch origin 'refs/notes/*:refs/notes/*'
# Push notes to the remote
git push origin 'refs/notes/*:refs/notes/*'
```
**Why this is team-safe:** Notes are scoped to individual commits — there are no merge conflicts because each commit has its own annotation namespace. The orphan branch stores the aggregated permanent state, and Ralph promotes note data to it after PRs merge.
### Automatic fetch in `squad watch`
When `squad watch` starts, it automatically:
1. Fetches the `squad-state` branch (if orphan or two-layer)
2. Fetches `refs/notes/*` (if two-layer)
3. On each watch cycle, pushes any state changes back
**No manual sync is needed** when using `squad watch`. Manual sync is only needed if you're running one-off squad commands outside of watch mode.
### Git config for automatic notes fetch
To make `git pull` automatically fetch notes, add this to `.git/config` (or use the setup script):
```bash
# One-time setup per clone
git config --add remote.origin.fetch '+refs/notes/*:refs/notes/*'
```
After this, every `git fetch origin` includes notes automatically.

---
## FAQ
### What's the default state backend?
**`local`**. If you don't set `stateBackend` in `.squad/config.json`, Squad stores state as regular files in `.squad/` on your working branch. This is the simplest setup — no extra configuration needed.
### When should I switch away from `local`?
Switch when any of these apply:
- Your PRs are cluttered with `.squad/` file changes
- You lose state when switching branches
- Multiple team members are getting merge conflicts on `.squad/` files
- You want squad state to be invisible in code reviews
### Why would I choose `orphan` over `two-layer`?
**Choose `orphan` when you want simplicity.** It stores all state on a single dedicated branch. Easy to understand, inspect, and debug. One branch, one source of truth.
**Choose `two-layer` when you need commit-scoped context.** Two-layer adds git notes — annotations attached to specific commits. This means:
- A decision made on commit `abc123` stays linked to that commit
- Ralph can decide whether to promote or discard decisions based on whether the PR was merged or rejected
- Research notes on a rejected PR are automatically ignored (not promoted)
**Bottom line:** `orphan` is for teams who just want clean PRs. `two-layer` is for teams who want intelligent state lifecycle management (decisions that survive or die with their PRs).
### Can I use `orphan` and later upgrade to `two-layer`?
Yes. Both use the same `squad-state` orphan branch for permanent state. Switching from `orphan` to `two-layer` simply enables the additional git notes layer. Your existing state is fully preserved.
### What happens if two people run Squad simultaneously?
- **Local backend:** File-level merge conflicts when both push (just like any Git merge conflict).
- **Orphan backend:** The second push to `squad-state` fails with a non-fast-forward error. Squad's watch loop retries automatically. In the worst case, you manually merge the branch.
- **Two-layer backend:** Notes are per-commit, so they never conflict. The orphan branch layer has the same retry behavior as the orphan backend.
### Does the `squad-state` branch show up in my PRs?
No. The `squad-state` branch is an **orphan branch** — it has no common ancestor with your main branch. GitHub doesn't include it in PR diffs. It's completely invisible in code reviews.
### How do I inspect state on the orphan branch?
```bash
# List all state files
git ls-tree --name-only -r squad-state
# Read a specific file
git show squad-state:decisions.md
# View state history
git log --oneline squad-state
```
### Does this work with GitHub Actions / CI?
Yes. If your CI/CD workflow needs to read squad state:
- **Orphan backend:** `git fetch origin squad-state && git show squad-state:<path>`
- **Two-layer:** Same as orphan, plus `git fetch origin 'refs/notes/*:refs/notes/*'` for notes
- **Local backend:** State is on the working branch — just read `.squad/` files directly
### What if I forget to push the `squad-state` branch?
State stays local to your machine. Other team members won't see your latest decisions or agent histories until you push. This is no different from forgetting to push any other branch — Git is distributed, and state only syncs when you push/fetch.
### Can the `squad-state` branch be deleted safely?
**No.** Deleting it loses all permanent squad state (decisions, agent histories, logs). Treat it like your main branch — push it to the remote and don't delete it. You can recover from a local deletion by re-fetching from the remote: `git fetch origin squad-state:squad-state`.


---

## Deploying to containers and Kubernetes?

The backends above are designed for developer machines and single-clone repositories. Container and Kubernetes deployments have different requirements — persistent volumes, multi-replica write safety, and backup/restore procedures.

See **[State Backend Selection](/squad/docs/reference/state-backend-selection/)** for the full decision matrix covering single-pod, multi-pod, PVC configuration, and current limitations.
