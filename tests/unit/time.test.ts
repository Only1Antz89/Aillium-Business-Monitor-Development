/** Europe/London periods: UTC storage, DST changes, month and ISO week boundaries. */
import { describe, expect, it } from 'vitest';
import { dayKeysIn, isoWeek, monthCloseSchedule, nextMonthKey, periodBounds, periodKeyFor, previousMonthKey } from '../../services/shared/time.js';

describe('Europe/London periods', () => {
  it('assigns instants to the London day, not the UTC day', () => {
    // 23:30 UTC on 30 June is 00:30 BST on 1 July.
    expect(periodKeyFor(new Date('2026-06-30T23:30:00Z'), 'day')).toBe('D:2026-07-01');
    expect(periodKeyFor(new Date('2026-06-30T23:30:00Z'), 'month')).toBe('M:2026-07');
    // In winter London is UTC.
    expect(periodKeyFor(new Date('2026-12-31T23:30:00Z'), 'day')).toBe('D:2026-12-31');
  });

  it('handles the spring-forward day (23 hours)', () => {
    const b = periodBounds('D:2026-03-29');
    expect(b.startUtc).toBe('2026-03-29T00:00:00.000Z');
    expect(b.endUtc).toBe('2026-03-29T23:00:00.000Z');
  });

  it('handles the fall-back day (25 hours)', () => {
    const b = periodBounds('D:2026-10-25');
    expect(b.startUtc).toBe('2026-10-24T23:00:00.000Z');
    expect(b.endUtc).toBe('2026-10-26T00:00:00.000Z');
  });

  it('bounds months in London time and stores them in UTC', () => {
    const b = periodBounds('M:2026-07');
    expect(b.startUtc).toBe('2026-06-30T23:00:00.000Z');
    expect(b.endUtc).toBe('2026-07-31T23:00:00.000Z');
    expect(b.timeZone).toBe('Europe/London');
  });

  it('rolls months over the year end', () => {
    expect(nextMonthKey('M:2026-12')).toBe('M:2027-01');
    expect(previousMonthKey('M:2027-01')).toBe('M:2026-12');
  });

  it('uses ISO weeks, including week 53 and weeks that start in the previous year', () => {
    expect(isoWeek(2026, 12, 31)).toEqual({ weekYear: 2026, week: 53 });
    expect(isoWeek(2027, 1, 1)).toEqual({ weekYear: 2026, week: 53 });
    expect(isoWeek(2027, 1, 4)).toEqual({ weekYear: 2027, week: 1 });
    expect(periodKeyFor(new Date('2027-01-01T12:00:00Z'), 'week')).toBe('W:2026-W53');
  });

  it('lists every London day of a month, including DST months', () => {
    expect(dayKeysIn('M:2026-03')).toHaveLength(31);
    expect(dayKeysIn('M:2026-10')).toHaveLength(31);
    expect(dayKeysIn('M:2027-02')).toHaveLength(28);
    expect(dayKeysIn('M:2028-02')).toHaveLength(29);
  });

  it('computes the month-close schedule with deadline and grace in London time', () => {
    const s = monthCloseSchedule('M:2026-11', 3, 2, 6);
    expect(s.monthEndAt).toBe('2026-12-01T00:00:00.000Z');
    expect(s.graceEndsAt).toBe('2026-12-06T23:59:59.000Z');
    expect(new Date(s.closeAt) > new Date(s.graceEndsAt)).toBe(true);
    // Summer: London is UTC+1.
    const summer = monthCloseSchedule('M:2026-06', 3, 2, 6);
    expect(summer.monthEndAt).toBe('2026-06-30T23:00:00.000Z');
  });

  it('rejects malformed keys', () => {
    expect(() => periodBounds('M:2026-13')).toThrow();
    expect(() => periodBounds('2026-01')).toThrow();
  });
});
