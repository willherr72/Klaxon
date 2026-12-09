import { v } from "convex/values";
import type { AgentEndpoint } from "./agentEndpoints";
import { pageArgs } from "./agentPagination";

export const listAgentNoteArgs = v.object({ from: v.optional(v.string()), to: v.optional(v.string()), ...pageArgs });
export const searchAgentNoteArgs = v.object({ text: v.string(), ...pageArgs });
export const getAgentNoteArgs = v.object({ localDate: v.string() });
export const writeAgentNoteSectionArgs = v.object({ localDate: v.string(), expectedRevision: v.number(),
  operationId: v.string(), reason: v.string(), heading: v.string(), body: v.string() });

// Day notes are the owner's free-text notes, one per local date. They share the capture grants, which cover the owner's
// other free text, so connected agents need no new permission. Writes only ever touch one section.
export const agentNoteEndpoints = [
  { name: "list_notes", path: "notes/list", handler: "agentNotes:list", kind: "query", scope: "captures:read",
    schema: listAgentNoteArgs,
    description: "List the owner's day notes (the Notes page, one note per local YYYY-MM-DD date), newest date first, " +
      "optionally from and to inclusive local dates. Long bodies are truncated; read one in full with get_note. " +
      "Use nextCursor for the next page." },
  { name: "search_notes", path: "notes/search", handler: "agentNotes:search", kind: "query", scope: "captures:read",
    schema: searchAgentNoteArgs,
    description: "Search the text of every day note. Each match returns its local date, revision and an excerpt. " +
      "Use nextCursor for the next page." },
  { name: "get_note", path: "notes/get", handler: "agentNotes:get", kind: "query", scope: "captures:read",
    schema: getAgentNoteArgs,
    description: "Read one local date's day note in full with its revision, or note null when the date has none." },
  { name: "write_note_section", path: "notes/write-section", handler: "agentNotes:writeSection", kind: "mutation",
    scope: "captures:write", schema: writeAgentNoteSectionArgs,
    description: "Write one section of a local date's day note at its exact revision from get_note (0 when the date has " +
      "no note yet). The section is an exact Markdown heading line such as \"## Work rundown\" and the lines under it, up " +
      "to the next heading at its level or above. If the note has that heading, only that section is replaced; otherwise " +
      "it is added at the end. Every other line is kept, so the owner's text is never erased; use your own heading. " +
      "REVISION_CONFLICT means the note changed: read it again and retry with a new operation ID. Retry with the " +
      "original arguments and operation ID." },
] as const satisfies readonly AgentEndpoint[];
