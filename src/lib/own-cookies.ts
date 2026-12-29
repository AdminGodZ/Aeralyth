import { trimBlanks } from "@/lib/trim-blanks";

/**
 * The cookies with one of these names, read the way the API reads them: a name
 * counts only as it was sent, and of several with one name the first does.
 */
export function ownCookies(
  header: string | null,
  names: readonly string[],
): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const cookie of header?.split(";") ?? []) {
    const separator = cookie.indexOf("=");
    if (separator < 0) continue;
    const name = trimBlanks(cookie.slice(0, separator));
    if (names.includes(name) && !cookies.has(name)) {
      cookies.set(name, trimBlanks(cookie.slice(separator + 1)));
    }
  }
  return cookies;
}
