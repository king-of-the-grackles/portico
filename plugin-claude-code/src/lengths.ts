// How Portico cuts a subject or a summary that is too long, done here the same way: a signature is over the words as
// stored, and Portico can't cut signed words, so a session that signs cuts before it signs. The server's own copy is
// trimToLimit in server/src/core/lengths.ts; a test holds the two to the same answers.

/** The most characters (Unicode code points) a subject or a summary takes. */
export const SUBJECT_LIMIT = 120;

const ELLIPSIS = "…";
/** The most characters of what a cut lost that a warning quotes, as Portico quotes them. */
const MAX_QUOTED_TAIL = 200;
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function charCount(text: string): number {
  return Array.from(text).length;
}

/**
 * A one-line text cut to fit a limit, ellipsis included: after the last whole word that fits while at least half the
 * room stays filled, else between two characters as a reader sees them. `originalLength` is null when the text fit.
 */
export function trimToLimit(
  text: string,
  limit: number,
): { text: string; originalLength: number | null } {
  const length = charCount(text);
  if (length <= limit) return { text, originalLength: null };
  const room = limit - charCount(ELLIPSIS);
  let head = "";
  let used = 0;
  for (const { segment } of GRAPHEMES.segment(text)) {
    const size = charCount(segment);
    if (used + size > room) break;
    head += segment;
    used += size;
  }
  if (!/^\s/.test(text.slice(head.length))) {
    const lastSpace = head.search(/\s+\S*$/);
    if (lastSpace >= 0 && charCount(head.slice(0, lastSpace)) >= room / 2)
      head = head.slice(0, lastSpace);
  }
  return { text: head.trimEnd() + ELLIPSIS, originalLength: length };
}

/** What a cut lost, as Portico's warning quotes it: the end of the text after what was kept, at most 200 characters. */
export function lostEnd(text: string, kept: string): string {
  const lost = text.slice(kept.length - ELLIPSIS.length).trim();
  return charCount(lost) > MAX_QUOTED_TAIL
    ? `${Array.from(lost).slice(0, MAX_QUOTED_TAIL).join("")}…`
    : lost;
}
