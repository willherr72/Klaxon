import { nativeInvoke, waybarEnabled } from './native-development';
import type { Schedule } from './overview/queries';

/** Only --waybar opts in. Keep today's start times when leaving the Board, without a second calendar subscription. */
export function createWaybarIndicator() {
  if (!waybarEnabled) return;
  let starts: number[] = [];
  let timer: number | undefined;
  let sent: number | null | undefined;
  let sending = Promise.resolve();

  function advance() {
    window.clearTimeout(timer);
    const now = Date.now();
    const next = starts.find(start => start > now) ?? null;
    if (next !== null) timer = window.setTimeout(advance, next - now);
    if (sent === next) return;
    sent = next;
    // Keep a late write from replacing a newer time or a sign-out.
    sending = sending.then(async () => {
      if (sent !== next) return;
      try {
        await nativeInvoke('linux_waybar', { next });
      } catch {
        if (sent === next) sent = undefined;
      }
    });
  }

  return (events: Schedule['events']) => {
    starts = events.filter(event => !event.allDay && event.availability !== 'free' && Number.isSafeInteger(event.startAt))
      .map(event => event.startAt).sort((a, b) => a - b);
    advance();
  };
}
