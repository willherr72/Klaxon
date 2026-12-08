import { compareValues } from "convex/values";
import { streamQuery, type PageRequest } from "convex-helpers/server/pagination";
import { getIndexFields, mergedStream, stream, type IndexKey } from "convex-helpers/server/stream";
import type { DataModel, Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import schema from "../schema";
import { MAX_BACKUP_BYTES } from "./backupFormat";
import { addLocalDays, validateInstant, zonedClock } from "./calendarTime";
import { storedOccurrence } from "./reminderStore";
import { decodeCursor, invalidCursor } from "./pagination";

export type UpcomingItem = {
  kind: "planned" | "deadline" | "follow_up" | "reminder";
  publicId: string;
  title: string;
  date: string;
  at?: number;
  dormant?: boolean;
  tags?: string[];
};

type Anchor = (number | string)[];
type Candidate = { key: Anchor; item: UpcomingItem; reminder?: Doc<"reminders"> };
type Table = "tasks" | "reminders";
type Bounds = Pick<PageRequest<DataModel, Table>, "startIndexKey" | "startInclusive" | "endIndexKey" | "endInclusive">;
type Args = { workspaceId: Id<"workspaces">; from: string; timezone: string; cursor?: string | null };
const pageSize = 12;

function anchorsFor(cursor: string | null | undefined, scope: string, count: number): (Anchor | null)[] {
  if (cursor == null) return Array(count).fill(null);
  const decoded = decodeCursor(cursor);
  if (!Array.isArray(decoded) || decoded.length !== 2 || decoded[0] !== scope ||
      !Array.isArray(decoded[1]) || decoded[1].length !== count || decoded[1].every(key => key === null)) invalidCursor();
  return decoded[1];
}

export async function readUnplannedCommitments(db: DatabaseReader, { workspaceId, cursor }: Pick<Args, "workspaceId" | "cursor">) {
  const scope = "unplanned-v1|" + workspaceId;
  const statuses = ["ready", "in_progress"] as const;
  const sources = statuses.map(status => stream(db, schema).query("tasks").withIndex("by_workspace_status_planned_rank",
    q => q.eq("workspaceId", workspaceId).eq("status", status).eq("plannedDate", undefined)));
  let ordered = mergedStream(sources, ["rank", "publicId"]);
  if (cursor != null) {
    // Restore accepts nonempty IDs up to the portable archive size. Allow
    // that encoded ID plus the workspace and a serialized finite rank.
    const key = decodeCursor(cursor, MAX_BACKUP_BYTES + scope.length + 32);
    if (!Array.isArray(key) || key.length !== 3 || key[0] !== scope || !Number.isFinite(key[1]) ||
        typeof key[2] !== "string" || !key[2]) invalidCursor();
    ordered = ordered.narrow({ lowerBound: [key[1], key[2]], lowerBoundInclusive: false,
      upperBound: [], upperBoundInclusive: true });
  }
  const rows = await ordered.take(pageSize + 1);
  const last = rows[pageSize - 1];
  return {
    items: rows.slice(0, pageSize).map(({ publicId, title, status, tags }) =>
      ({ publicId, title, status: status as typeof statuses[number], ...(tags?.length && { tags }) })),
    nextCursor: rows.length > pageSize ? JSON.stringify([scope, last.rank, last.publicId]) : null,
  };
}

// The caller supplies only the suffix after the fixed workspace/status prefix.
// Seeking the full index key advances past ties even after the anchor is deleted.
function sourceIndex<T extends Table>(db: DatabaseReader, table: T, index: NonNullable<PageRequest<DataModel, T>["index"]>) {
  return {
    fields: getIndexFields(table, index, schema),
    validId: (value: string) => db.normalizeId(table, value) !== null,
    rows: (bounds: Bounds) => streamQuery<DataModel, T>({ db }, { table, index, schema, ...bounds }),
  };
}

type SourceIndex = ReturnType<typeof sourceIndex<"tasks">> | ReturnType<typeof sourceIndex<"reminders">>;
type Span = { start: number | string; end: number | string };

function indexedSource(index: SourceIndex,
  prefix: IndexKey, spans: Span[], kind: UpcomingItem["kind"],
  clock: ReturnType<typeof zonedClock>) {
  const fields = index.fields.slice(prefix.length);
  return async function* rows(after: Anchor | null): AsyncGenerator<Candidate> {
    let firstSpan = 0;
    if (after !== null) {
      if (!Array.isArray(after) || after.length !== fields.length) invalidCursor();
      for (const [i, field] of fields.entries()) {
        const value = after[i];
        if (field === "_id") {
          if (typeof value !== "string" || !index.validId(value)) invalidCursor();
        } else if (i === 0 && typeof spans[0]?.start === "string") {
          if (typeof value !== "string") invalidCursor();
        } else if (!Number.isFinite(value)) invalidCursor();
      }
      const when = after[0];
      firstSpan = spans.findIndex(({ start, end }) => when >= start && when < end);
      if (firstSpan < 0) invalidCursor();
      if (typeof after[0] === "string") addLocalDays(after[0], 0);
      else validateInstant(after[0]);
    }
    for (const { start, end } of spans.slice(firstSpan)) {
      const range = index.rows({
        startIndexKey: [...prefix, ...(after ?? [start])], startInclusive: after === null,
        endIndexKey: [...prefix, end], endInclusive: false });
      for await (const [row, indexKey] of range) {
        const key = indexKey.slice(prefix.length) as Anchor;
        const when = key[0];
        const item: UpcomingItem = { kind, publicId: row.publicId, title: row.title,
          ...(typeof when === "string" ? { date: when } : { date: clock.date(when), at: when }),
          ...(!("dueAt" in row) && row.tags?.length && { tags: row.tags }) };
        yield { key, item, reminder: "dueAt" in row ? row : undefined };
      }
      after = null;
    }
  };
}

export async function readUpcomingPage(db: DatabaseReader, { workspaceId, from, timezone, cursor }: Args) {
  const clock = zonedClock(timezone);
  const until = addLocalDays(from, 7);
  const dates = [{ start: from, end: until }];
  const instants = clock.dateRanges(from, 7).map(({ startAt, endAt }) => ({ start: startAt, end: endAt }));
  const planned = sourceIndex(db, "tasks", "by_workspace_status_planned_date");
  const dateDeadline = sourceIndex(db, "tasks", "by_workspace_status_deadline_date");
  const timedDeadline = sourceIndex(db, "tasks", "by_workspace_status_deadline_at");
  const followUp = sourceIndex(db, "tasks", "by_workspace_status_follow_up_date");
  const reminder = sourceIndex(db, "reminders", "by_workspace_state_snooze_due");
  // This order also breaks ties between sources. Bump the cursor version when it changes.
  const sources = (["inbox", "ready", "in_progress", "waiting"] as const).flatMap(status => {
    const prefix = [workspaceId, status];
    return [
      indexedSource(planned, prefix, dates, "planned", clock),
      indexedSource(dateDeadline, prefix, dates, "deadline", clock),
      indexedSource(timedDeadline, prefix, instants, "deadline", clock),
    ];
  });
  sources.push(indexedSource(followUp, [workspaceId, "waiting"], dates, "follow_up", clock));
  for (const state of ["pending", "snoozed"] as const) {
    // A missing snooze uses dueAt. Otherwise the snooze itself is the effective trigger.
    for (const prefix of [[workspaceId, state, undefined], [workspaceId, state]]) {
      sources.push(indexedSource(reminder, prefix, instants, "reminder", clock));
    }
  }

  const scope = ["upcoming-v1", workspaceId, from, clock.timezone].join("|");
  const anchors = anchorsFor(cursor, scope, sources.length);
  const streams = sources.map((source, i) => source(anchors[i]));
  const heads = await Promise.all(streams.map(stream => stream.next()));
  const visible: Candidate[] = [];
  // Keep one candidate per index. Advance only the winner, preserving the first
  // unconsumed row in every other stream's range for the next request.
  while (visible.length < pageSize) {
    let winner = -1;
    for (const [i, head] of heads.entries()) {
      if (head.done) continue;
      const first = heads[winner]?.value;
      if (!first || (compareValues(head.value.item.date, first.item.date) ||
          compareValues(head.value.item.at, first.item.at)) < 0) winner = i;
    }
    if (winner === -1) break;
    const row = heads[winner].value!;
    visible.push(row);
    anchors[winner] = row.key;
    heads[winner] = await streams[winner].next();
  }
  const items = await Promise.all(visible.map(async ({ item, reminder }) => {
    if (reminder) item.dormant = (await storedOccurrence(db, reminder)) === null;
    return item;
  }));
  const nextCursor = heads.some(head => !head.done) ? JSON.stringify([scope, anchors]) : null;
  return { from, until, timezone: clock.timezone, items, nextCursor };
}
