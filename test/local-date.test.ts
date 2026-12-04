/**
 * Human-facing date stamps use the local date, not UTC (#2457).
 *
 * 2026-11-10T03:30:00Z is the evening of 2026-11-09 in Los Angeles: the UTC date is already
 * "tomorrow" while the user's calendar still says the 9th.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { localDateStamp, localTimestampStamp, localTimestampWithOffset } from '@bradygaster/squad-sdk';
import { serializeHistoryAppend } from '../packages/squad-sdk/src/state/io/history-io.js';

const EVENING_UTC = '2026-11-10T03:30:00Z';

describe('local date stamps (#2457)', () => {
  const originalTz = process.env.TZ;

  beforeEach(() => {
    process.env.TZ = 'America/Los_Angeles';
    vi.useFakeTimers();
    vi.setSystemTime(new Date(EVENING_UTC));
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('localDateStamp returns the local calendar date, not the UTC date', () => {
    expect(new Date().toISOString().slice(0, 10)).toBe('2026-11-10'); // UTC is already the 10th
    expect(localDateStamp()).toBe('2026-11-09');
  });

  it('localDateStamp formats an explicit date with zero-padded month and day', () => {
    expect(localDateStamp(new Date(2026, 0, 5, 12))).toBe('2026-01-05');
  });

  it('localTimestampStamp uses local date and time, matching localDateStamp', () => {
    // 03:30 UTC is 19:30 PST on the previous day
    expect(localTimestampStamp()).toBe('2026-11-09T19-30-00');
    expect(localTimestampStamp().slice(0, 10)).toBe(localDateStamp());
  });

  it('localTimestampWithOffset carries the UTC offset and matches localDateStamp', () => {
    expect(localTimestampWithOffset()).toBe('2026-11-09T19-30-00-0800');
    expect(localTimestampWithOffset().slice(0, 10)).toBe(localDateStamp());
  });

  it('localTimestampWithOffset keeps the repeated DST fall-back hour distinct', () => {
    // 2026-11-01: 01:30 happens twice in Los Angeles (PDT, then PST)
    const first = localTimestampWithOffset(new Date('2026-11-01T08:30:00Z'));
    const second = localTimestampWithOffset(new Date('2026-11-01T09:30:00Z'));
    expect(first).toBe('2026-11-01T01-30-00-0700');
    expect(second).toBe('2026-11-01T01-30-00-0800');
    expect(localTimestampStamp(new Date('2026-11-01T08:30:00Z'))).toBe(localTimestampStamp(new Date('2026-11-01T09:30:00Z')));
  });

  it('history entries are stamped with the local date', () => {
    expect(serializeHistoryAppend('Learnings', 'Learned something.')).toContain('### 2026-11-09\n');
  });
});
