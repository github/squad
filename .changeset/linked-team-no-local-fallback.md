---
"@bradygaster/squad-sdk": patch
---

A project linked to a team on the `orphan` or `two-layer` backend now stops with an error when that backend can't be opened, instead of falling back to `local` and splitting the team's state into the project's folder. Other projects still fall back with a warning.
