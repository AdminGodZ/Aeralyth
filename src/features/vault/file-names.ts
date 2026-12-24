/** Invisible characters that change the order in which a name is displayed. */
const DISPLAY_ORDER_CONTROLS =
  /[\u{061C}\u{200E}\u{200F}\u{202A}-\u{202E}\u{2066}-\u{2069}]/gu;
/** Characters that Windows, macOS or Linux do not take in a file name. */
const FORBIDDEN_CHARACTERS = /[\p{Cc}<>:"/\\|?*]/gu;
/** Names that Windows opens as a device, with any extension after them. */
const WINDOWS_DEVICE_NAME =
  /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9\u{B9}\u{B2}\u{B3}])(?:[. ]|$)/iu;
const MAX_KEPT_EXTENSION = 20;

/**
 * Removes what would show a name in another order than it is written, such as
 * a program whose name then seems to end like a document's.
 */
export function withoutDisplayControls(name: string): string {
  return name.replace(DISPLAY_ORDER_CONTROLS, "");
}

/** A name every common system can save, no longer than `maximum`. */
export function safeFileName(
  name: string,
  { maximum, fallback }: { maximum: number; fallback: string },
): string {
  const cleaned = trimEnd(
    withoutDisplayControls(name).trim().replace(FORBIDDEN_CHARACTERS, "_"),
  );
  const { stem, extension } = splitExtension(cleaned);
  const shortened = trimEnd(cutAt(stem, maximum - extension.length));
  if (!shortened) return fallback;
  const safe = shortened + extension;
  return WINDOWS_DEVICE_NAME.test(safe)
    ? `_${cutAt(shortened, maximum - extension.length - 1)}${extension}`
    : safe;
}

/** Splits "a.b.txt" into "a.b" and ".txt". ".gitignore" is all stem. */
export function splitExtension(name: string): {
  stem: string;
  extension: string;
} {
  const start = name.lastIndexOf(".");
  return start <= 0 || name.length - start > MAX_KEPT_EXTENSION
    ? { stem: name, extension: "" }
    : { stem: name.slice(0, start), extension: name.slice(start) };
}

function trimEnd(value: string): string {
  return value.replace(/[. ]+$/u, "");
}

/** Cuts without leaving half of a character that takes two units. */
function cutAt(value: string, maximum: number): string {
  if (value.length <= maximum) return value;
  const last = value.charCodeAt(maximum - 1);
  const splitsPair = last >= 0xd800 && last <= 0xdbff;
  return value.slice(0, splitsPair ? maximum - 1 : maximum);
}
