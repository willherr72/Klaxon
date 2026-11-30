import { validateWindow } from "../integrationSync";
import { readBoundedJson } from "./agentHttp";
import { graphDeltaEndpoint, initialGraphView } from "./outlookDelta";
import type { ReadOutlookDelta } from "./outlookDeltaPoll";

const maxPageBytes = 1_048_576;
const maxErrorBytes = 8_192;

// The poll binds the calendar and any primary-calendar alias to the authorized
// account. This transport independently restricts where it will put the bearer.
function calendarDeltaUrl(raw: string) {
  const { url, linkedCalendar, token } = graphDeltaEndpoint(raw);
  if (url.href !== raw) return false;
  if (token) return true;
  if (!linkedCalendar) return false;
  const window = { startAt: Date.parse(url.searchParams.get("startDateTime") ?? ""),
    endAt: Date.parse(url.searchParams.get("endDateTime") ?? "") };
  validateWindow(window);
  return initialGraphView(linkedCalendar, window) === raw;
}

function retryDelay(header: string | null) {
  if (!header) return undefined;
  const now = Date.now();
  if (/^\d+$/.test(header)) {
    // Even a delay beyond the automatic budget must continue to block retries.
    return Math.min(Number(header) * 1_000, 8.64e15 - now);
  }
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*[, ]/.test(header)) return undefined;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

function jsonResponse(response: Response) {
  return response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() === "application/json";
}

export function outlookHttpReader(send: (request: Request) => Promise<Response>): ReadOutlookDelta {
  return async (request, accessToken) => {
    let response: Response | undefined;
    try {
      if (request.method !== "GET" || request.redirect !== "error" || !calendarDeltaUrl(request.url)) {
        throw Error("Invalid Outlook request");
      }
      response = await send(new Request(request.url, { method: "GET", redirect: "error", credentials: "omit",
        signal: AbortSignal.timeout(15_000), headers: { Accept: "application/json",
          Prefer: "odata.maxpagesize=50", Authorization: "Bearer " + accessToken } }));
      if (response.redirected) throw Error("Unexpected Outlook redirect");
      const status = response.status;
      if (status === 200) {
        if (!jsonResponse(response)) throw Error("Expected Outlook JSON");
        return { kind: "page", graphPage: await readBoundedJson(response, maxPageBytes) };
      }
      if (status === 429) {
        const retryAfterMs = retryDelay(response.headers.get("retry-after"));
        return { kind: "error", status, ...(retryAfterMs !== undefined && { retryAfterMs }) };
      }
      if (status === 410 && jsonResponse(response)) {
        let body: unknown;
        try { body = await readBoundedJson(response, maxErrorBytes); } catch { return { kind: "error", status }; }
        if (body && typeof body === "object" && "error" in body && body.error && typeof body.error === "object" &&
            "code" in body.error && typeof body.error.code === "string" && body.error.code.toLowerCase() === "syncstatenotfound") {
          return { kind: "error", status, code: "syncStateNotFound" };
        }
      }
      return { kind: "error", status };
    } catch {
      // Fetch and parse errors can include headers, opaque cursors or response text.
      throw Error("Outlook calendar read failed");
    } finally {
      void response?.body?.cancel().catch(() => undefined);
    }
  };
}
