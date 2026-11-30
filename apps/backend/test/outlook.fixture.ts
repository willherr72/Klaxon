"use node";

import { defineOutlookDeltaPoll } from "../convex/model/outlookDeltaPoll";
import { outlookHttpReader } from "../convex/model/outlookHttp";
import { defineOutlookRecoveryPoll } from "../convex/model/outlookRecoveryPoll";

// Registered only in the disposable planner walkthrough.
const path = "https://graph.microsoft.com/v1.0/me/calendars/fixture-calendar/calendarView/delta";
const next = path + "?$skiptoken=replacement-page";
const terminal = path + "?$deltatoken=replacement-round";
const cadencePath = "https://graph.microsoft.com/v1.0/me/calendars/cadence-calendar/calendarView/delta";
const emptyWeek = cadencePath + "()?%24deltaToken=confirmed-empty-week%2B%2F%3D";

const reader = outlookHttpReader(async request => {
  const graphPort = process.env.KLAXON_FIXTURE_OUTLOOK_GRAPH_PORT;
  if (graphPort) {
    if (!/^[1-9][0-9]{3,4}$/.test(graphPort) || Number(graphPort) > 65535) throw Error("Invalid fixture port");
    const {pathname, search} = new URL(request.url);
    const bearer = request.headers.get("authorization");
    const generation = bearer === "Bearer " + process.env.KLAXON_FIXTURE_OUTLOOK_FIRST_TOKEN ? "first"
      : bearer === "Bearer " + process.env.KLAXON_FIXTURE_OUTLOOK_SECOND_TOKEN ? "second" : "unknown";
    // Forward only the grant generation and the requested fixture path. The harness
    // observes every attempted Graph read in its own process, across action invocations.
    return fetch("http://127.0.0.1:" + graphPort + pathname + search, {method: request.method,
      headers: {"x-fixture-generation": generation}, redirect: "error", signal: request.signal});
  }
  const originalGrant = request.headers.get("authorization") === "Bearer inert-local-provider-fixture";
  const newGrant = request.headers.get("authorization") === "Bearer inert-local-reauthorized-fixture";
  if (request.headers.get("prefer") !== "odata.maxpagesize=50" || request.method !== "GET" || request.redirect !== "error") {
    throw Error("Unexpected fixture request");
  }
  if (process.env.KLAXON_FIXTURE_OUTLOOK_REAUTHORIZATION === "yes") {
    if (request.url === cadencePath + "?$deltatoken=cadence-round" && originalGrant) {
      return Response.json({ value: [{ id: "cadence-event", "@removed": { reason: "deleted" },
        lastModifiedDateTime: new Date().toISOString() }], "@odata.deltaLink": emptyWeek });
    }
    if (request.url === emptyWeek && originalGrant) return new Response(null, { status: 401 });
    if (request.url === emptyWeek && newGrant) {
      return Response.json({ value: [], "@odata.deltaLink": cadencePath + "?$deltatoken=reauthorized-week" });
    }
    throw Error("Unexpected request in reauthorization fixture");
  }
  if (!originalGrant) throw Error("Unexpected fixture grant");
  if (request.url === path + "?$deltatoken=4") {
    return Response.json({ error: { code: "syncStateNotFound" } }, { status: 410 });
  }
  if (request.url === cadencePath + "?$deltatoken=cadence-round") {
    if (process.env.KLAXON_FIXTURE_RESUME_OUTLOOK_DELTA !== "yes") {
      return new Response(null, { status: 429, headers: { "Retry-After": "31" } });
    }
    return Response.json({ value: [], "@odata.nextLink": cadencePath + "?$skiptoken=resumed-page" });
  }
  if (request.url === cadencePath + "?$skiptoken=resumed-page") {
    return Response.json({ value: [], "@odata.deltaLink": cadencePath + "?$deltatoken=resumed-round" });
  }
  if (request.url === cadencePath + "?$deltatoken=resumed-round") {
    return Response.json({ value: [], "@odata.deltaLink": cadencePath + "?$deltatoken=after-pause" });
  }
  if (request.url === next) return Response.json({ value: [], "@odata.deltaLink": terminal });
  const url = new URL(request.url);
  if (url.origin + url.pathname === cadencePath + "()" && url.searchParams.has("startDateTime")) {
    const start = Date.parse(url.searchParams.get("startDateTime")!);
    const stamp = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
    return Response.json({ value: [{ id: "cadence-event", type: "singleInstance", isCancelled: false, isAllDay: false,
      showAs: "busy", lastModifiedDateTime: stamp(0), subject: "Synthetic cadence meeting",
      start: { dateTime: stamp(540).slice(0, -1), timeZone: "UTC" },
      end: { dateTime: stamp(570).slice(0, -1), timeZone: "UTC" } }],
      "@odata.deltaLink": cadencePath + "?$deltatoken=cadence-round" });
  }
  if (url.pathname === "/v1.0/me/calendars/keep-week/calendarView/delta()" && url.searchParams.has("startDateTime")) {
    return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
  }
  const rollingPath = "https://graph.microsoft.com/v1.0/me/calendars/rolling-week/calendarView/delta";
  if (url.origin + url.pathname === rollingPath + "()" && url.searchParams.has("startDateTime")) {
    const start = Date.parse(url.searchParams.get("startDateTime")!);
    const stamp = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
    return Response.json({ value: [{ id: "upcoming-week-event", type: "singleInstance", isCancelled: false, isAllDay: false,
      showAs: "busy", lastModifiedDateTime: stamp(0), subject: "Synthetic confidential appointment",
      start: { dateTime: stamp(240).slice(0, -1), timeZone: "UTC" },
      end: { dateTime: stamp(270).slice(0, -1), timeZone: "UTC" } }],
      "@odata.nextLink": rollingPath + "?$skiptoken=week-second-page" });
  }
  if (request.url === rollingPath + "?$skiptoken=week-second-page") {
    if (process.env.KLAXON_FIXTURE_FINISH_OUTLOOK_WEEK !== "yes") {
      return new Response(null, { status: 429, headers: { "Retry-After": "31" } });
    }
    return Response.json({ value: [], "@odata.deltaLink": rollingPath + "?$deltatoken=upcoming-week" });
  }
  const firstPath = "https://graph.microsoft.com/v1.0/me/calendars/first-sync/calendarView/delta";
  if (request.url === firstPath + "?$skiptoken=first-page") {
    return Response.json({ value: [], "@odata.deltaLink": firstPath + "?$deltatoken=first-round" });
  }
  if (url.origin + url.pathname === firstPath + "()" && url.searchParams.has("startDateTime")) {
    const start = Date.parse(url.searchParams.get("startDateTime")!);
    const stamp = (offset: number) => new Date(start + offset * 60_000).toISOString();
    return Response.json({ value: [{ id: "first-sync-event", type: "singleInstance", isCancelled: false, isAllDay: false,
      showAs: "free", lastModifiedDateTime: stamp(0), subject: "Synthetic confidential appointment",
      start: { dateTime: stamp(60).slice(0, -1), timeZone: "UTC" },
      end: { dateTime: stamp(90).slice(0, -1), timeZone: "UTC" } }],
      "@odata.nextLink": firstPath + "?$skiptoken=first-page" });
  }
  if (url.origin + url.pathname !== path + "()" || !url.searchParams.has("startDateTime")) throw Error("Unexpected fixture view");
  const start = Date.parse(url.searchParams.get("startDateTime")!);
  const utc = (minutes: number) => ({ dateTime: new Date(start + minutes * 60_000).toISOString().slice(0, -1), timeZone: "UTC" });
  return Response.json({ value: [{ id: "replacement-meeting", type: "singleInstance",
    isCancelled: false, isAllDay: false, showAs: "busy", subject: "Synthetic confidential appointment",
    lastModifiedDateTime: new Date(start).toISOString().slice(0, -1) + "0001Z",
    start: utc(14 * 60 + 30), end: utc(15 * 60) }], "@odata.nextLink": next });
});

export const poll = defineOutlookDeltaPoll(reader);
export const recover = defineOutlookRecoveryPoll(reader);
