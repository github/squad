---
"@bradygaster/squad-cli": patch
"@bradygaster/squad-sdk": patch
---

Stop shipping the unused `casting/Futurama.json` custom-universe pool in Squad templates. New projects no longer receive `.squad/templates/casting/`, and `squad upgrade` leaves an existing copy in place (#1972).
