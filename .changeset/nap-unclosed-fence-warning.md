---
"@bradygaster/squad-sdk": patch
"@bradygaster/squad-cli": patch
---

`squad nap` warns when `decisions.md` or `decisions-archive.md` has a code fence that is never closed, with its line number. Entries after such a fence aren't recognized, so they are archived or kept together with the entry that holds it. The SDK exports `findUnclosedFenceLine`.
