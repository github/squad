---
"@bradygaster/squad-sdk": patch
"@bradygaster/squad-cli": patch
---

Stop treating an unreadable reviewer-lockout file as an empty one. `squad lockout` now reports the read error and leaves saved lockouts unchanged, and the advisory governance hooks warn that the lockout state is unknown.
