# Result Persistence

> What survives when an agent finishes and its context is gone.

Agent results from `read_agent` expire within 2–3 minutes, and a compaction or the end of a session removes what the coordinator read. What lasts is what the agent wrote down while it worked.

## What Is Kept

| What | Where | Who writes it |
|------|-------|---------------|
| The work itself | Your repository | The agent |
| What the agent learned | `.squad/agents/{name}/history.md` | The agent |
| Team decisions | `.squad/decisions/inbox/`, then `.squad/decisions.md` | The agent; Scribe merges accepted ones |

On the `orphan` and `two-layer` [state backends](/squad/docs/features/state-backends/), histories and decisions are on the `squad-state` branch instead of in your working tree.

The agent's full response isn't kept. If you need it, ask for it to be written to a file as part of the task.

## When a Response Is Lost

If `read_agent` returns nothing, the coordinator looks at the files: a changed `history.md`, new decision inbox entries, or new output files. If it finds any, it treats the work as done and tells you that the response was lost. If not, it reports that the agent failed, and may run it again.

## Orchestration Logs

Earlier versions wrote one file per agent run to `.squad/orchestration-log/`. Nothing in Squad writes them by default now, and Scribe doesn't either: it only merges decisions. Existing files are left alone until `squad nap` deletes the ones older than 7 days. The format is still in `.squad/templates/orchestration-log.md`, if your team wants to keep such logs itself.

## See Also

- [Compaction Recovery](./compaction-recovery.md) — How Coordinator recovers from context compaction
- [Coordinator Restraint Rules](./coordinator-restraint.md) — How Coordinator avoids over-managing agents
