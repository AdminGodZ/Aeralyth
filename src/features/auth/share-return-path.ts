import { trimBlanks } from "@/lib/trim-blanks";

const MAX_RETURN_PATH_BYTES = 512;

/**
 * The share link a sign-in started from, or null. The API checks the same path
 * by the same rules (`safe_next_path`): it stays a share link when a browser
 * resolves it, because nothing in it is folded away or read differently.
 */
export function getSafeShareReturnPath(value?: string): string | null {
  const nextPath = value && trimBlanks(value);
  if (!nextPath) return null;
  const path = nextPath.split("?", 1)[0];
  const isShareLink = path.startsWith("/s/") || path.startsWith("/l/");
  const hasDotSegment = path
    .split("/")
    .some((segment) =>
      [".", ".."].includes(segment.toLowerCase().replaceAll("%2e", ".")),
    );
  if (
    !isShareLink ||
    hasDotSegment ||
    /[^\x20-\x7e]|[#\\]/u.test(nextPath) ||
    nextPath.length > MAX_RETURN_PATH_BYTES
  ) {
    return null;
  }
  return nextPath;
}
