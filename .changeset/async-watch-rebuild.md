---
'@bradygaster/squad-cli': patch
---

`squad build --watch` rebuilds no longer block the event loop: the config read, config discovery and generated-file writes now use async fs APIs, and stopping the watcher waits for an in-flight rebuild to finish so nothing is written after `runBuild` resolves. One-shot `squad build` output is unchanged. (#2537)
