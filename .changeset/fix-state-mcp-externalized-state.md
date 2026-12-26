---
"@bradygaster/squad-cli": patch
"@bradygaster/squad-sdk": patch
---

Resolve externalized state directories (`stateLocation: "external"`) in the `squad_state` MCP bridge, `squad memory` CLI, and MCP backend so `squad doctor` bridge checks and runtime state tools operate on the externalized directory after `squad externalize`.
