import type { Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";

// One replaceable snapshot per assignment. A run transition must not change
// the link, invalidate the ranking query, or add a task history entry.
export function observationFor(db: DatabaseReader, linkId: Id<"externalLinks">) {
  return db.query("t3Observations").withIndex("by_link", q => q.eq("linkId", linkId)).unique();
}

export async function workStatus(db: DatabaseReader, linkId: Id<"externalLinks">) {
  const row = await observationFor(db, linkId);
  return { ...row?.last, ...(row?.unavailableAt !== undefined && { unavailableAt: row.unavailableAt }) };
}

export async function clearObservation(db: DatabaseWriter, linkId: Id<"externalLinks">) {
  const row = await observationFor(db, linkId);
  if (row) await db.delete("t3Observations", row._id);
}
