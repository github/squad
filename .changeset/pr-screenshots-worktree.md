---
"@bradygaster/squad-cli": patch
"@bradygaster/squad-sdk": patch
---

Fix the `pr-screenshots` skill so it never touches the user's worktree: images are pushed from a temporary Git worktree to a per-PR `squad-screenshots/pr-<N>` branch instead of an orphan checkout, reset and forced checkout of a shared `screenshots-temp` branch, which could discard staged and unstaged work (#2555).

The procedure also commits on a scratch branch unique to each run, so it never deletes or reuses a local branch it did not create; publishes only regular PNG files from a directory inside the repository; turns off repository hooks for its git commands on the temporary worktree; and creates an owner-only temporary directory in PowerShell on macOS and Linux.
