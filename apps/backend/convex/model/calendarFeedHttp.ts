/** Reading a calendar feed's text. Google serves the whole calendar, so the body is capped. */

export const maxFeedBytes = 20 * 1024 * 1024;
const headerBytes = 64 * 1024;

export type FeedRead =
  | { kind: "text"; text: string }
  | { kind: "not_found" | "rejected" | "too_large" | "not_calendar" | "transient" };

/**
 * GETs the feed. `headerOnly` stops after the first 64 KB, enough to confirm the calendar and read its name.
 * Redirects are not followed: Google and Outlook serve the feed from the address itself.
 */
export async function readFeed(url: string, { headerOnly = false, send = fetch }: { headerOnly?: boolean; send?: typeof fetch } = {}): Promise<FeedRead> {
  let response: Response | undefined;
  try {
    response = await send(url, { method: "GET", redirect: "manual", credentials: "omit",
      headers: { Accept: "text/calendar", "User-Agent": "Klaxon" }, signal: AbortSignal.timeout(30_000) });
    if (response.status === 404 || response.status === 410) return { kind: "not_found" };
    if (response.status === 401 || response.status === 403) return { kind: "rejected" };
    // Outlook answers an unknown or unpublished calendar with a redirect to its error page.
    const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") ?? "" : "";
    if (/\/errorFE\.aspx/i.test(location)) return { kind: /httpCode=(?:404|410)\b/i.test(location) ? "not_found" : "rejected" };
    if (response.status !== 200 || !response.body) return { kind: "transient" };
    const limit = headerOnly ? headerBytes : maxFeedBytes;
    const length = Number(response.headers.get("content-length") ?? NaN);
    if (!headerOnly && Number.isFinite(length) && length > maxFeedBytes) return { kind: "too_large" };
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
      if (total >= limit) {
        if (!headerOnly) return { kind: "too_large" };
        break;
      }
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const text = new TextDecoder().decode(bytes);
    if (!/^﻿?BEGIN:VCALENDAR/i.test(text.trimStart())) return { kind: "not_calendar" };
    return { kind: "text", text };
  } catch {
    return { kind: "transient" };
  } finally {
    void response?.body?.cancel().catch(() => undefined);
  }
}
