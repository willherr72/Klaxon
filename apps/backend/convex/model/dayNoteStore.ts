import { ConvexError } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { addLocalDays } from "./calendarTime";

export const maxNoteCharacters = 65_536;

export function checkNoteLength(body: string, field = "body") {
  if (body.length > 2 * maxNoteCharacters || [...body].length > maxNoteCharacters) {
    throw new ConvexError({ code: "INVALID_ARGUMENT", field });
  }
}

export async function noteForDate(db: DatabaseReader, workspaceId: Id<"workspaces">, localDate: string) {
  addLocalDays(localDate, 0);
  const notes = await db.query("dayNotes").withIndex("by_workspace_local_date", q =>
    q.eq("workspaceId", workspaceId).eq("localDate", localDate)).take(2);
  // Older backups enforced public ID uniqueness but could contain multiple notes for a date.
  if (notes.length > 1) throw new ConvexError({ code: "DAY_NOTE_DATE_CONFLICT" });
  return notes.at(0) ?? null;
}

const headingLine = /^(#{1,6})[ \t]+\S/u;
const fenceLine = /^ {0,3}(```|~~~)/u;

function invalid(field: string): never {
  throw new ConvexError({ code: "INVALID_ARGUMENT", field });
}

/** The heading's level, or undefined for a line that is not a Markdown heading. */
function headingLevel(line: string) {
  return headingLine.exec(line)?.[1].length;
}

/** Each line's heading level, ignoring lines inside fenced code blocks. */
function headingLevels(lines: readonly string[]) {
  let fence: string | undefined;
  return lines.map(line => {
    const opener = fenceLine.exec(line)?.[1];
    if (opener) {
      fence = fence === undefined ? opener : fence === opener ? undefined : fence;
      return undefined;
    }
    return fence === undefined ? headingLevel(line) : undefined;
  });
}

/**
 * Writes one section of a note: the lines from an exact Markdown heading up to the next heading at its level or above.
 * An existing section with that heading is replaced; otherwise the section is added after the note's last line.
 * Every other line of the note is kept as it was.
 */
export function writeNoteSection(note: string, rawHeading: string, rawBody: string) {
  const heading = rawHeading.trim();
  if (heading.length > 200 || /[\x00-\x1f\x7f]/u.test(heading)) invalid("heading");
  const level = headingLevel(heading);
  if (level === undefined) invalid("heading");
  if (rawBody.length > 2 * maxNoteCharacters || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(rawBody)) invalid("body");
  const bodyLines = rawBody.replace(/\s+$/u, "").split(/\r?\n/u);
  while (bodyLines.length && !bodyLines[0].trim()) bodyLines.shift();
  // A heading at the section's level or above inside the body would end the section early on the next write.
  if (headingLevels(bodyLines).some(found => found !== undefined && found <= level)) invalid("body");

  const newline = note.includes("\r\n") ? "\r\n" : "\n";
  const lines = note === "" ? [] : note.split(/\r?\n/u);
  const levels = headingLevels(lines);
  const starts = lines.flatMap((line, index) => levels[index] !== undefined && line.trim() === heading ? [index] : []);
  if (starts.length > 1) throw new ConvexError({ code: "NOTE_SECTION_AMBIGUOUS" });
  const section = bodyLines.length && bodyLines.some(line => line.trim()) ? [heading, ...bodyLines] : [heading];

  let result: string[];
  if (starts.length === 1) {
    const start = starts[0];
    let end = start + 1;
    while (end < lines.length && (levels[end] === undefined || levels[end]! > level)) end++;
    const after = lines.slice(end);
    result = [...lines.slice(0, start), ...section, ...(after.length ? ["", ...after] : [])];
  } else {
    const before = [...lines];
    while (before.length && !before.at(-1)!.trim()) before.pop();
    result = before.length ? [...before, "", ...section] : section;
  }
  const body = result.join(newline);
  checkNoteLength(body);
  return { body, replaced: starts.length === 1 };
}
