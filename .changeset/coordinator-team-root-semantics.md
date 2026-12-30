---
"@bradygaster/squad-cli": patch
"@bradygaster/squad-sdk": patch
---

Coordinator prompt: `TEAM_ROOT` now always means the directory that contains `.squad/`. The Mode-Switch Check probes `{TEAM_ROOT}/.squad/team.md`. The `teamRoot` rule now matches the SDK: the value can be relative to the project root and can name a repo root or a `.squad/` directory, and `"."` means no linked team. The worktree reference finds the nearest `.squad/` before it reads `config.json`, and it falls back to the main checkout before the Mode-Switch Check, which prevents a false Init Mode in worktrees that don't commit `.squad/`.
