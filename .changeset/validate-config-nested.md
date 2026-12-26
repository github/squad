---
"@bradygaster/squad-sdk": patch
---

`validateConfig` from `@bradygaster/squad-sdk/config` now checks every field declared by `SquadConfig`, including agent entries, routing rules, model tiers and enum values. Configurations that don't match the type, such as one without `models.defaultTier` or `models.tiers`, used to pass and now return `false`. Use `defineConfig` to fill in defaults first.
