import { expect, test, vi } from "vitest";
import { readDeltaPage, type ReadOutlookDelta } from "../convex/model/outlookDeltaPoll";
import { outlookHttpReader } from "../convex/model/outlookHttp";

const endpoint = "https://graph.microsoft.com/v1.0/me/calendars/a%2Bb/calendarView/delta";
const initial = endpoint + "()?startDateTime=2028-01-01T00%3A00%3A00.000Z&endDateTime=2028-01-02T00%3A00%3A00.000Z";
const cursor = endpoint + "?%24skiptoken=a%2B%2FC%3D";
const primary = "https://graph.microsoft.com/v1.0/me/calendarview/delta/?%24deltatoken=primary%2B";
const inert = "inert-fixture-token";
const page = { value: [], "@odata.deltaLink": primary };
const request = (url: string): Parameters<ReadOutlookDelta>[0] =>
  ({ method: "GET", url, headers: { Prefer: "odata.maxpagesize=50" }, redirect: "error" });

test.each([initial, cursor, primary, endpoint + "()?%24skipToken=mIxED%2b%2F",
  primary.replace("delta/", "delta()").replace("deltatoken", "deltaToken")])("reads one Graph JSON page with fixed headers and the exact URL %s", async url => {
  const send = vi.fn(async (_request: Request) => Response.json(page));
  const response = await outlookHttpReader(send)(request(url), inert);
  expect(response).toEqual({ kind: "page", graphPage: page });
  expect(send).toHaveBeenCalledTimes(1);
  const [sent] = send.mock.calls[0];
  expect(sent).toBeInstanceOf(Request);
  expect(sent.url).toBe(url);
  expect(sent.method).toBe("GET");
  expect(sent.redirect).toBe("error");
  expect(sent.signal.aborted).toBe(false);
  expect(sent.credentials).toBe("omit");
  expect(sent.body).toBeNull();
  expect(Object.fromEntries(sent.headers)).toEqual({
    accept: "application/json", authorization: "Bearer " + inert, prefer: "odata.maxpagesize=50",
  });
});

test("only the fixed Graph calendar delta routes and bounded initial dates reach Fetch", async () => {
  const send = vi.fn(async (_request: Request) => Response.json(page));
  const read = outlookHttpReader(send);
  for (const invalid of [cursor.replace("https:", "http:"), cursor.replace(".com/", ".invalid/"),
    cursor.replace("/me/", "/users/"), cursor.replace("/v1.0/", "/other/../v1.0/"), cursor.replace("a%2Bb", "%2e%2e"),
    cursor.replace(".com/", ".com:443/"), cursor + "#fragment", cursor + "&$select=body", cursor + "&$skiptoken=second",
    primary.replace("deltatoken", "filter"), primary + "&$deltaToken=other", cursor.replace("delta?", "delta(x)?"),
    initial.replace("2028-01-02", "2030-01-02"), initial.replace("2028-01-02", "2027-12-30")]) {
    expect(await readDeltaPage(read, invalid, inert)).toBeNull();
  }
  expect(send).not.toHaveBeenCalled();
});

test("returns only recognized Graph error information and drops error text and headers", async () => {
  const get = async (status: number, code: string, headers?: HeadersInit) =>
    outlookHttpReader(async () => Response.json({ error: { code, message: "private-message", innerError: { token: inert } } },
      { status, headers }))(request(cursor), inert);
  expect(await get(410, "SyncStateNotFound")).toEqual({ kind: "error", status: 410, code: "syncStateNotFound" });
  expect(await get(410, inert)).toEqual({ kind: "error", status: 410 });
  expect(await get(401, inert)).toEqual({ kind: "error", status: 401 });
  expect(await get(429, inert, { "retry-after": "90001" })).toEqual({ kind: "error", status: 429, retryAfterMs: 90_001_000 });
  expect(await get(429, inert, { "retry-after": "invalid" })).toEqual({ kind: "error", status: 429 });
  const now = Date.parse("2028-03-12T05:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    expect(await get(429, inert, { "retry-after": new Date(now + 90_000).toUTCString() }))
      .toEqual({ kind: "error", status: 429, retryAfterMs: 90_000 });
  } finally { clock.mockRestore(); }
});

test("discards redirects, partial HTTP success, malformed JSON, and provider transport exceptions", async () => {
  const fail = (response: () => Promise<Response>) => readDeltaPage(outlookHttpReader(response), cursor, inert);
  expect(await fail(async () => Response.redirect("https://example.invalid/private"))).toEqual({ kind: "error", status: 302 });
  expect(await fail(async () => Response.json(page, { status: 206 }))).toEqual({ kind: "error", status: 206 });
  expect(await fail(async () => new Response("{", { headers: { "content-type": "application/json" } }))).toBeNull();
  expect(await fail(async () => new Response(JSON.stringify(page), { headers: { "content-type": "text/html" } }))).toBeNull();
  expect(await fail(async () => { throw Error(inert); })).toBeNull();
  await expect(outlookHttpReader(async () => { throw Error(inert); })(request(cursor), inert))
    .rejects.toThrow(/^Outlook calendar read failed$/);
});

test("accepts a complete 1 MiB Graph page at the limit and skips irrelevant error bodies", async () => {
  const prefix = '{"value":[],"padding":"', suffix = '"}';
  const padded = prefix + " ".repeat(1_048_576 - prefix.length - suffix.length) + suffix;
  const read = outlookHttpReader(async () => new Response(padded, { headers: { "content-type": "application/json; odata.metadata=minimal" } }));
  expect(await read(request(cursor), inert)).toMatchObject({ kind: "page", graphPage: { value: [] } });
  const cancel = vi.fn();
  const pull = vi.fn();
  const response = new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), { status: 401 });
  expect(await outlookHttpReader(async () => response)(request(cursor), inert)).toEqual({ kind: "error", status: 401 });
  expect(pull).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledOnce();
});

test.each([[200, 1_048_576], [410, 8_192]])("bounds decoded bytes and cancels unread data for status %i", async (status, limit) => {
  for (const declared of [true, false]) {
    const cancel = vi.fn();
    const padding = new Uint8Array(limit + 1);
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(padding); }, cancel });
    const headers = new Headers({ "content-type": "application/json" });
    if (declared) headers.set("content-length", String(limit + 1));
    const value = await readDeltaPage(outlookHttpReader(async () => new Response(body, { status, headers })), cursor, inert);
    expect(value).toEqual(status === 410 ? { kind: "error", status: 410 } : null);
    expect(cancel).toHaveBeenCalledTimes(1);
  }
});
