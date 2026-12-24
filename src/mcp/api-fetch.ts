/**
 * The vault modules call the API the way a page does: relative `/api/...`
 * URLs whose session rides in a same-origin cookie. On Node there is no page,
 * so this fetch resolves those URLs against the configured Aeralyth origin
 * and keeps the session cookie the API sets. Absolute URLs are presigned
 * storage URLs: `storageFetch` sends those, and they never carry the cookie.
 *
 * Signing in again replaces the session under calls that are still running.
 * They hold on to the CSRF token they began with, so every request gets the
 * token that belongs to the cookie it is sent with.
 */
export type ApiFetchOptions = {
  origin: string;
  userAgent: string;
  fetch?: typeof fetch;
  storageFetch: typeof fetch;
  /** Called with every API response status, so the session can see a 401. */
  onApiResponse?(status: number, path: string): void;
  /** Called before and after every request that may change the vault. */
  onApiChange?(): void;
};

// These POSTs only ask a question. Every other request that is not a GET may
// change what a listing shows, and is treated as if it did.
const READING_POSTS = new Set([
  "/api/vault/nodes/metadata-plans",
  "/api/vault/nodes/download-plans",
]);

const SIGN_IN_PATH = "/api/auth/login-json";
const SESSION_COOKIES = new Set([
  "aeralyth_session",
  "__Host-aeralyth_session",
]);
const CSRF_HEADER = "X-CSRF-Token";
const CSRF_FIELD = "csrf_token";

export type ApiFetch = {
  fetch: typeof fetch;
  clearCookies(): void;
  hasCookie(name: string): boolean;
};

export function normalizeOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`AERALYTH_URL is not a valid URL: ${value}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("AERALYTH_URL must start with https:// or http://.");
  }
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "[::1]";
  if (url.protocol === "http:" && !loopback) {
    throw new Error(
      "AERALYTH_URL must use https:// unless it points at this machine.",
    );
  }
  if (url.username || url.password) {
    throw new Error("AERALYTH_URL must not contain credentials.");
  }
  return url.origin;
}

export function createApiFetch({
  origin,
  userAgent,
  fetch: baseFetch = globalThis.fetch.bind(globalThis),
  storageFetch,
  onApiResponse,
  onApiChange,
}: ApiFetchOptions): ApiFetch {
  const apiOrigin = normalizeOrigin(origin);
  const cookies = new Map<string, string>();
  let csrfToken: string | null = null;

  const apiFetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    // Only a page-relative path is an API call: a URL or Request built on
    // Node is already absolute and belongs to someone else.
    if (typeof input !== "string" || !input.startsWith("/")) {
      return storageFetch(input, init);
    }
    if (input.startsWith("//")) {
      throw new TypeError("Protocol-relative URLs are not API requests.");
    }
    const url = new URL(input, apiOrigin);
    const headers = new Headers(init?.headers);
    // A sign-in ends the session it is sent with, and other calls may still be
    // running in that one. Left out, it ends by itself soon after.
    const sent = Array.from(cookies).filter(
      ([name]) => url.pathname !== SIGN_IN_PATH || !SESSION_COOKIES.has(name),
    );
    if (sent.length > 0) {
      headers.set(
        "Cookie",
        sent.map(([name, value]) => `${name}=${value}`).join("; "),
      );
    }
    headers.set("User-Agent", userAgent);
    if (csrfToken !== null) {
      if (headers.has(CSRF_HEADER)) headers.set(CSRF_HEADER, csrfToken);
      const body = init?.body;
      if (
        (body instanceof URLSearchParams || body instanceof FormData) &&
        body.has(CSRF_FIELD)
      ) {
        body.set(CSRF_FIELD, csrfToken);
      }
    }
    const method = init?.method?.toUpperCase() ?? "GET";
    const reading =
      method === "GET" || method === "HEAD" || READING_POSTS.has(url.pathname);
    if (!reading) onApiChange?.();
    let response: Response;
    try {
      response = await baseFetch(url, {
        ...init,
        headers,
        // A redirect must never carry the session cookie to another origin.
        redirect: "manual",
      });
    } finally {
      // Also after a failure: the server may have acted before it was lost.
      if (!reading) onApiChange?.();
    }
    // Both change in one step, so that no request goes out with half of it.
    const signedIn =
      url.pathname === SIGN_IN_PATH && response.ok
        ? await signedInToken(response.clone())
        : null;
    storeCookies(cookies, response.headers);
    if (signedIn !== null) csrfToken = signedIn;
    onApiResponse?.(response.status, url.pathname);
    return response;
  };

  return {
    fetch: apiFetch as typeof fetch,
    clearCookies: () => {
      cookies.clear();
      csrfToken = null;
    },
    hasCookie: (name) => cookies.has(name),
  };
}

async function signedInToken(response: Response): Promise<string | null> {
  const answer = (await response.json().catch(() => null)) as {
    csrfToken?: unknown;
  } | null;
  return typeof answer?.csrfToken === "string" ? answer.csrfToken : null;
}

function storeCookies(cookies: Map<string, string>, headers: Headers): void {
  for (const header of headers.getSetCookie()) {
    const [pair, ...attributes] = header.split(";");
    const separator = pair.indexOf("=");
    if (separator <= 0) continue;
    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    const expired = attributes.some((attribute) => {
      const [key, raw = ""] = attribute.split("=");
      const option = key.trim().toLowerCase();
      if (option === "max-age") return Number(raw.trim()) <= 0;
      if (option === "expires") {
        const expires = Date.parse(raw.trim());
        return Number.isFinite(expires) && expires <= Date.now();
      }
      return false;
    });
    if (expired || value === "") cookies.delete(name);
    else cookies.set(name, value);
  }
}
