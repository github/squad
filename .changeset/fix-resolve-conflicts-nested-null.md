---
"@bradygaster/squad-sdk": patch
---

Fix `resolveConflicts` with `use-incoming` losing nested objects when replacing primitives, throwing on null intermediate values, and traversing unsafe `__proto__` path segments. `merge` now preserves existing values and null, primitive, and array ancestors when applying added conflicts.

`detectConflicts` now reports empty objects, classifies object-to-empty-object replacements as `modified`, and coalesces removals of omitted subtrees into a single conflict at the shallowest absent container. Omitted required empty-object containers and the `agents` and `routing.rules` arrays (empty or populated) are no longer reported as removed.
