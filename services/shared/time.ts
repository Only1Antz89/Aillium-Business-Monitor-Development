/**
 * Europe/London reporting periods with UTC storage.
 *
 * Business periods are London calendar days, ISO weeks and months. Stored
 * timestamps are UTC. A London day is 23 hours on the last Sunday of March
 * and 25 hours on the last Sunday of October; these helpers handle both.
 */
import type { PeriodGranularity, ReportingPeriod } from '../../contracts/src/common.js';

export const BUSINESS_TIME_ZONE = 'Europe/London';

const partsFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: BUSINESS_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

export function londonParts(instant: Date): LocalParts {
  const parts = Object.fromEntries(partsFormatter.formatToParts(instant).map((p) => [p.type, p.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

/** UTC instant of 00:00 London time on the given calendar date. */
export function londonMidnightUtc(year: number, month: number, day: number): Date {
  const base = Date.UTC(year, month - 1, day);
  // London is UTC+0 or UTC+1, and midnight is never inside a DST gap.
  for (const offsetHours of [0, 1]) {
    const candidate = new Date(base - offsetHours * 3_600_000);
    const p = londonParts(candidate);
    if (p.year === year && p.month === month && p.day === day && p.hour === 0 && p.minute === 0) return candidate;
  }
  throw new Error(`Cannot resolve London midnight for ${year}-${month}-${day}`);
}

/** London local wall-clock time on a date, e.g. 06:00, as a UTC instant. */
export function londonTimeUtc(year: number, month: number, day: number, hour: number, minute = 0): Date {
  const midnight = londonMidnightUtc(year, month, day);
  // Walk forward by wall-clock: add hours then correct for a DST shift.
  const guess = new Date(midnight.getTime() + (hour * 60 + minute) * 60_000);
  const p = londonParts(guess);
  const drift = (p.hour * 60 + p.minute) - (hour * 60 + minute) + (p.day !== day ? 24 * 60 : 0);
  return new Date(guess.getTime() - drift * 60_000);
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

export function toUtcIso(date: Date): string {
  return date.toISOString();
}

function addDays(year: number, month: number, day: number, days: number) {
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** ISO-8601 week of a calendar date. */
export function isoWeek(year: number, month: number, day: number): { weekYear: number; week: number } {
  const date = new Date(Date.UTC(year, month - 1, day));
  const dayNum = (date.getUTCDay() + 6) % 7; // Monday = 0
  date.setUTCDate(date.getUTCDate() - dayNum + 3); // Thursday of this week
  const weekYear = date.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(weekYear, 0, 4));
  const firstDayNum = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDayNum + 3);
  const week = 1 + Math.round((date.getTime() - firstThursday.getTime()) / (7 * 86_400_000));
  return { weekYear, week };
}

function mondayOfIsoWeek(weekYear: number, week: number) {
  const jan4 = new Date(Date.UTC(weekYear, 0, 4));
  const dayNum = (jan4.getUTCDay() + 6) % 7;
  const monday = new Date(Date.UTC(weekYear, 0, 4 - dayNum + (week - 1) * 7));
  return { year: monday.getUTCFullYear(), month: monday.getUTCMonth() + 1, day: monday.getUTCDate() };
}

export function periodKeyFor(instant: Date, granularity: PeriodGranularity): string {
  const p = londonParts(instant);
  if (granularity === 'day') return `D:${p.year}-${pad(p.month)}-${pad(p.day)}`;
  if (granularity === 'month') return `M:${p.year}-${pad(p.month)}`;
  const w = isoWeek(p.year, p.month, p.day);
  return `W:${w.weekYear}-W${pad(w.week)}`;
}

export function parsePeriodKey(key: string): { granularity: PeriodGranularity; year: number; month: number; day: number; week?: number } {
  let m = /^D:(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (m) return { granularity: 'day', year: +m[1], month: +m[2], day: +m[3] };
  m = /^M:(\d{4})-(\d{2})$/.exec(key);
  if (m) {
    if (+m[2] < 1 || +m[2] > 12) throw new Error(`Invalid month in ${key}`);
    return { granularity: 'month', year: +m[1], month: +m[2], day: 1 };
  }
  m = /^W:(\d{4})-W(\d{2})$/.exec(key);
  if (m) {
    const monday = mondayOfIsoWeek(+m[1], +m[2]);
    if (isoWeek(monday.year, monday.month, monday.day).week !== +m[2]) throw new Error(`Invalid ISO week in ${key}`);
    return { granularity: 'week', ...monday, week: +m[2] };
  }
  throw new Error(`Invalid period key ${key}`);
}

/** Inclusive start and exclusive end of a London period, in UTC. */
export function periodBounds(key: string): ReportingPeriod {
  const p = parsePeriodKey(key);
  let start: Date;
  let end: Date;
  if (p.granularity === 'day') {
    start = londonMidnightUtc(p.year, p.month, p.day);
    const next = addDays(p.year, p.month, p.day, 1);
    end = londonMidnightUtc(next.year, next.month, next.day);
  } else if (p.granularity === 'week') {
    start = londonMidnightUtc(p.year, p.month, p.day);
    const next = addDays(p.year, p.month, p.day, 7);
    end = londonMidnightUtc(next.year, next.month, next.day);
  } else {
    start = londonMidnightUtc(p.year, p.month, 1);
    const nextMonth = p.month === 12 ? { year: p.year + 1, month: 1 } : { year: p.year, month: p.month + 1 };
    end = londonMidnightUtc(nextMonth.year, nextMonth.month, 1);
  }
  return { key, granularity: p.granularity, startUtc: toUtcIso(start), endUtc: toUtcIso(end), timeZone: 'Europe/London' };
}

/** The London month containing an instant, e.g. "2026-12". */
export function monthOf(instant: Date): string {
  const p = londonParts(instant);
  return `${p.year}-${pad(p.month)}`;
}

/** The month before a `M:YYYY-MM` key. */
export function previousMonthKey(key: string): string {
  const p = parsePeriodKey(key);
  if (p.granularity !== 'month') throw new Error('Month key required');
  const year = p.month === 1 ? p.year - 1 : p.year;
  const month = p.month === 1 ? 12 : p.month - 1;
  return `M:${year}-${pad(month)}`;
}

export function nextMonthKey(key: string): string {
  const p = parsePeriodKey(key);
  if (p.granularity !== 'month') throw new Error('Month key required');
  const year = p.month === 12 ? p.year + 1 : p.year;
  const month = p.month === 12 ? 1 : p.month + 1;
  return `M:${year}-${pad(month)}`;
}

/** Day keys covered by a period, in order (London calendar days). */
export function dayKeysIn(key: string): string[] {
  const bounds = periodBounds(key);
  const out: string[] = [];
  let cursor = new Date(bounds.startUtc);
  const end = new Date(bounds.endUtc).getTime();
  while (cursor.getTime() < end) {
    const dayKey = periodKeyFor(cursor, 'day');
    out.push(dayKey);
    cursor = new Date(periodBounds(dayKey).endUtc);
  }
  return out;
}

/** Month-end schedule: submission deadline and grace end, both 23:59:59 London. */
export function monthCloseSchedule(monthKey: string, deadlineDaysAfterMonthEnd: number, graceDays: number, closeHourLocal: number) {
  const bounds = periodBounds(monthKey);
  const end = new Date(bounds.endUtc); // London midnight starting the next month
  const firstOfNext = londonParts(end);
  const deadlineDay = addDays(firstOfNext.year, firstOfNext.month, firstOfNext.day, deadlineDaysAfterMonthEnd);
  const graceDay = addDays(deadlineDay.year, deadlineDay.month, deadlineDay.day, graceDays);
  const deadlineAt = londonMidnightUtc(...(Object.values(addDays(deadlineDay.year, deadlineDay.month, deadlineDay.day, 1)) as [number, number, number]));
  const graceEndsAt = londonMidnightUtc(...(Object.values(addDays(graceDay.year, graceDay.month, graceDay.day, 1)) as [number, number, number]));
  const closeAt = londonTimeUtc(...(Object.values(addDays(graceDay.year, graceDay.month, graceDay.day, 1)) as [number, number, number]), closeHourLocal);
  return {
    monthEndAt: toUtcIso(end),
    deadlineAt: toUtcIso(new Date(deadlineAt.getTime() - 1000)),
    graceEndsAt: toUtcIso(new Date(graceEndsAt.getTime() - 1000)),
    closeAt: toUtcIso(closeAt),
  };
}

export function nowUtcIso(clock: () => Date = () => new Date()): string {
  return clock().toISOString();
}

/** Human UK date for messages, e.g. 8 December 2026. */
export function ukDate(instant: Date): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: BUSINESS_TIME_ZONE, day: 'numeric', month: 'long', year: 'numeric' }).format(instant);
}
