import { printableMessage } from "@/mcp/printable";

export type LineSearch = {
  pattern: string;
  regex: boolean;
  caseSensitive: boolean;
};

export type LineMatch = { line: number; text: string };

const SHOWN_CHARACTERS = 400;

export function lineMatcher({
  pattern,
  regex,
  caseSensitive,
}: LineSearch): (line: string) => boolean {
  if (regex) {
    let expression: RegExp;
    try {
      expression = new RegExp(pattern, caseSensitive ? "u" : "iu");
    } catch (error) {
      throw new Error(
        `The pattern is not a valid regular expression: ${printableMessage(
          error instanceof Error ? error.message : String(error),
        )}`,
      );
    }
    return (line) => expression.test(line);
  }
  if (caseSensitive) return (line) => line.includes(pattern);
  const needle = pattern.toLocaleLowerCase();
  return (line) => line.toLocaleLowerCase().includes(needle);
}

/** The first lines of a text that match, numbered from 1 and cut if long. */
export function matchingLines(
  text: string,
  matches: (line: string) => boolean,
  maxMatches: number,
): LineMatch[] {
  const found: LineMatch[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!matches(line)) continue;
    found.push({
      line: index + 1,
      text:
        line.length > SHOWN_CHARACTERS
          ? `${line.slice(0, SHOWN_CHARACTERS)}…`
          : line,
    });
    if (found.length >= maxMatches) break;
  }
  return found;
}

/** Matches a file name against a glob with * and ? (case-insensitive). */
export function globMatcher(glob: string): (name: string) => boolean {
  const pattern = Array.from(glob.toLowerCase());
  return (name) => {
    const characters = Array.from(name.toLowerCase());
    let at = 0;
    let position = 0;
    // Where to go on from when what follows the last * does not fit.
    let star = -1;
    let resume = 0;
    while (position < characters.length) {
      if (pattern[at] === "*") {
        star = at;
        resume = position;
        at += 1;
      } else if (pattern[at] === "?" || pattern[at] === characters[position]) {
        at += 1;
        position += 1;
      } else if (star >= 0) {
        at = star + 1;
        resume += 1;
        position = resume;
      } else return false;
    }
    while (pattern[at] === "*") at += 1;
    return at === pattern.length;
  };
}
