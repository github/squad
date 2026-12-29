---
"@bradygaster/squad-cli": patch
---

Fix `squad doctor` reporting the squad_state bridge as unreachable on Windows when it is configured with `npx` or another `.cmd` command. The probe now quotes the command line the way `cmd.exe` expects, so the command starts and its arguments arrive unchanged.
