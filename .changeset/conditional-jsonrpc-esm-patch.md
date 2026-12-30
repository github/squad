---
"@bradygaster/squad-cli": patch
---

The vscode-jsonrpc ESM import patch (postinstall and `squad upgrade`) now checks which vscode-jsonrpc copy `@github/copilot-sdk` resolves before it rewrites `session.js`. With `@github/copilot-sdk` 1.0.29 and later, which nest vscode-jsonrpc 10, the CLI keeps the extensionless `vscode-jsonrpc/node` import and undoes an earlier `.js` rewrite, so the Copilot adapter no longer fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`. The patch adds an `exports` map only to vscode-jsonrpc copies that have none (8.x), including copies nested under copilot-sdk, and no longer replaces shipped 9.x/10.x maps. `squad doctor` and the runtime resolver hook follow the same rule.
