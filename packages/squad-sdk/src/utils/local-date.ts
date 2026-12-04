/**
 * Format a date as `YYYY-MM-DD` in the machine's local time zone.
 *
 * Use this for human-facing stamps (history entries, decisions, team files) so they show the
 * date the user sees. `toISOString()` is UTC, which is already "tomorrow" on a US evening.
 */
export function localDateStamp(date: Date = new Date()): string {
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Format a date as `YYYY-MM-DDTHH-mm-ss` in the machine's local time zone.
 *
 * Same shape as `toISOString().replace(/[:.]/g, '-').slice(0, 19)` but in local time, so the
 * date part agrees with `localDateStamp()` (used for history entries).
 */
export function localTimestampStamp(date: Date = new Date()): string {
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join('-');
  return `${localDateStamp(date)}T${time}`;
}

/**
 * Format a date as `YYYY-MM-DDTHH-mm-ss+HHMM` in the machine's local time zone, with the UTC offset.
 *
 * Use this where two stamps must stay distinct even when the local clock repeats an hour
 * (DST fall-back): the same wall-clock time at different offsets maps to different strings.
 * The date prefix still agrees with `localDateStamp()`.
 */
export function localTimestampWithOffset(date: Date = new Date()): string {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const offset = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}${String(abs % 60).padStart(2, '0')}`;
  return `${localTimestampStamp(date)}${offset}`;
}
