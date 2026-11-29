const excerptLimit = 320;

function literalMatch(body: string, text: string) {
  return new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu").exec(body);
}

export function dayNoteSearchExcerpt(body: string, term: string) {
  if (body.length <= excerptLimit) return body;
  // Full-text search can also return words separated by intervening text.
  const phrase = literalMatch(body, term);
  const firstWord = term.split(/\s+/, 1)[0];
  const match = phrase ?? (firstWord !== term ? literalMatch(body, firstWord) : null);
  const width = excerptLimit - 2;
  const middle = match ? match.index + Math.floor(match[0].length / 2) : 0;
  const start = Math.max(0, Math.min(body.length - width, middle - Math.floor(width / 2)));
  const end = start + width;
  // A UTF-16 boundary may land inside a character, e.g. an emoji.
  const passage = body.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
  return (start ? "…" : "") + passage + (end < body.length ? "…" : "");
}
