---
"@bradygaster/squad-sdk": patch
---

The git-notes state layer no longer treats an unreadable notes blob as empty. `GitNotesBackend` read the blob as `{}` when it wasn't a JSON object, so the next write saved only its own key and silently dropped every other entry. That affected the notes layer of `two-layer`, and any direct use of `GitNotesBackend`. It now throws `StateBackendCorruptionError` (exported from the package), names the ref, explains how to restore the last good version from the notes history, and leaves the blob untouched. The error never quotes the note's content, and the circuit breaker counts it as a successful git call, so repeated calls keep showing it. `TwoLayerBackend.readNote` and `promoteNotes` keep their documented behavior for unparseable notes (absent and skipped), but now log a `[two-layer]` warning without the note's content. A test enforces that no catch in `state-backend.ts` swallows an error silently (#1211).
