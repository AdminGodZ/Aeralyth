import { createHash, randomBytes } from "node:crypto";

import { MAX_ITEM_NAME_LENGTH } from "@/features/vault/vault-rename";

/**
 * How the tools print text they did not write: names, paths, usernames and
 * anything else that came from the server or out of a decrypted record. Other
 * people choose such text, so it must not be able to start a new line, hide
 * characters or pass for something the tools say themselves.
 */

const MAX_MESSAGE_LENGTH = 2_000;
const SHORTENED_START = 120;
const SHORTENED_END = 40;

// Scripts that join letters and use the two joiners in ordinary spelling.
const JOINING =
  "[\\p{Script=Arabic}\\p{Script=Syriac}\\p{Script=Devanagari}\\p{Script=Bengali}\\p{Script=Gurmukhi}\\p{Script=Gujarati}\\p{Script=Oriya}\\p{Script=Tamil}\\p{Script=Telugu}\\p{Script=Kannada}\\p{Script=Malayalam}\\p{Script=Sinhala}]";

/** Where an invisible character belongs to the character it follows. */
const IN_PLACE = [
  // Emoji joined into one, such as a family, and their variation selectors.
  "(?<=\\p{Extended_Pictographic}(?:\\uFE0F|\\p{Emoji_Modifier})?)\\u200D(?=\\p{Extended_Pictographic})",
  "(?<=\\p{Extended_Pictographic})[\\uFE0E\\uFE0F]",
  "(?<=[0-9#*])\\uFE0F(?=\\u20E3)",
  // The flags of England, Scotland and Wales are spelled with tags.
  ...["gbeng", "gbsct", "gbwls"].map((region) => {
    const tags = [...region].map(
      (letter) =>
        `\\u{${(0xe0000 + (letter.codePointAt(0) as number)).toString(16)}}`,
    );
    const all = [...tags, "\\u{E007F}"];
    return all
      .map(
        (tag, index) =>
          `(?<=\\u{1F3F4}${all.slice(0, index).join("")})${tag}(?=${all.slice(index + 1).join("")})`,
      )
      .join("|");
  }),
  `(?<=${JOINING}\\p{Mn}{0,3})[\\u200C\\u200D](?=${JOINING})`,
  // Variants of one Han character.
  "(?<=\\p{Unified_Ideograph})[\\uFE00-\\uFE02\\u{E0100}-\\u{E01EF}]",
].join("|");

const HIDDEN = `(?!${IN_PLACE})[\\p{Cc}\\p{Cs}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}\\uFFF9-\\uFFFB]`;

/**
 * What would let a name pass for the details printed after it: two spaces and
 * a parenthesis, as in every listing, or an id of its own.
 */
const LOOKS_LIKE_DETAILS =
  "(?<=\\s)\\s(?=\\()|(?<=\\b[iI][dD]:?\\s+(?:fil|shr|[0-9a-f]{8}))[_-](?=[\\w-]{4})";

const hiddenPattern = new RegExp(HIDDEN, "gu");
const escapedPattern = new RegExp(`\\\\|${HIDDEN}|${LOOKS_LIKE_DETAILS}`, "gu");

const SHORT_ESCAPES: Record<string, string> = {
  "\\": "\\\\",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

function escapeCharacter(character: string): string {
  return (
    SHORT_ESCAPES[character] ??
    `\\u{${(character.codePointAt(0) as number).toString(16)}}`
  );
}

/**
 * Text from the server or a decrypted record, on one line and with nothing
 * hidden in it. What cannot be seen is written as an escape such as \n or
 * \u{202e}, and a backslash as \\, so different texts never look the same.
 * Ordinary text comes back unchanged. Text longer than any name may be is
 * shortened and gets a number of its own.
 */
export function printable(
  value: string,
  maxLength = MAX_ITEM_NAME_LENGTH,
): string {
  if (value.length > maxLength) {
    const characters = Array.from(value);
    if (characters.length > maxLength) {
      const start = characters.slice(0, SHORTENED_START).join("");
      const end = characters.slice(-SHORTENED_END).join("");
      const mark = createHash("sha256").update(value).digest("hex").slice(0, 8);
      return `${escapeText(start)}…${escapeText(end)} [shortened, ${characters.length} characters, ${mark}]`;
    }
  }
  return escapeText(value);
}

function escapeText(value: string): string {
  return value.replace(escapedPattern, escapeCharacter);
}

/** The name of a file or folder, usable as one part of a printed path. */
export function printableName(name: string): string {
  if (name === "") return "(unnamed)";
  return printable(name).replaceAll("/", "\\u{2f}");
}

/** A path made of names that were not printed yet, such as a local one. */
export function printablePath(value: string, separator = "/"): string {
  return value
    .split(separator)
    .map((segment) => (segment === "" ? "" : printableName(segment)))
    .join(separator);
}

/**
 * A sentence that may quote names, such as an error message. Names in it may
 * be printed already, so backslashes stay as they are.
 */
export function printableMessage(message: string): string {
  const shown =
    message.length > MAX_MESSAGE_LENGTH
      ? `${message.slice(0, MAX_MESSAGE_LENGTH)}…`
      : message;
  return shown.replace(hiddenPattern, escapeCharacter);
}

/** What to call an item: its path, which is printed already, or its name. */
export function labelOf(item: { path: string | null; name: string }): string {
  return item.path ?? printableName(item.name);
}

/** Whether a path segment may be a printed name that differs from the real one. */
export function mayBePrinted(segment: string): boolean {
  return /[\\…]|^\(unnamed\)$/u.test(segment);
}

/**
 * Whether an item is the one a path segment names, either by its real name or
 * by the way it was printed. Both count, so a segment that fits two items
 * finds two and is refused, never the wrong one.
 */
export function isNamed(name: string, segment: string): boolean {
  return (
    name === segment ||
    (mayBePrinted(segment) && printableName(name).normalize("NFC") === segment)
  );
}

/**
 * Puts text people wrote between two marker lines. The number in them is
 * drawn for this result, so the text cannot contain its own end marker. The
 * text itself is not touched: edits have to match it exactly.
 */
export function betweenMarkers(what: string, text: string): string {
  const mark = randomBytes(6).toString("hex");
  return `--- begin ${what} ${mark} ---\n${text}\n--- end ${what} ${mark} ---`;
}
