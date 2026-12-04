---
'@bradygaster/squad-sdk': minor
---

Add optional `knownAgents` roster support to compiled routers and `compileRoutingRules`. The coordinator now routes explicit mentions to configured agents even when they have no work-type rule, while preserving unknown-mention fallback and coordinator exclusion.
