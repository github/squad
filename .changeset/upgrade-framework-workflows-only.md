---
"@bradygaster/squad-cli": patch
"@bradygaster/squad-sdk": patch
---

`squad upgrade` no longer creates Squad's own CI/release workflows that `squad init` skips. It installs the same framework workflows as `init` and only refreshes other `squad-*.yml` workflows that are already present.
