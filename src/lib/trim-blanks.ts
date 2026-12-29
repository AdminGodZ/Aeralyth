const BLANKS = " \t\n\f\r";

/**
 * Removes ASCII white space from both ends, the same as `trim_ascii` in the
 * API. `trim()` also removes characters that Rust or a browser may keep.
 */
export function trimBlanks(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && BLANKS.includes(text[start])) start += 1;
  while (end > start && BLANKS.includes(text[end - 1])) end -= 1;
  return text.slice(start, end);
}
