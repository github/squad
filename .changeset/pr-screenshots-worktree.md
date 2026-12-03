---
"@bradygaster/squad-cli": patch
"@bradygaster/squad-sdk": patch
---

Fix the `pr-screenshots` skill so it never touches the user's worktree: images are pushed from a temporary Git worktree to a per-PR `squad-screenshots/pr-<N>` branch instead of an orphan checkout, reset and forced checkout of a shared `screenshots-temp` branch, which could discard staged and unstaged work (#2555).
