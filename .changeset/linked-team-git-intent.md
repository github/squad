---
"@bradygaster/squad-sdk": patch
"@bradygaster/squad-cli": patch
---

Preserve intentional Git environment overrides for unlinked operations even when the same process previously used that repository as a linked team's state store. Linked operations still ignore repository overrides and fail if the team repository is unavailable.
