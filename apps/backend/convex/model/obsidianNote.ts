import { ConvexError } from "convex/values";
import { formatObsidianNote } from "./obsidianNoteUri";

export function obsidianNoteUrl(vaultAlias: string, notePath: string) {
  const url = formatObsidianNote(vaultAlias, notePath);
  if (!url) throw new ConvexError({ code: "INVALID_ARGUMENT", field: "note" });
  return url;
}
