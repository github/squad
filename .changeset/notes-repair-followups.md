---
"@bradygaster/squad-sdk": patch
---

Reading the git-notes copy of `two-layer` state makes one Git call less: Squad now asks whether the `squad-state` branch exists only when it has to report damaged notes. The repair script in the state backends guide leaves out and lists files that aren't UTF-8 text, instead of copying them into the note mangled. The guide also explains what `createIfAbsent` reports while the notes are damaged.
