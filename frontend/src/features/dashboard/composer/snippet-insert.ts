/**
 * Insert a saved snippet into a caption at the cursor (or over a selection).
 * Appended to the end of existing text it starts a new paragraph, the way
 * hashtag blocks and sign-offs are usually written; mid-line it adds a space.
 */
export function insertSnippet(
  text: string,
  snippet: string,
  selectionStart: number,
  selectionEnd: number,
): { text: string; cursor: number } {
  const start = Math.max(0, Math.min(selectionStart, text.length));
  const end = Math.max(start, Math.min(selectionEnd, text.length));
  const before = text.slice(0, start);
  const after = text.slice(end);
  const replacing = end > start;
  let sep = "";
  if (!replacing && before && !/\s$/.test(before)) {
    sep = after.trim() === "" ? "\n\n" : " ";
  }
  const lead = before + sep + snippet;
  return { text: lead + after, cursor: lead.length };
}
