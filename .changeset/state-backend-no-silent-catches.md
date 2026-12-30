---
"@bradygaster/squad-sdk": patch
---

Damaged git-notes state is no longer read as empty, which let the next write drop every other entry (#1211). `GitNotesBackend`, and the notes layer of `two-layer`, now throw `StateBackendCorruptionError` and leave the notes untouched. The error names the ref and points to a repair script in the state backends guide. State backends opened on a subdirectory of the repository also see all stored state now, instead of an empty tree. `readNote` and `promoteNotes` warn about notes they can't parse.
