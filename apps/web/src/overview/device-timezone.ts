import type { ConvexClient } from 'convex/browser';
import { calendarApi, type Preferences } from '../calendar/calendar-contract';

/** The IANA zone this device uses, or undefined when the platform cannot report a valid one. */
export function deviceTimezone() {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!zone) return undefined;
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

/**
 * A workspace without saved planning preferences reads as UTC on every device and in Dot's planning.
 * Given a confirmed preferences read, save this device's timezone once, only while no preferences exist.
 * An explicit choice in Calendar preferences always wins; a failed or rejected save leaves the defaults.
 * Returns whether a save was started.
 */
export function adoptDeviceTimezone(client: ConvexClient, workspaceId: string, value: Preferences, zone = deviceTimezone()) {
  if (!zone || value.publicId !== null || value.revision !== 0 || value.timezone === zone) return false;
  const { workHours, breaks, bufferMinutes, discretionaryMinutes, lockManuallyMovedBlocks } = value;
  void client.mutation(calendarApi.savePreferences, {
    workspaceId, operationId: crypto.randomUUID(), expectedRevision: 0,
    preferences: { timezone: zone, workHours, breaks, bufferMinutes, discretionaryMinutes, lockManuallyMovedBlocks },
  }).catch(() => {});
  return true;
}
