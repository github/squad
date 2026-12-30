---
"@bradygaster/squad-cli": patch
---

`squad dashboard`: several starts that find the lock of a crashed start no longer leave two dashboards running. On Windows, a start that hits another start's pending removal of the lock now waits instead of failing with `EPERM`.
