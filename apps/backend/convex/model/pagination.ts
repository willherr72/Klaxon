import type { PaginationOptions } from "convex/server";
import { ConvexError } from "convex/values";

export type Page = Pick<PaginationOptions, "cursor" | "numItems" | "endCursor">;

export function invalidCursor(): never {
  throw new ConvexError({ code: "INVALID_ARGUMENT", field: "cursor" });
}

export function decodeCursor(cursor: string, maxLength = 4096): unknown {
  if (!cursor.length || cursor.length > maxLength) invalidCursor();
  try { return JSON.parse(cursor); } catch { invalidCursor(); }
}

export function boundedPage({ cursor, endCursor, numItems }: Page) {
  if (!Number.isInteger(numItems) || numItems < 1 || numItems > 50) {
    throw new RangeError("Request between 1 and 50 items per page");
  }
  // Leave room for a full indexed page before the database requests a split.
  return { cursor, endCursor, numItems, maximumRowsRead: 51 };
}
