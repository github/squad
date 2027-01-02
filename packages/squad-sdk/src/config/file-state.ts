/**
 * How a prompt tells an agent that a team's state is in the files of its squad folder, so a disk
 * copy is current: not linked to another team, not externalized, and a backend that resolves to
 * `local` (`external` and `external-stub` fall back to it).
 */
export const FILE_STATE_CONFIG =
  'its config.json, if it has one, sets no `teamRoot` other than ".", no `stateLocation` of "external", and no ' +
  '`stateBackend` other than "local", "worktree", "external" or "external-stub"';
