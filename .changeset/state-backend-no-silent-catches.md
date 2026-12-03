---
"@bradygaster/squad-sdk": patch
---

The git-notes state layer no longer treats an unreadable notes blob as empty. `GitNotesBackend` read the blob as `{}` when it wasn't a JSON object, so the next write saved only its own key and silently dropped every other entry. That affected the notes layer of `two-layer`, and any direct use of `GitNotesBackend`. It now throws `StateBackendCorruptionError`, which names the ref and how to inspect it, and leaves the blob untouched. The error doesn't count toward the circuit breaker, so repeated calls keep showing it. `TwoLayerBackend.readNote` and `promoteNotes` keep their documented behavior for unparseable notes (absent and skipped) but now log a `[two-layer]` warning. A test enforces that no catch in `state-backend.ts` swallows an error silently (#1211).
