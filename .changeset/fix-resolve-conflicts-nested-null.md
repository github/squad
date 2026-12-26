---
"@bradygaster/squad-sdk": patch
---

Fix `resolveConflicts` with `use-incoming` losing nested objects when replacing primitives, throwing on null intermediate values, traversing unsafe `__proto__` path segments, and rewriting values via ambiguous literal dotted keys. `merge` now preserves existing values and null, primitive, and array ancestors when applying added conflicts.

Note: Keys whose property name contains a literal dot (e.g., `editor.fontSize`) are skipped in `detectConflicts` and `resolveConflicts` even when there is no ambiguity with a sibling key.

**Breaking Change (`detectConflicts`):** `detectConflicts` now reports empty objects, classifies object-to-empty-object replacements as `modified`, and coalesces removals of omitted subtrees into a single parent `removed` conflict instead of emitting individual leaf `removed` conflicts. Omitted required empty-object containers and the `agents` and `routing.rules` arrays (empty or populated) are no longer reported as removed.
