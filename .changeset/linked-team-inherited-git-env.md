---
"@bradygaster/squad-sdk": patch
"@bradygaster/squad-cli": patch
---

A linked team's state stays in the team repo when Squad runs inside a Git hook. Git exports `GIT_DIR`, `GIT_INDEX_FILE` and similar variables to hooks, and obeys them over the working directory, so state writes, `squad sync` and `squad notes promote` for a linked project could go to the project's repository instead. Git commands in a linked team's repository now ignore those variables, and fail if that repository is gone. Projects without a linked team aren't affected. Git configuration, identity and SSH settings from the environment still apply.
