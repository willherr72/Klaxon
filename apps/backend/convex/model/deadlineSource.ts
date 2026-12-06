import type { Doc } from "../_generated/dataModel";

type Task = Doc<"tasks">;

/** An imported deadline this close to the task's Klaxon 1 creation time suggests a placeholder. It is a signal, never proof. */
export const placeholderWindowMs = 60_000;

// Where a deadline most likely came from. Klaxon stores no deadline provenance, so this is read from the task.
export type DeadlineSource = "klaxon" | "integration" | "legacy_import";

/**
 * Deadlines Klaxon 1 imported carry no time zone, and ones entered in Klaxon always name the zone they were entered in,
 * so a time-zone-less instant on an imported task was never re-entered. Signals point the owner at deadlines to review.
 */
export function deadlineSource(task: Pick<Task, "deadline" | "source" | "createdAt">) {
  const { deadline, source } = task;
  if (!deadline) return undefined;
  if (source?.kind === "legacy" && deadline.kind === "instant" && deadline.timezone === undefined) {
    const signals = ["imported_without_time_zone", ...(Math.abs(deadline.at - task.createdAt) <= placeholderWindowMs
      ? ["equals_creation_time"] : [])];
    return { source: "legacy_import" as DeadlineSource, signals };
  }
  return { source: (source?.kind === "integration" ? "integration" : "klaxon") as DeadlineSource, signals: [] as string[] };
}

