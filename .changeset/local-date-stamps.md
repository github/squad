---
"@bradygaster/squad-cli": patch
"@bradygaster/squad-sdk": patch
---

Stamp history entries, decisions, `team.md` and agent files with the local date instead of the UTC date, so evening sessions in the Americas no longer show tomorrow's date. `squad_decide` headings now carry the UTC offset so the repeated hour at a DST fall-back stays distinct, and `squad nap` reads date-only decision headings as local calendar dates when it ages them.
