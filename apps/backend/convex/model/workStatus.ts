import type { Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";

// One replaceable snapshot per assignment. Ordinary status changes leave
// ranking alone. Finishing an automatic assignment also releases its slot.
export function observationFor(db: DatabaseReader, linkId: Id<"externalLinks">) {
  return db.query("t3Observations").withIndex("by_link", q => q.eq("linkId", linkId)).unique();
}

export async function workStatus(db: DatabaseReader, linkId: Id<"externalLinks">, questions = false) {
  const row = await observationFor(db, linkId);
  const { question, ...status } = row?.last ?? {};
  if (row?.unavailableAt !== undefined) return { ...status, unavailableAt: row.unavailableAt };
  return { ...status, ...(questions && question && { question,
    ...(row?.reply && { reply: { choice: row.reply.choice, state: row.reply.state } }) }) };
}

export async function clearObservation(db: DatabaseWriter, linkId: Id<"externalLinks">) {
  const row = await observationFor(db, linkId);
  if (row) await db.delete("t3Observations", row._id);
}
