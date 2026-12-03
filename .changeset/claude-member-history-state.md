---
"@bradygaster/squad-sdk": patch
---

Claude Code member subagents now read their history with `squad_state_read` (key `agents/<id>/history.md`) when they can call it, and fall back to the file otherwise. On `orphan` and `two-layer` the working-tree `history.md` is a git-ignored seed from `squad cast` (or absent in a fresh clone or after migration), while learnings land on the `squad-state` branch, so members were reading a stale or missing history. On `local`, the tool reads the same file (#2577). Members also pass the spawn prompt's TEAM ROOT as the new optional `teamRoot` argument of `squad_state_read`, which then fails instead of returning another checkout's history when the state server was started for a different team. Worktrees of one repository on a git backend share the state refs, so for them the read still succeeds.
