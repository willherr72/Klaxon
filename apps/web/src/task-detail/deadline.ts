import { calendarClock, type CalendarClock } from '../calendar/calendar-clock';
import { deviceTimezone } from '../overview/device-timezone';
import type { Deadline } from './detail-contract';

export function deadlineLabel(at: number, timezone: string) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(at);
}

export function deviceEquivalent(at: number | undefined, timezone: string) {
  if (at === undefined) return '';
  const device = deviceTimezone();
  return device && timezone !== device ? deadlineLabel(at, device) : '';
}

// Draft comparisons run on every keystroke. Reuse the current zone's Intl formatters.
let cached: { timezone: string; clock: CalendarClock } | undefined;
function deadlineClock(timezone: string) {
  if (cached?.timezone !== timezone) cached = { timezone, clock: calendarClock(timezone, { extendedYears: true }) };
  return cached.clock;
}

export function deadlineInput(at: number, timezone: string) {
  return deadlineClock(timezone).minute(at);
}

export function deadlineInstant(time: string, timezone: string, saved?: Deadline) {
  if (!time || !timezone) return undefined;
  const clock = deadlineClock(timezone);
  // Keep hidden seconds on an untouched deadline. A minute edit in a repeated hour keeps its occurrence.
  if (saved?.kind === 'instant' && clock.minute(saved.at) === time) return saved.at;
  const candidates = clock.candidates(time);
  if (candidates.length > 1 && saved?.kind === 'instant') {
    const occurrence = clock.candidates(clock.input(saved.at)).indexOf(saved.at);
    return candidates[occurrence] ?? candidates[0];
  }
  return candidates[0];
}
