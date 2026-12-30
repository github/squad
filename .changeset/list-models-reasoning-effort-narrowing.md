---
"@bradygaster/squad-sdk": patch
---

`SquadClient.listModels()` now narrows the runtime's reasoning-effort values to Squad's supported levels (`low`, `medium`, `high`, `xhigh`, `max`). `@github/copilot-sdk` 1.0.34 reports them as plain strings, so unrecognized levels are dropped from `supportedReasoningEfforts` and an unrecognized `defaultReasoningEffort` becomes `undefined`. Supported values pass through unchanged.
