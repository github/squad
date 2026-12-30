---
"@bradygaster/squad-cli": patch
"@bradygaster/squad-sdk": patch
---

Stop describing Scribe as a session logger. The built-in roster row `squad roster` writes now gives Scribe its charter role, `Decision Merger`, and `squad upgrade` renames the retired `Session Logger` role in an existing `team.md`: only the Role cell of the row named Scribe changes, only when it still says exactly `Session Logger` (any case), and every other byte, including line endings, is kept. `squad upgrade --dry-run` reports the rename without writing it. The economy-mode skill no longer lists Scribe as a logger, and the retired-phrase template guard now matches case-insensitively.
