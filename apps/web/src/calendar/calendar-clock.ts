import type { Interval } from './calendar-contract';

export const minuteMs = 60_000;
export const hourMs = 60 * minuteMs;
const dayMs = 24 * hourMs;
export const hourHeight = 52;

export function validDate(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000-')) return false;
  const at = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === date;
}

export function addDays(date: string, days: number) {
  if (!validDate(date)) return '';
  const result = new Date(Date.parse(`${date}T00:00:00Z`) + days * dayMs).toISOString().split('T')[0];
  return validDate(result) ? result : '';
}

export function weekStart(date: string) {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, -((weekday + 6) % 7)) || date;
}

const dayLabel = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });
export const labelDate = (date: string) => dayLabel.format(Date.parse(`${date}T00:00:00Z`));

export function calendarClock(timezone: string, { extendedYears = false } = {}) {
  const fields = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, calendar: 'iso8601', numberingSystem: 'latn', hourCycle: 'h23',
    era: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const label = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  const hourLabel = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit' });
  const wholeHourLabel = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric' });

  function wall(instant: number) {
    const parts = Object.fromEntries(fields.formatToParts(instant).map(({ type, value }) => [type, value]));
    // Timed task deadlines can also fall outside the four-digit calendar.
    const year = parts.era === 'BC' ? 1 - Number(parts.year) : Number(parts.year);
    const isoYear = year >= 0 && year <= 9999 ? String(year).padStart(4, '0')
      : (year < 0 ? '-' : '+') + String(Math.abs(year)).padStart(6, '0');
    return `${isoYear}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
  }

  function wallAt(instant: number) { return Date.parse(`${wall(instant)}Z`); }

  function samples(local: string) {
    if (!/^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?$/.test(local)) return undefined;
    if (!extendedYears && !validDate(local.slice(0, 10))) return undefined;
    const timestamp = Date.parse(`${local}Z`);
    if (!Number.isFinite(timestamp) || (extendedYears && !new Date(timestamp).toISOString().startsWith(local.split('T')[0] + 'T'))) return undefined;
    const whole = Math.floor(timestamp / 1000) * 1000;
    const candidates = [-36, -12, 0, 12, 36].map(hours => {
      const probe = whole + hours * hourMs;
      return Math.abs(probe) <= 8.64e15 ? whole - (wallAt(probe) - probe) : NaN;
    }).filter(candidate => Math.abs(candidate) <= 8.64e15);
    const exact = [...new Set(candidates.filter(candidate => wallAt(candidate) === whole))]
      .sort((a, b) => a - b).map(candidate => candidate + timestamp - whole);
    return { whole, candidates, exact };
  }

  function resolve(local: string, clampGap = false) {
    const result = samples(local);
    if (!result) return undefined;
    const { whole, candidates, exact } = result;
    if (exact.length) return exact[0];
    if (!clampGap) return undefined;
    let before = Math.max(...candidates.filter(candidate => wallAt(candidate) < whole));
    let after = Math.min(...candidates.filter(candidate => wallAt(candidate) > whole));
    if (!Number.isFinite(before) || !Number.isFinite(after) || before >= after) return undefined;
    while (after - before > 1000) {
      const probe = Math.floor((before + (after - before) / 2) / 1000) * 1000;
      if (wallAt(probe) < whole) before = probe;
      else after = probe;
    }
    return after;
  }

  function input(instant: number) {
    const value = wall(instant);
    const milliseconds = new Date(instant).getUTCMilliseconds();
    if (milliseconds) return `${value}.${String(milliseconds).padStart(3, '0').replace(/0+$/, '')}`;
    return value.endsWith(':00') ? value.slice(0, -3) : value;
  }

  function intervalLabel({ startAt, endAt }: Interval, includeDate = false) {
    const start = wall(startAt).slice(0, 10);
    const end = wall(endAt).slice(0, 10);
    const crossesYear = start.slice(0, 4) !== end.slice(0, 4);
    const dated = (date: string, instant: number) =>
      labelDate(date) + (crossesYear ? ', ' + date.slice(0, 4) : '') + ', ' + label.format(instant);
    const first = includeDate || start !== end ? dated(start, startAt) : label.format(startAt);
    const last = start !== end ? dated(end, endAt) : label.format(endAt);
    return first + '–' + last;
  }

  return {
    date: (instant: number) => wall(instant).slice(0, 10),
    minute: (instant: number) => wall(instant).slice(0, -3),
    midnight: (date: string) => resolve(`${date}T00:00`, true),
    label: (instant: number) => label.format(instant),
    /** "9 AM" on the hour; zones with a half-hour offset keep their minutes ("9:30 AM"). */
    hourLabel: (instant: number) => (wall(instant).slice(14, 16) === '00' ? wholeHourLabel : hourLabel).format(instant),
    candidates: (local: string) => samples(local)?.exact ?? [], resolve, input, intervalLabel,
  };
}

export type CalendarClock = ReturnType<typeof calendarClock>;

/** "9:30 am CDT" for "9:30 AM CDT": the planner writes clock times with a small am and pm. */
export function smallPeriod(text: string) {
  return text.replace(/\b[AP]M\b/g, period => period.toLowerCase());
}

export function overlaps(a: Interval, b: Interval) {
  return a.startAt < b.endAt && b.startAt < a.endAt;
}

export function height(milliseconds: number) { return milliseconds / hourMs * hourHeight; }
